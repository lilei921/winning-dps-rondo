/**
 * approve-local.ts — 人区手动项本地批准落账（docs/plans/bot-auto-run/共享工作区bot自动跑-人区手动项本地批准落地方案.md v1.1）。
 *
 * 定位：人工作区手动跑（无 tfs.bot_state 胎记）的 Issue 停在 analysis_review 时，
 * 人类 owner 在 Issue 内评论「批准」/「不批准」，本命令机器核验后本区落账/升级——
 * 零 TFS 写入。身份证据 = 平台评论 attribution（author_type=member + author_id），
 * owner 映射复用 sync.approval_mirror_map（与 D13 镜像同一事实源）。
 *
 * 硬门控（四层隔离第 1 层）：兄弟 sync-config.json 含 sync.service_account（bot 工作区）
 * → skipped 零写入；胎记项（D10/D13 通道）→ skipped。
 *
 * 触发：delivery-lead 在 Run 内事件驱动调用（owner 评论唤醒队长 Run），无 autopilot。
 *
 * 退出码：0 PASS/skipped/NOOP / 2 FAIL（前置违反，零副作用）/ 3 UNKNOWN（读写不确定）。
 * stdout 只出 JSON；日志走 stderr。
 */

import { Command } from "commander";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { FailError, UnknownError } from "../../cli/errors.js";
import { markLeafExecuted } from "../../cli/output.js";
import type { CommentRecord, TimelineRecord } from "../../clients/multica.js";
import {
  DEFAULT_REJECT_KEYWORDS,
  OPEN_DECISIONS_MARK,
  OPEN_DECISIONS_PENDING_KEY,
  mapVerifyAgentRequired,
  normalizeCommentLines,
} from "../tfs/approval-bridge.js";
import { extractOwnerKeys } from "../tfs/mirror-approval.js";
import { approvalWakeKey } from "../tfs/wake-events.js";
import { hasBotState } from "./guard.js";
import {
  BOT_STATE_KEY,
  MulticaClient,
  isMirrorComment,
  loadConfig,
  type SyncConfig,
} from "../tfs/reconcile-workitem.js";

const DEFAULT_APPROVE_KEYWORD = "批准";
/** 本地批准 mode（D6）：与 human / auto / answer_approval 并列第四值。 */
export const HUMAN_LOCAL_MODE = "human_local";
/** 答复即批准快道 mode（D7-5，复用 bot 链 v1.6 同值）。 */
export const ANSWER_APPROVAL_MODE = "answer_approval";
/** 驳回幂等锚 metadata 键（D5：同一评论重复执行 NOOP）。 */
export const HUMAN_REJECTION_KEY = "analysis.human_rejection";

function log(msg: string): void {
  process.stderr.write(msg + "\n");
}

// ---------------------------------------------------------------------------
// 纯函数层（单测锚点）
// ---------------------------------------------------------------------------

/** 时序闸锚点（纯函数）：最近一次 status_changed→analysis_review 的时间；
 *  无该事件 → issueCreatedAt 兜底。返回 "" 表示锚不可考（调用方 UNKNOWN，不猜）。 */
export function resolveReviewAnchor(timeline: readonly TimelineRecord[], issueCreatedAt: string): string {
  let anchor = "";
  for (const t of timeline) {
    if (t.action === "status_changed" && t.details?.to === "analysis_review" && typeof t.created_at === "string") {
      anchor = t.created_at; // timeline 按时间序返回，取最后一条命中
    }
  }
  return anchor || issueCreatedAt;
}

/** 决定评论分态（纯函数）：reject 优先（任一行行首驳回关键词），否则整行批准 → approve。 */
export function classifyDecision(
  content: string,
  keyword: string = DEFAULT_APPROVE_KEYWORD,
  rejectKeywords: readonly string[] = DEFAULT_REJECT_KEYWORDS,
): "approve" | "reject" | "none" {
  const lines = normalizeCommentLines(content);
  if (lines.some((l) => rejectKeywords.some((k) => k !== "" && l.startsWith(k)))) return "reject";
  if (lines.some((l) => l === keyword)) return "approve";
  return "none";
}

/** owner 候选评论过滤（纯函数）：member 身份 ∧ author_id==ownerUserId ∧ 非【TFS 镜像】机写块。 */
function isOwnerComment(c: CommentRecord, ownerUserId: string): boolean {
  return c.author_type === "member" && c.author_id === ownerUserId
    && typeof c.id === "string" && typeof c.content === "string"
    && !isMirrorComment(c.content);
}

