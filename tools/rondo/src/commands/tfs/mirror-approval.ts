/**
 * mirror-approval.ts — D13 批准/驳回双通道反向镜像（共享工作区 bot 自动跑方案 §10-D13 + 开发计划阶段 3.6）。
 *
 *   rondo tfs mirror-approval --config <人工作区 sync 配置> [--dry-run]
 *
 * 诉求：人不离开 Multica 也能表态——在自己工作区影子 Issue（in_review 栏，D12 胎记
 * tfs.bot_state=review）评论，本命令把决定评论镜像到 TFS（人工作区自己的 PAT → 评论作者=本人=
 * AssignedTo，D10 桥守卫②天然满足）。TFS 仍是唯一事实源；审批桥按既有三守卫裁决。
 *
 * 判定规则（方案 §10-D13 五条 + 2026-12-01 驳回扩展）：
 *   ① 只扫带镜像胎记 `tfs.bot_state=review` 的 Issue（人自己跑到 in_review 的无此键，天然排除）；
 *   ② 行首命中驳回关键词（与桥共用 DEFAULT_REJECT_KEYWORDS：「不批准」/「分析不合理」）→ 镜像
 *      **整条评论原文**（保留原因）；否则整行精确「批准」→ 镜像该行原文（守卫③ 要求整行）；
 *      非 owner 或模糊语义不镜像；
 *   ③ 评论作者 == 影子 metadata tfs.assignee 记载的人类 owner（本人批/驳自己的项）——
 *      作者映射显式配置 sync.approval_mirror_map（TFS unique name → 平台 member name/email），
 *      评论 author_id 对 member.user_id；映射缺失/对不上 → skip 不镜像（不猜作者）；
 *   ④ 幂等水印 metadata `tfs.approval_mirrored`（CSV 记已镜像评论 id，同评论绝不二次镜像）；
 *   ⑤ 镜像后由下一轮 approval-scan 按桥规则裁决：批准放行；驳回 → 摘 review 打 blocked 升级。
 *
 * mirror-answer（待定问题收口守卫 2026-12-02 v1.1，与上五条并列的第二扫描面）：
 *   扫带胎记 `tfs.bot_state=question` 的 Issue（待定态：分析结论含 open_decisions，bot 停手等输入）；
 *   本人（同一 approval_mirror_map 校验）新评论**任意内容**即答复 → 整条原文镜像 TFS
 *   → 代摘 TFS 侧 `multica:question` + `multica:blocked` 双标 → 落 `tfs.answer_mirrored` 水印（CSV）。
 *   bot 侧经既有 blocked 恢复链（intake-activate 见标消失）自动续跑，本命令不碰 bot 工作区。
 *   授权边界：仅 question 态允许「答复顺带摘标」；普通 blocked（升级 env/info/decision）项的评论
 *   绝不碰标签。崩溃续接：答复已镜像（水印在位）但摘标未完成 → 下轮仅摘标收尾。
 *
 * 门控：sync.service_account 在场 = bot 工作区 → skipped（反向镜像是人工作区物件）；
 *       approval_mirror_map 缺失 → skipped 零写入（未配置不猜）。
 * 挂载：人工作区既有 TFS Sync autopilot 链尾（reconcile → mirror-approval），不新增 autopilot。
 *
 * 退出码：0 全部成功（含全 skipped/空集）/ 2 存在单项失败 / 3 UNKNOWN / 64 用法错误。
 * 输出：stdout 仅一个 JSON 对象，日志走 stderr。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { UnknownError as CliUnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import {
  FailError as TfsFailError,
  UnknownError as TfsUnknownError,
} from "../../tfs/client.js";
import { cmdWorkItemComment, cmdWorkItemTags } from "../../tfs/api/workitem.js";
import { isMirrorComment, loadConfig, MulticaClient, type SyncConfig } from "./reconcile-workitem.js";
import { BLOCKED_TAG, DEFAULT_REJECT_KEYWORDS, QUESTION_TAG, isQuestionMirrorComment, normalizeCommentLines } from "./approval-bridge.js";

export const MIRROR_MARK = "review"; // 扫描胎记值：tfs.bot_state=review
export const MIRRORED_KEY = "tfs.approval_mirrored"; // 幂等水印（CSV comment id）
/** mirror-answer（待定问题收口守卫 2026-12-02 v1.1）：扫描胎记值 tfs.bot_state=question。 */
export const ANSWER_MARK = "question";
/** 答复镜像幂等水印（CSV comment id）。 */
export const ANSWER_MIRRORED_KEY = "tfs.answer_mirrored";
const DEFAULT_KEYWORD = "批准";