export type LocalApprovalPlan =
  | { action: "skip"; reason: string }
  | { action: "noop"; reason: string }
  | { action: "approve"; mode: typeof HUMAN_LOCAL_MODE | typeof ANSWER_APPROVAL_MODE; commentId: string; commentAt: string }
  | { action: "reject"; commentId: string; commentAt: string; excerpt: string[] };

/**
 * 本地批准判定（纯函数，D4 六守卫 + D5 语义 + D7-5 答复快道）：
 * 守卫①-⑤按序短路；候选=owner 评论；正常门只认时序锚之后（锚为空=不可考，调用方 UNKNOWN）；
 * 快道（pending 已删 ∧ 曾有【bot 待定】∧ 其后有 owner 答复）豁免时序闸；
 * 正常门决定评论与快道答复合并取 created_at 最新一条（答复后人又写「不批准」时后者胜出）。
 */
export function planLocalApproval(input: {
  meta: Record<string, string>;
  status: string;
  comments: readonly CommentRecord[];
  anchor: string;
  ownerUserId: string;
  keyword?: string;
  rejectKeywords?: readonly string[];
}): LocalApprovalPlan {
  const meta = input.meta;
  // ① TFS 来源 ∧ owner 可考
  if (meta["source"] !== "tfs") return { action: "skip", reason: "source 非 tfs（非 TFS 同步项，本地批准不适用）" };
  if (!meta["tfs.assignee"]) return { action: "skip", reason: "tfs.assignee 缺失（owner 不可考）" };
  // ② 胎记分流：胎记项归 D10/D13，防双通道竞争
  if (hasBotState(meta)) return { action: "skip", reason: `胎记 ${BOT_STATE_KEY} 在位——bot 持有项的影子，归审批桥/镜像通道` };
  // ③ 待批语境
  if (input.status !== "analysis_review") return { action: "skip", reason: `Issue 状态 ${input.status || "未知"} 非 analysis_review（非待批语境）` };
  // ④ 批准已落账不回溯
  if (meta["analysis.human_approval"]) return { action: "noop", reason: "analysis.human_approval 已存在（批准不回溯）" };
  // ⑤ open_decisions 两分岔
  const pendingDeleted = !meta[OPEN_DECISIONS_PENDING_KEY];
  if (!pendingDeleted) return { action: "skip", reason: `${OPEN_DECISIONS_PENDING_KEY} 在位（待定答复 Analyst 消费中，非批准语境）` };

  const keyword = input.keyword ?? DEFAULT_APPROVE_KEYWORD;
  const rejects = input.rejectKeywords ?? DEFAULT_REJECT_KEYWORDS;

  // 快道候选：最新【bot 待定】评论之后的最新 owner 答复（豁免时序闸——答复发生在 blocked 等待期）
  let answerEvent: { commentId: string; commentAt: string } | null = null;
  const questionMarks = input.comments.filter(
    (c) => typeof c.content === "string" && normalizeCommentLines(c.content)[0]?.startsWith(OPEN_DECISIONS_MARK),
  );
  if (questionMarks.length > 0) {
    const lastMark = questionMarks[questionMarks.length - 1];
    const markAt = String(lastMark.created_at ?? "");
    if (markAt) {
      const answers = input.comments.filter(
        (c) => isOwnerComment(c, input.ownerUserId) && typeof c.created_at === "string" && c.created_at > markAt,
      );
      const latest = answers[answers.length - 1];
      if (latest) answerEvent = { commentId: latest.id as string, commentAt: latest.created_at as string };
    }
  }

  // 正常门候选：时序锚之后的 owner 决定评论（created_at 缺失 = 时序不可考，不计入）
  const decisions: Array<{ kind: "approve" | "reject"; commentId: string; commentAt: string; excerpt: string[] }> = [];
  for (const c of input.comments) {
    if (!isOwnerComment(c, input.ownerUserId)) continue;
    if (typeof c.created_at !== "string" || (input.anchor && c.created_at <= input.anchor)) continue;
    const kind = classifyDecision(c.content as string, keyword, rejects);
    if (kind === "none") continue;
    decisions.push({
      kind,
      commentId: c.id as string,
      commentAt: c.created_at,
      excerpt: normalizeCommentLines(c.content as string).slice(0, 3),
    });
  }

  // 合并取最新（快道答复与显式决定评论同评；同刻显式决定优先——措辞语义强于答复推断）
  const latestDecision = decisions[decisions.length - 1] ?? null;
  if (answerEvent && (!latestDecision || answerEvent.commentAt >= latestDecision.commentAt)) {
    if (answerEvent.commentId !== latestDecision?.commentId) {
      return { action: "approve", mode: ANSWER_APPROVAL_MODE, ...answerEvent };
    }
  }
  if (!latestDecision) return { action: "skip", reason: "无 owner 有效表态（等整行「批准」/「不批准」，或答复快道条件不满足）" };
  if (latestDecision.kind === "approve") {
    return { action: "approve", mode: HUMAN_LOCAL_MODE, commentId: latestDecision.commentId, commentAt: latestDecision.commentAt };
  }
  return { action: "reject", commentId: latestDecision.commentId, commentAt: latestDecision.commentAt, excerpt: latestDecision.excerpt };
}

// ---------------------------------------------------------------------------
// 执行层
// ---------------------------------------------------------------------------

/** owner 解析（D3）：tfs.assignee → approval_mirror_map → 工作区成员 user_id；缺一环 → null（skip，不猜作者）。 */
export function resolveOwnerUserId(
  syncCfg: SyncConfig,
  tfsAssignee: string,
  members: Array<{ user_id?: string; name?: string; email?: string }>,
): { userId: string; memberName: string } | null {
  const map = syncCfg.sync.approval_mirror_map;
  if (!map) return null;
  const keys = extractOwnerKeys(tfsAssignee);
  const memberRef = map[keys.unique];
  if (!memberRef) return null;
  const member = members.find((m) => m.name === memberRef || m.email === memberRef);
  if (!member?.user_id) return null;
  return { userId: member.user_id, memberName: String(member.name ?? memberRef) };
}

interface Args {
  issue: string;
  config: string;
  dryRun?: boolean;
}

async function main(args: Args): Promise<number> {
  const out = (obj: Record<string, unknown>): void => {
    process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  };
  // 兄弟 sync-config 解析（D3，仿 finalize tfs_release）：--config 是 delivery 链 repo-registry，
  // 批准事实源在同目录 sync-config.json；缺失 → skipped 如实汇报（不误判为无批准）。
  const syncConfigPath = join(dirname(args.config), "sync-config.json");
  if (!existsSync(syncConfigPath)) {
    out({ result: "skipped", reason: `兄弟 sync-config.json 不存在（${syncConfigPath}），owner 映射不可考`, issue: args.issue });
    return 0;
  }
  const syncCfg = loadConfig(syncConfigPath);
  // 硬门控：bot 工作区不适用（防双通道竞争；bot 区 Issue 同样无胎记，必须工作区身份优先）
  if (syncCfg.sync.service_account) {
    out({ result: "skipped", reason: "sync.service_account 在位——bot 工作区不适用本地批准（归 D10/D13 通道）", issue: args.issue });
    return 0;
  }

  const client = new MulticaClient(syncCfg);
  const issue = client.getIssue(args.issue);
  const issueId = String(issue.id);
  const issueKey = String(issue.identifier ?? args.issue);
  const meta = issue.metadata ?? {};
  const status = String(issue.status ?? "");

  // owner 核验（映射缺失/成员不在 → skip，不猜作者）
  const owner = resolveOwnerUserId(syncCfg, meta["tfs.assignee"] ?? "", client.listMembers());
  if (!owner) {
    out({
      result: "skipped",
      reason: "owner 映射不可解析（approval_mirror_map 缺失 / tfs.assignee 未映射 / 映射目标不在工作区成员列表）",
      issue: issueKey, tfs_assignee: meta["tfs.assignee"] ?? null,
    });
    return 0;
  }

  // 时序闸锚点：timeline 读失败 → UnknownError → exit 3（不落账，不猜）
  const anchor = resolveReviewAnchor(client.listIssueTimeline(issueId), String(issue.created_at ?? ""));
  if (!anchor) throw new UnknownError("时序锚不可考（timeline 无 status_changed→analysis_review 且 issue created_at 缺失），拒绝落账");

  const comments = client.listIssueCommentsFull(issueId);
  const plan = planLocalApproval({
    meta, status, comments, anchor, ownerUserId: owner.userId,
    keyword: syncCfg.sync.approval_keyword,
  });
  if (plan.action === "skip" || plan.action === "noop") {
    out({ result: plan.action === "skip" ? "skipped" : "NOOP", reason: plan.reason, issue: issueKey });
    return 0;
  }

  if (args.dryRun) {
    out({ result: "dry_run", plan: { ...plan, owner: owner.memberName, anchor }, issue: issueIdForOut(issueKey, issueId) });
    return 0;
  }

  if (plan.action === "approve") {
    const verifyRequired = mapVerifyAgentRequired(meta["analysis.verify_agent.recommendation"]);
    if (verifyRequired === null) {
      throw new FailError(`analysis.verify_agent.recommendation 缺失/非法（值=${meta["analysis.verify_agent.recommendation"] ?? "空"}），verify 决策不猜，转人工`);
    }
    const sourceRaw = meta["analysis.source"];
    if (!sourceRaw) throw new FailError("analysis.source 缺失——批准来源快照不可缺（merge-approved 硬校验），转人工");
    let source: unknown;
    try { source = JSON.parse(sourceRaw); } catch { throw new FailError("analysis.source 不是合法 JSON，转人工"); }
    const approval = {
      decision: "approved",
      mode: plan.mode,
      by: owner.memberName,
      at: plan.commentAt,
      comment_ref: plan.commentId,
      verify_agent_required: verifyRequired,
      source,
    };
    client.setMetadata(issueId, { "analysis.human_approval": JSON.stringify(approval) });
    client.activateWithOwner(
      issueId,
      { ownerId: String(issue.assignee_id ?? ""), ownerType: String(issue.assignee_type ?? "").toLowerCase() },
      `本地批准已落账（analysis.human_approval，mode=${plan.mode}，评论 ${plan.commentId}），Issue 已回到 todo，请按批准结论续跑。`,
      approvalWakeKey(String(meta["tfs.id"] ?? issueId), plan.commentId),
    );
    if (!client.getIssueMetadata(issueId)["analysis.human_approval"]) {
      throw new UnknownError(`批准落账回读确认失败（human_approval 未落），需人工核对 Issue ${issueKey}`);
    }
    log(`[approve-local] ${issueKey} 批准落账 mode=${plan.mode} comment=${plan.commentId}`);
    out({ result: "PASS", action: "approved", mode: plan.mode, issue: issueKey, comment_ref: plan.commentId });
    return 0;
  }

  // reject：锚优先（同评论幂等 NOOP）→ blocked（--no-start）→ 确定性评论（内容查重）
  const existingRejectRaw = meta[HUMAN_REJECTION_KEY];
  if (existingRejectRaw) {
    try {
      const existing = JSON.parse(existingRejectRaw) as { comment_ref?: string };
      if (existing.comment_ref === plan.commentId) {
        out({ result: "NOOP", reason: `同一驳回评论 ${plan.commentId} 已落账（幂等锚）`, issue: issueKey });
        return 0;
      }
    } catch { /* 锚损坏不阻断——按新驳回重新落账 */ }
  }
  const rejection = { comment_ref: plan.commentId, at: plan.commentAt, by: owner.memberName };
  client.setMetadata(issueId, { [HUMAN_REJECTION_KEY]: JSON.stringify(rejection) });
  client.setIssueStatusNoStart(issueId, "blocked");
  const comment = [
    `【bot 驳回】本地审批未通过（${owner.memberName}，${plan.commentAt}，评论 ${plan.commentId}）`,
    ...plan.excerpt.map((l) => `> ${l}`),
    "Issue 已置 blocked。修改分析或说明后请重新进入待批语境，再评论表态。",
  ].join("\n");
  if (!comments.some((c) => typeof c.content === "string" && c.content === comment)) {
    client.addIssueComment(issueId, comment);
  }
  log(`[approve-local] ${issueKey} 驳回落账 comment=${plan.commentId}`);
  out({ result: "PASS", action: "rejected", issue: issueKey, comment_ref: plan.commentId });
  return 0;
}

function issueIdForOut(issueKey: string, issueId: string): string {
  return issueKey === issueId ? issueKey : `${issueKey} (${issueId})`;
}

export function registerAnalysisApproveLocal(group: Command): void {
  group
    .command("approve-local")
    .description("人区手动项本地批准落账（无胎记 ∧ 个人工作区；owner Issue 内评论批准/驳回，零 TFS 写入）")
    .requiredOption("--issue <key>", "Delivery Issue")
    .requiredOption("--config <path>", "delivery 链 repo-registry（兄弟 sync-config.json 提供 owner 映射与工作区身份）")
    .option("--dry-run", "只判定不写入")
    .action(async (args: Args) => {
      markLeafExecuted();
      try {
        process.exitCode = await main(args);
      } catch (exc) {
        const failed = exc instanceof FailError;
        process.stdout.write(JSON.stringify({ result: failed ? "FAIL" : "UNKNOWN", reason: exc instanceof Error ? exc.message : String(exc) }) + "\n");
        process.exitCode = failed ? 2 : 3;
      }
    });
}