function log(msg: string): void {
  process.stderr.write(msg + "\n");
}

/** TFS 经办人整串 → 匹配键：unique name（<>内反斜杠后段，小写）与显示名。 */
export function extractOwnerKeys(tfsAssignee: string): { display: string; unique: string } {
  const m = tfsAssignee.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (!m) {
    const raw = tfsAssignee.trim();
    const seg = raw.includes("\\") ? raw.split("\\").pop() as string : raw;
    return { display: raw, unique: seg.trim().toLowerCase() };
  }
  const uniqueRaw = m[2].includes("\\") ? m[2].split("\\").pop() as string : m[2];
  return { display: m[1].trim(), unique: uniqueRaw.trim().toLowerCase() };
}

/** 待镜像候选（纯函数）：本人（author_id==ownerUserId）∧ 未镜像 ∧（行首驳回关键词 → 整条原文
 *  reject 优先；否则整行批准 → 该行原文 approve）；按创建序逐条。 */
export function planMirrorApproval(input: {
  comments: ReadonlyArray<{ id?: string; content?: string; author_id?: string; author_type?: string }>;
  ownerUserId: string;
  keyword?: string;
  rejectKeywords?: readonly string[];
  mirroredIds: ReadonlySet<string>;
}): {
  toMirror: Array<{ id: string; content: string; kind: "approve" | "reject" }>;
  skipped: Array<{ id?: string; reason: string }>;
} {
  const keyword = input.keyword ?? DEFAULT_KEYWORD;
  const rejects = input.rejectKeywords ?? DEFAULT_REJECT_KEYWORDS;
  const toMirror: Array<{ id: string; content: string; kind: "approve" | "reject" }> = [];
  const skipped: Array<{ id?: string; reason: string }> = [];
  for (const c of input.comments) {
    if (!c.id || typeof c.content !== "string") continue;
    if (input.mirroredIds.has(c.id)) { skipped.push({ id: c.id, reason: "水印已镜像" }); continue; }
    if (c.author_type !== "member" || c.author_id !== input.ownerUserId) { skipped.push({ id: c.id, reason: "作者非 owner（含 agent/他人），不镜像" }); continue; }
    // 防 self-loop（人侧影子收敛方案 2026-12-03 §3.5）：【TFS 镜像】机写块（通用评论镜像产物，
    // 发帖身份=owner 本人）不排除则被当成 owner 表态镜像回 TFS——镜像内容里的"整行「批准」"
    // 是带引号说明文字，本闸是兜底硬防线（整行精确匹配是第一道）。
    if (isMirrorComment(c.content)) { skipped.push({ id: c.id, reason: "【TFS 镜像】机写块（防 self-loop：机写内容非人表态），不镜像" }); continue; }
    const lines = normalizeCommentLines(c.content);
    const hasReject = lines.some((l) => rejects.some((k) => k !== "" && l.startsWith(k)));
    if (hasReject) {
      // 驳回/分析不合理：镜像整条原文（保留原因，D8 升级评论引用 TFS 评论行）
      toMirror.push({ id: c.id, content: c.content, kind: "reject" });
      continue;
    }
    const approveLine = lines.find((l) => l === keyword);
    if (approveLine) {
      toMirror.push({ id: c.id, content: approveLine, kind: "approve" });
      continue;
    }
    skipped.push({ id: c.id, reason: `无整行批准或行首驳回关键词（${rejects.join("/")}）——模糊语义不触发，转 TFS 通道或人工` });
  }
  return { toMirror, skipped };
}

/** 水印 CSV 追加（纯函数）。 */
export function appendWatermark(existing: string | undefined, commentId: string): string {
  const ids = (existing ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.includes(commentId)) ids.push(commentId);
  return ids.join(",");
}

/**
 * 待镜像答复候选（纯函数，mirror-answer）：question 态影子 Issue 上本人（author_id==ownerUserId）
 * 的未镜像新评论**任意内容**即答复（答复是自然语言输入，不定关键词）→ 整条原文镜像。
 * 授权边界：仅 question 态允许「答复顺带摘标」；普通 blocked（升级 env/info/decision）项的评论
 * 绝不碰标签——普通 blocked 的摘标是人「我处理完了」的声明，只能人来。
 * 防 self-loop（人侧展示方案 2026-12-03）：【TFS 待定镜像】机写块前缀排除——人工作区发帖身份
 * = owner 本人，不排除则镜像块被当成答复镜像回 TFS 并代摘双标（question 态被自己的镜像终结）。
 */
export function planMirrorAnswer(input: {
  comments: ReadonlyArray<{ id?: string; content?: string; author_id?: string; author_type?: string }>;
  ownerUserId: string;
  mirroredIds: ReadonlySet<string>;
}): {
  toMirror: Array<{ id: string; content: string }>;
  skipped: Array<{ id?: string; reason: string }>;
} {
  const toMirror: Array<{ id: string; content: string }> = [];
  const skipped: Array<{ id?: string; reason: string }> = [];
  for (const c of input.comments) {
    if (!c.id || typeof c.content !== "string") continue;
    if (input.mirroredIds.has(c.id)) { skipped.push({ id: c.id, reason: "水印已镜像" }); continue; }
    if (c.author_type !== "member" || c.author_id !== input.ownerUserId) { skipped.push({ id: c.id, reason: "作者非 owner（含 agent/他人），不镜像" }); continue; }
    if (isQuestionMirrorComment(c.content)) { skipped.push({ id: c.id, reason: "【TFS 待定镜像】机写块（防 self-loop：机写内容非人答复），不镜像不摘标" }); continue; }
    // 【TFS 镜像】机写块同款排除（人侧影子收敛方案 2026-12-03 §3.5：通用评论镜像产物）
    if (isMirrorComment(c.content)) { skipped.push({ id: c.id, reason: "【TFS 镜像】机写块（防 self-loop：机写内容非人答复），不镜像不摘标" }); continue; }
    if (!normalizeCommentLines(c.content).length) { skipped.push({ id: c.id, reason: "评论无文本内容，不镜像" }); continue; }
    toMirror.push({ id: c.id, content: c.content });
  }
  return { toMirror, skipped };
}

async function cmdMirrorApproval(opts: { config: string; dryRun: boolean }): Promise<Record<string, unknown>> {
  const cfg = loadConfig(opts.config);
  if (cfg.sync.service_account) {
    return { action: "mirror-approval", skipped: "bot 工作区（sync.service_account 在场），反向镜像是人工作区物件", mirrored: [], failed: [] };
  }
  const map = cfg.sync.approval_mirror_map;
  if (!map || Object.keys(map).length === 0) {
    return { action: "mirror-approval", skipped: "sync.approval_mirror_map 未配置（作者映射缺失，不猜）", mirrored: [], failed: [] };
  }
  const keyword = cfg.sync.approval_keyword ?? DEFAULT_KEYWORD;
  const client = new MulticaClient(cfg);
  const issues = client.findByMetadata("tfs.bot_state", MIRROR_MARK);
  const questionIssues = client.findByMetadata("tfs.bot_state", ANSWER_MARK);
  const members = issues.length + questionIssues.length > 0 ? client.listMembers() : [];
  const result: Record<string, unknown> = { action: "mirror-approval", dry_run: opts.dryRun, candidates: issues.length + questionIssues.length, mirrored: [], answered: [], skipped: [], failed: [] };

  /** owner 解析（两扫描面共用）：tfs.id/tfs.assignee 缺失、映射缺失、成员不在区 → skip 原因；否则给 user_id。 */
  const resolveOwner = (meta: Record<string, string>): { tfsId: string; ownerUserId: string } | { skip: string } => {
    const tfsId = meta["tfs.id"];
    const owner = meta["tfs.assignee"];
    if (!tfsId || !owner) return { skip: "tfs.id / tfs.assignee 缺失" };
    const keys = extractOwnerKeys(owner);
    const memberRef = map[keys.unique];
    if (!memberRef) return { skip: `owner unique name ${keys.unique} 无作者映射，不镜像` };
    const member = members.find((m) => m.name === memberRef || m.email === memberRef);
    if (!member?.user_id) return { skip: `映射目标 ${memberRef} 不在本工作区成员列表` };
    return { tfsId, ownerUserId: member.user_id };
  };

  for (const issue of issues) {
    const issueId = String(issue.id);
    const meta = issue.metadata ?? {};
    try {
      const resolved = resolveOwner(meta);
      if ("skip" in resolved) { (result.skipped as unknown[]).push({ tfs_id: meta["tfs.id"], issue_id: issueId, reason: resolved.skip }); continue; }
      const { tfsId, ownerUserId } = resolved;
      const mirroredIds = new Set((meta[MIRRORED_KEY] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
      const plan = planMirrorApproval({ comments: client.listIssueComments(issueId), ownerUserId, keyword, mirroredIds });
      if (plan.toMirror.length === 0) {
        (result.skipped as unknown[]).push({ tfs_id: tfsId, issue_id: issueId, reason: "无待镜像批准/驳回评论", detail: plan.skipped.length > 0 ? plan.skipped : undefined });
        continue;
      }
      if (opts.dryRun) {
        (result.mirrored as unknown[]).push({ tfs_id: tfsId, issue_id: issueId, dry_run: true, would_mirror: plan.toMirror });
        continue;
      }
      // 逐条镜像：原文写 TFS（本人 PAT → revisedBy=本人，守卫②天然满足）→ 水印落账
      const done: Array<{ comment_id: string; kind: "approve" | "reject"; content: string }> = [];
      for (const c of plan.toMirror) {
        const tmp = path.join(os.tmpdir(), `rondo-mirror-${process.pid}-${c.id}.md`);
        fs.writeFileSync(tmp, c.content, "utf8");
        try {
          await cmdWorkItemComment({ id: Number(tfsId), textFile: tmp });
        } finally {
          try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
        }
        client.setMetadata(issueId, { [MIRRORED_KEY]: appendWatermark(client.getIssueMetadata(issueId)[MIRRORED_KEY], c.id) });
        done.push({ comment_id: c.id, kind: c.kind, content: c.content });
        log(`mirrored(${c.kind}): issue ${issueId} 评论 ${c.id} → TFS ${tfsId}`);
      }
      (result.mirrored as unknown[]).push({ tfs_id: tfsId, issue_id: issueId, mirrored: done });
    } catch (exc) {
      if (exc instanceof CliUnknownError || exc instanceof TfsUnknownError) throw exc;
      if (exc instanceof TfsFailError) {
        log(`failed: issue ${issueId}: ${exc.message}`);
        (result.failed as unknown[]).push({ issue_id: issueId, error: exc.message });
        continue;
      }
      log(`failed: issue ${issueId}: ${exc}`);
      (result.failed as unknown[]).push({ issue_id: issueId, error: String(exc) });
    }
  }

  // mirror-answer（待定问题收口守卫）：question 态影子 Issue 上本人任意新评论 = 答复 → 原文镜像 TFS
  // → 代摘 multica:question + multica:blocked 双标 → tfs.answer_mirrored 水印。
  // bot 侧经既有 blocked 恢复链（intake-activate 见标消失）自动续跑，本命令不做任何 bot 侧动作。
  for (const issue of questionIssues) {
    const issueId = String(issue.id);
    const meta = issue.metadata ?? {};
    try {
      const resolved = resolveOwner(meta);
      if ("skip" in resolved) { (result.skipped as unknown[]).push({ tfs_id: meta["tfs.id"], issue_id: issueId, reason: resolved.skip }); continue; }
      const { tfsId, ownerUserId } = resolved;
      const mirroredIds = new Set((meta[ANSWER_MIRRORED_KEY] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
      const plan = planMirrorAnswer({ comments: client.listIssueComments(issueId), ownerUserId, mirroredIds });
      // 崩溃续接：答复已镜像（水印在位）但摘标未完成 → 摘标收尾（幂等，无评论可镜像也允许收）
      if (plan.toMirror.length === 0) {
        if (mirroredIds.size > 0 && !opts.dryRun) {
          await cmdWorkItemTags({ id: Number(tfsId), add: [], remove: [QUESTION_TAG, BLOCKED_TAG] });
          (result.answered as unknown[]).push({ tfs_id: tfsId, issue_id: issueId, mirrored: [], tags_removed: [QUESTION_TAG, BLOCKED_TAG], resumed: true });
        } else {
          (result.skipped as unknown[]).push({ tfs_id: tfsId, issue_id: issueId, reason: "无待镜像答复评论", detail: plan.skipped.length > 0 ? plan.skipped : undefined });
        }
        continue;
      }
      if (opts.dryRun) {
        (result.answered as unknown[]).push({ tfs_id: tfsId, issue_id: issueId, dry_run: true, would_mirror: plan.toMirror, would_remove_tags: [QUESTION_TAG, BLOCKED_TAG] });
        continue;
      }
      const done: Array<{ comment_id: string; content: string }> = [];
      for (const c of plan.toMirror) {
        const tmp = path.join(os.tmpdir(), `rondo-answer-${process.pid}-${c.id}.md`);
        fs.writeFileSync(tmp, c.content, "utf8");
        try {
          await cmdWorkItemComment({ id: Number(tfsId), textFile: tmp });
        } finally {
          try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
        }
        client.setMetadata(issueId, { [ANSWER_MIRRORED_KEY]: appendWatermark(client.getIssueMetadata(issueId)[ANSWER_MIRRORED_KEY], c.id) });
        done.push({ comment_id: c.id, content: c.content });
        log(`mirrored(answer): issue ${issueId} 评论 ${c.id} → TFS ${tfsId}`);
      }
      // 答复全部镜像完成后代摘双标（question 态专属授权；普通 blocked 项不进入本扫描面，绝不碰标）
      await cmdWorkItemTags({ id: Number(tfsId), add: [], remove: [QUESTION_TAG, BLOCKED_TAG] });
      (result.answered as unknown[]).push({ tfs_id: tfsId, issue_id: issueId, mirrored: done, tags_removed: [QUESTION_TAG, BLOCKED_TAG] });
    } catch (exc) {
      if (exc instanceof CliUnknownError || exc instanceof TfsUnknownError) throw exc;
      if (exc instanceof TfsFailError) {
        log(`failed: issue ${issueId}: ${exc.message}`);
        (result.failed as unknown[]).push({ issue_id: issueId, error: exc.message });
        continue;
      }
      log(`failed: issue ${issueId}: ${exc}`);
      (result.failed as unknown[]).push({ issue_id: issueId, error: String(exc) });
    }
  }
  return result;
}

/** commander 注册：group=tfs。failed 非空 → exit 2。 */
export function registerTfsMirrorApproval(group: Command): void {
  group
    .command("mirror-approval")
    .description("D13 批准/驳回+答复反向镜像(人工作区:扫胎记 tfs.bot_state=review 的 issue → 本人整行「批准」/行首「不批准」「分析不合理」评论镜像到 TFS + 水印幂等;扫 tfs.bot_state=question 待定态 → 本人任意评论镜像原文+代摘 question/blocked 双标+answer_mirrored 水印;--dry-run 预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      const argv = cmd.args as string[];
      const i = argv.indexOf("--config");
      const config = i !== -1 && i + 1 < argv.length ? argv[i + 1] : undefined;
      if (!config) {
        process.stderr.write("用法: rondo tfs mirror-approval --config <人工作区 sync-config> [--dry-run]\n");
        process.exit(64);
      }
      try {
        const result = await cmdMirrorApproval({ config, dryRun: argv.includes("--dry-run") });
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        throw new ExitSignal(((result.failed as unknown[]).length ?? 0) > 0 ? 2 : 0);
      } catch (e) {
        if (e instanceof ExitSignal) throw e;
        if (e instanceof CliUnknownError || e instanceof TfsUnknownError) {
          process.stderr.write(`UNKNOWN: ${e.message}\n`);
          process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: e.message }) + "\n");
          throw new ExitSignal(3);
        }
        throw e;
      }
    });
}
