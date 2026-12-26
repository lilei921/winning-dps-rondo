/**
 * approval-bridge.ts — D10 审批通知桥（共享工作区 bot 自动跑方案 §10-D10 + 开发计划阶段 3.1）。
 *
 * 两个子命令（均 bot 工作区专属：sync.service_account 缺省 = 个人工作区 → full NOOP skipped）：
 *
 *   rondo tfs review-request --id <tfs-id> --config <sync-config> [--dry-run]
 *     送出待批（桥 phase 1）：bot issue 已停 analysis_review（分析完成）→ 打 multica:review 标
 *     → TFS 待批评论（【bot 待批】模板：批准方式说明）→ 回派 metadata tfs.assignee 人类 owner
 *     → 回读确认。幂等：三步各自按现状判定；评论闸 = updates API 增量里是否已有本项【bot 待批】块
 *     （getWorkItem 的 System.History 只含最近一次修订——2026-11-27 实证，历史评论判定一律走 updates）。
 *     （部分失败重跑不重复评论）。issue status 非 analysis_review → skip（非待批语境）。
 *     TFS 状态守卫（2026-12-08 实证，TFS 272202）：送批前新鲜回读 System.State，
 *     非活动白名单（已建议/已分析/活动）→ skip，零写入——人直接在 TFS 关闭并清标后，
 *     Issue 可能仍停在 analysis_review，不能据此补打 review 标。
 *
 *   rondo tfs approval-scan --config <sync-config> [--dry-run]
 *     桥扫描放行（桥 phase 2，10min 轮询 autopilot 调用）：WIQL 扫 multica:review 标项 → 逐项三守卫：
 *       ① review 标新鲜回读仍在位（间隙摘除 → skip）；
 *       ② 评论作者 == 当前 AssignedTo（assigneeMatches 整串三形态；SA/他人评论一律排除，A18②/A20）；
 *       ③ 评论 HTML 归一化后存在整行 == 批准关键词（默认「批准」，sync.approval_keyword 可配，A18③）。
 *     决定评论只认「打标时刻之后」的（updates API 增量：tag 变更条目给打标时刻 markedAt（P11），
 *     fields.System.History.newValue 逐条给新评论，不解析累积态）。
 *     放行序列：镜像批准评论进 bot issue（幂等查重复用）→ 写 analysis.human_approval
 *     （comment_ref=镜像评论 ID，by/at 取自 TFS 批准评论，verify_agent_required 映射
 *     analysis.verify_agent.recommendation（required→true/not_required→false/缺失或非法→failed
 *     不猜），source 复制 analysis.source）→ 摘 review 标 → 改派回 SA → 置 todo 带启动
 *     （merge-approved 续跑触发）→ 回读确认。
 *     不批准（整行以「不批准」/「分析不合理」开头）/ 超时（sync.approval_timeout_hours，默认 24h）→ 升级：
 *     摘 review + 打 multica:blocked + D8 类别 decision 评论 + issue 置 blocked（--no-start）；
 *     AssignedTo 已是本人（待批派送形态），回派天然幂等。
 *     模糊语义（其他措辞评论）一律不触发，原地等下轮或超时（方案：模糊转人工）。
 *     人工作区 review 标项（无本工作区影子 issue / issue 非 analysis_review）一律 skip 不碰。
 *     终态残留清理（2026-12-08 实证）：本段 WIQL 排除终态，白名单外的 review 标永不成候选；
 *     故追加一次「review 标 ∧ 终态」扫描，逐项新鲜回读复判（状态回活动态则保留），
 *     只摘 review 标（不评论/不升级/不打 blocked），输出 cleaned[]（removed/dry_run）。
 *
 *   multica:hold 刹车（docs/plans/bot-auto-run/共享工作区bot自动跑-hold刹车语义落地方案.md，2026-12-07）：
 *     scanOne 在 review 守卫之后、裁决之前读 hold——在位 → skip，不批准/不驳回/不超时升级/
 *     不自动放行。hold 时长经 holdSuspendedMs 从 updates 历史推导，冻结 24h 超时与 D9 否决窗；
 *     评论过滤仍按原打标时刻（hold 期间写的决定在解除后生效）。执行层写入前再回读一次，
 *     判定与写入之间 hold 刚打上 → FAIL 停手（本轮 failed，下轮自然 skip）。
 *     hold 不终止在飞 Run——立即停止仍用 `multica issue cancel-task`。
 *
 *   D9 自动批（docs/plans/bot-auto-run/共享工作区bot自动跑-分析审批门自动批落地方案.md）：
 *     review-request 送批前内嵌 policy 分流（approval-policy.ts 纯函数，AI 不参与判定）：
 *     policy 缺失/非法/未启用 → 人工门原行为（policy 在场时评论附影子判定行供校准）；
 *     policy 命中且 enabled → 自动批序列：打 review 标 + 【bot 自动批准】评论（命中依据 +
 *     pending_until + 否决方式）+ 回派本人 + 写 analysis.auto_approval_pending（两段式①；
 *     human_approval 窗关才写，语义纯净）。
 *     approval-scan 对带 pending 项：否决窗取代超时（不超时升级）；窗内整行「批准」= 提前放行
 *     （原 approved 分支）；整行「不批准」= 否决走原升级 + 熔断计数（~/.multica/state/，
 *     达阈值跳闸一律 human_required，人工显式重开）；窗到期无否决 → executeAutoRelease：
 *     生效镜像评论 → human_approval{mode:auto, by="policy:auto-approval", policy{version,tier,
 *     scope_hash}}（ui_minor 档强制 verify_agent_required=true）→ 清 pending → 原放行序列。
 *
 *   待定问题收口守卫（docs/plans/bot-auto-run/共享工作区bot自动跑-待定问题收口守卫落地方案.md v1.6）：
 *     review-request 前置守卫（publish-analysis 与 policy 判定之前）：analysis.conclusion
 *     .open_decisions 非空 → 不送批，转待定态——【bot 待定】评论（updates History 查重幂等）+
 *     multica:question / multica:blocked 双标 + Issue blocked（--no-start）+
 *     analysis.open_decisions_pending 哈希锚点；形状非法 → fail-closed 压制自动批落人工门。
 *     conclusion 双形态（分析结论 metadata 投影优化 2026-12-08）：内联六字段 / 超阈值
 *     conclusion-ref/v1 指针（open_decisions 始终内联）；指针在送批时按 analysis.source
 *     固定 commit 解析 handoff 并校验 sha256c，失败只显性 SKIP 不阻断送批。
 *     答复链零改动：人侧答复由 D13 mirror-answer 镜像回 TFS 并代摘双标，bot 经既有
 *     blocked 恢复链（intake-activate）续跑，agent 消费答复清空 open_decisions 后再送批。
 *     v1.6 答复批准快道（答复即批准，用户裁决 2026-12-02）：open_decisions 已清空 +
 *     pending 键已删 + review/hold 标不在位 +【bot 待定】后存在 owner 答复评论 →
 *     不进审批门，直接落 human_approval{mode:answer_approval} 续跑（镜像答复进 Issue
 *     作 comment_ref 锚点 + 代摘双标 + 回派 SA + 置 todo 唤醒）。核验全部机器侧，
 *     无 agent 申报键——fail-safe：pending 残留或无答复一律回落正常审批门。
 *
 * 单项失败不中断其余项（failed 归单项）；UnknownError（身份/写未确认）上抛 = 整体停止。
 *
 * 退出码：0 全部成功（含全 skipped/空集）/ 2 存在单项失败 / 3 UNKNOWN / 64 用法错误。
 * 输出：stdout 仅一个 JSON 对象，日志走 stderr。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { Command } from "commander";
import { UnknownError as CliUnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import {
  TfsClient,
  FailError as TfsFailError,
  UnknownError as TfsUnknownError,
} from "../../tfs/client.js";
import { withTransientRetry } from "../../tfs/retry.js";
import {
  assigneeMatches,
  cmdWorkItemComment,
  cmdWorkItemSetAssignee,
  cmdWorkItemTags,
  getWorkItemUpdates,
  splitTags,
  type WorkItemUpdate,
} from "../../tfs/api/workitem.js";
import { repoBasenameFromUrl } from "../../clients/runtime-paths.js";
import { approvalWakeKey } from "./wake-events.js";
import {
  conclusionViolations,
  normalizeConclusion,
  openDecisionsViolations,
  type AnalysisConclusion,
  type AnalysisFacts,
  type OpenDecision,
} from "../../tfs/analysis-block.js";
import { parseAnalysisSource, readAnalysisArtifact, type AnalysisSource } from "../analysis/source.js";
import {
  conclusionHash,
  conclusionRefViolations,
  isConclusionRef,
  CONCLUSION_HANDOFF_FILE,
  type ConclusionRef,
} from "../analysis/facts.js";
import { cmdPublishAnalysisWithFacts, type PublishAnalysisCoreOpts } from "./publish-analysis.js";
import {
  AUTO_APPROVE_MARK,
  AUTO_RELEASE_MARK,
  PENDING_KEY,
  computePendingUntil,
  evaluatePolicy,
  loadPolicy,
  loadPolicyState,
  parseApprovalScope,
  parsePending,
  recordVeto,
  type AutoApprovalPending,
  type PolicyDecision,
  type PolicyFile,
} from "./approval-policy.js";
import { loadConfig, MulticaClient, type SyncConfig } from "./reconcile-workitem.js";

export const REVIEW_TAG = "multica:review";
/** 审批桥可处理的工作项状态白名单（与准入同口径）：phase 1 送批与 phase 2 扫描共用。
 *  白名单外（已关闭/已解决/已移除等终态）= 桥不处理的语境，review 标只能是残留。
 *  2026-12-08 实证（TFS 272202）：人直接关闭并清标后，phase 1 只看 Issue 状态仍会补打 review，
 *  而 phase 2 WIQL 排除终态 → 标永远无人摘。故送批前加状态守卫，扫描段补终态残留清理。 */
export const ACTIVE_TFS_STATES: ReadonlySet<string> = new Set(["已建议", "已分析", "活动"]);
const ACTIVE_TFS_STATES_WIQL = "('已建议','已分析','活动')";

/** 状态守卫判定（纯函数）：白名单外一律不送批（fail-safe，含空 state）。 */
export function isActiveTfsState(state: string | null | undefined): boolean {
  return ACTIVE_TFS_STATES.has(String(state ?? "").trim());
}
/** 导出供 D13 mirror-answer 代摘双标（question 态专属授权；普通 blocked 摘标权仍在人）。 */
export const BLOCKED_TAG = "multica:blocked";
const HOLD_TAG = "multica:hold";
/** 导出供 pr-request / hold 命令复用同一字面（hold 落地方案 2026-12-07）。 */
export { HOLD_TAG };
/** 待定问题收口守卫（2026-12-02 方案 v1.1）：与 blocked 双标同在 = 「等答复」（区分升级转人工），
 *  同时是 D13 mirror-answer 代摘双标的授权依据。 */
export const QUESTION_TAG = "multica:question";
/** 【bot 待定】评论块标记（守卫幂等查重闸，与【bot 待批】同法走 updates History 增量）。 */
export const OPEN_DECISIONS_MARK = "【bot 待定】";
/** 守卫落账锚点 metadata 键：sha256(归一化 open_decisions JSON)。 */
export const OPEN_DECISIONS_PENDING_KEY = "analysis.open_decisions_pending";
const DEFAULT_APPROVE_KEYWORD = "批准";
/** 驳回关键词（行首匹配，任一命中即 reject）：主动拒绝与「分析不合理」同义收敛，
 *  桥与 D13 镜像共用同一清单（人工作区驳回评论镜像后才可被桥识别）。 */
export const DEFAULT_REJECT_KEYWORDS: readonly string[] = ["不批准", "分析不合理"];
const DEFAULT_TIMEOUT_HOURS = 24;

function log(msg: string): void {
  process.stderr.write(msg + "\n");
}

// ---------------------------------------------------------------------------
// 纯函数层（单测锚点）
// ---------------------------------------------------------------------------

/**
 * 评论 HTML → 纯文本行（A18③ 归一化算法，4 真实样本验证过的规则）：
 * <br>/</p>/</div>/</li> 一律折算换行 → 剥剩余标签 → HTML 实体反转义（&amp; 最后）
 * → &nbsp; → 空格 → 按行 trim → 滤空行。网页端裸文本（无 HTML 包裹）天然兼容。
 * 批准判定必须按此纯文本行等值匹配，不可按 HTML 段落切（markdown 软换行不产生新段落）。
 */
export function normalizeCommentLines(input: string): string[] {
  return input
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** updates API 单条修订的规整形态（A18② 字段路径已实证）。 */
export type { WorkItemUpdate } from "../../tfs/api/workitem.js";

/** 打标时刻（P11）：最近一条「System.Tags 旧值不含、新值含」目标标的修订的 ChangedDate。找不到 → null。 */
export function findTagMarkTime(updates: readonly WorkItemUpdate[], tag: string): string | null {
  const lower = tag.toLowerCase();
  for (let i = updates.length - 1; i >= 0; i--) {
    const u = updates[i];
    if (u.tagsNew === undefined) continue;
    const had = splitTags(u.tagsOld ?? "").some((t) => t.toLowerCase() === lower);
    const has = splitTags(u.tagsNew).some((t) => t.toLowerCase() === lower);
    if (!had && has) return u.at || null;
  }
  return null;
}

/**
 * hold 暂停时长（毫秒）：[sinceIso, nowIso] 区间内 multica:hold 在位的累计时间（纯函数）。
 * 数据源 = updates 的 tagsOld/tagsNew + at（与 findTagMarkTime 同源），支持多段加/摘：
 * hold 早于 since 的区间裁剪到 since；已摘的段按「加 → 摘」夹逼，尾部未摘的段算到 now。
 * 时间字段缺失/非法 → 该段不计入（保守方向：宁可按时升级，不无限期挂起）；now ≤ since → 0。
 */
export function holdSuspendedMs(updates: readonly WorkItemUpdate[], sinceIso: string, nowIso: string): number {
  const since = Date.parse(sinceIso);
  const now = Date.parse(nowIso);
  if (!Number.isFinite(since) || !Number.isFinite(now) || now <= since) return 0;
  const transitions = updates
    .filter((u) => u.tagsNew !== undefined && u.at && Number.isFinite(Date.parse(u.at)))
    .map((u) => ({
      at: Date.parse(u.at),
      rev: u.rev,
      had: splitTags(u.tagsOld ?? "").some((t) => t.toLowerCase() === HOLD_TAG),
      has: splitTags(u.tagsNew).some((t) => t.toLowerCase() === HOLD_TAG),
    }))
    .filter((t) => t.had !== t.has)
    .sort((a, b) => a.at - b.at || a.rev - b.rev);
  const overlap = (start: number, end: number): number => {
    const s = Math.max(start, since);
    const e = Math.min(end, now);
    return e > s ? e - s : 0;
  };
  let held = 0;
  let holdStart: number | null = null;
  for (const t of transitions) {
    if (t.has) {
      if (holdStart === null) holdStart = t.at;
    } else if (holdStart !== null) {
      held += overlap(holdStart, t.at);
      holdStart = null;
    }
  }
  if (holdStart !== null) held += overlap(holdStart, now);
  return held;
}

/** 打标后的新评论（判定输入）：markedAt 之后且带 History 增量的修订，归一化出行。 */
export function commentsAfterMark(updates: readonly WorkItemUpdate[], markedAt: string): Array<{ author: string; at: string; lines: string[] }> {
  const mark = Date.parse(markedAt);
  return updates
    .filter((u) => u.historyNew !== undefined && u.at && Date.parse(u.at) > mark)
    .map((u) => ({ author: u.author, at: u.at, lines: normalizeCommentLines(u.historyNew as string) }));
}

export type ApprovalDecision =
  | { action: "approve"; comment: { author: string; at: string; lines: string[] } }
  | { action: "reject"; comment: { author: string; at: string; lines: string[] } }
  | { action: "timeout"; markedAt: string }
  | { action: "wait"; reason: string };

/**
 * 三守卫②③ + 不批准/超时判定（纯函数）。
 * 决定性评论 = 作者 == AssignedTo（守卫②）的打标后新评论；按时间降序取最新一条含决定的：
 * 整行 == 批准关键词 → approve；行首 == 任一驳回关键词（默认「不批准」/「分析不合理」）→ reject；
 * 同评论兼有 → reject 优先（保守）。
 * 无决定评论：超过 timeoutHours → timeout；否则 wait（模糊语义不触发 = 转人工等超时，方案 D10）。
 */
export function planApprovalDecision(input: {
  assignedTo: string;
  markedAt: string;
  now: string;
  timeoutHours: number;
  /** hold 冻结时长（毫秒，holdSuspendedMs 结果）：仅从等待时长中扣除，评论过滤仍按 markedAt。 */
  heldMs?: number;
  approveKeyword?: string;
  rejectKeywords?: readonly string[];
  comments: ReadonlyArray<{ author: string; at: string; lines: string[] }>;
}): ApprovalDecision {
  const approve = input.approveKeyword ?? DEFAULT_APPROVE_KEYWORD;
  const rejects = input.rejectKeywords ?? DEFAULT_REJECT_KEYWORDS;
  const mine = input.comments
    .filter((c) => assigneeMatches(input.assignedTo, c.author))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  for (const c of mine) {
    const hasReject = c.lines.some((l) => rejects.some((k) => k !== "" && l.startsWith(k)));
    const hasApprove = c.lines.some((l) => l === approve);
    if (hasReject) return { action: "reject", comment: c };
    if (hasApprove) return { action: "approve", comment: c };
  }
  const heldMs = Math.max(0, input.heldMs ?? 0);
  const waitedMs = Date.parse(input.now) - Date.parse(input.markedAt) - heldMs;
  if (waitedMs > input.timeoutHours * 3600_000) return { action: "timeout", markedAt: input.markedAt };
  const others = input.comments.length - mine.length;
  const heldNote = heldMs > 0 ? `；hold 暂停 ${Math.round(heldMs / 60000)}min 不计` : "";
  return { action: "wait", reason: `待批中（已等 ${Math.round(waitedMs / 60000)}min${heldNote}；本人决定评论 0 条${others > 0 ? `，他人评论 ${others} 条已排除` : ""}）` };
}

/** review-request 落写计划（纯函数）：三步各自幂等判定；评论闸 = History 已含本项【bot 待批】块。 */
export function planReviewRequest(input: {
  tags: readonly string[];
  assignedTo: string | null | undefined;
  returnTo: string | undefined;
  historyHasRequest: boolean;
}): { action: "skip"; reason: string } | { action: "fail"; reason: string } | {
  action: "send";
  addReview: boolean;
  needComment: boolean;
  reassign: boolean;
  changed: boolean;
} {
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  if (tagSet.has(HOLD_TAG)) return { action: "skip", reason: "multica:hold 在位（人的刹车），不送待批" };
  if (tagSet.has(BLOCKED_TAG)) return { action: "skip", reason: "multica:blocked 在位（升级中），不送待批" };
  if (!input.returnTo?.trim()) return { action: "fail", reason: "metadata tfs.assignee 缺失/为空——回寄地址缺失，停手不猜（方案 §3.2）" };
  const addReview = !tagSet.has(REVIEW_TAG);
  const needComment = !input.historyHasRequest;
  const reassign = !assigneeMatches(input.assignedTo, input.returnTo);
  return { action: "send", addReview, needComment, reassign, changed: addReview || needComment || reassign };
}

/** approval-scan 单项守卫判定（纯函数）：新鲜回读后的 review 守卫 + 回寄地址 + 作者守卫 + hold 刹车。 */
export type ApprovalScanGate =
  | { action: "process" }
  | { action: "skip"; reason: string }
  | { action: "fail"; reason: string };

export function planApprovalScanGate(input: {
  tags: readonly string[];
  assignedTo: string | null;
  returnTo: string | undefined;
}): ApprovalScanGate {
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  if (!tagSet.has(REVIEW_TAG)) return { action: "skip", reason: "间隙中 review 标已摘（守卫①），不碰" };
  if (!input.returnTo?.trim()) return { action: "fail", reason: "Issue metadata tfs.assignee 缺失/为空——回寄地址缺失，停手不猜（方案 §3.2）" };
  if (!assigneeMatches(input.assignedTo, input.returnTo)) {
    return { action: "skip", reason: `AssignedTo（${input.assignedTo ?? "空"}）非人类 owner（待批派送未完成或人改过派），不碰` };
  }
  // hold 是人的最高刹车：在位一律不裁决（人工批准/驳回、超时升级、D9 放行全部停手），留审计 skip。
  if (tagSet.has(HOLD_TAG)) return { action: "skip", reason: "multica:hold 在位（人的刹车），不裁决不升级不自动放行" };
  return { action: "process" };
}

/**
 * 终态残留清理判定（approval-scan 清理段，2026-12-08 实证修复）：
 * WIQL 扫 `review 标 ∧ 终态` 后新鲜回读再判定——只有「review 标在位 ∧ state 明确且非活动态」
 * 才摘标；状态回到活动态（回核竞态）或 state 为空（读不到）一律 fail-closed 不碰。
 * 只摘 review 标，不评论、不升级、不打 blocked。
 */
export function planTerminalReviewCleanup(input: { state: string | null | undefined; tags: readonly string[] }):
  { action: "clean" } | { action: "skip"; reason: string } {
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  if (!tagSet.has(REVIEW_TAG)) return { action: "skip", reason: "review 标不在位（无需清理）" };
  const state = String(input.state ?? "").trim();
  if (!state) return { action: "skip", reason: "state 读取为空，fail-closed 不摘标" };
  if (ACTIVE_TFS_STATES.has(state)) return { action: "skip", reason: `state=${state} 已回活动态（回核竞态），保留 review 标` };
  return { action: "clean" };
}

export type BuildPublishFactsResult =
  | { facts: AnalysisFacts }
  /** 指针形态：需在 publish 前异步解析固定 commit 的 handoff（软门控）。 */
  | { resolve: { ref: ConclusionRef; source: AnalysisSource } }
  | { skip: string };

/**
 * D15：从 Issue metadata 组装 publish-analysis 入参（纯函数，单测锚点）。
 * 结论源 = analysis.conclusion：小结论内联六字段 JSON；超阈值结论为
 * conclusion-ref/v1 指针（2026-12-08 投影优化），此时返回「待解析引用」，
 * 由 publishAnalysisConclusion 在固定 commit 读 handoff 解析（保持纯函数可单测）。
 * 来源 = analysis.source（repo_url/branch/commit）→ 标识块的 repo@commit。
 * 任一前置缺失/非法 → skip（软契约：不阻断送批，只显性记录原因）。
 */
export function buildAnalysisPublishFacts(
  metadata: Record<string, string | undefined>,
  issueId: string,
  serviceAccount: string,
): BuildPublishFactsResult {
  if (!serviceAccount.trim()) return { skip: "sync.service_account 缺失（非 bot 工作区）" };
  const rawSource = metadata["analysis.source"];
  if (!rawSource?.trim()) return { skip: "analysis.source 缺失（分析未收口或旧版分析）" };
  let source;
  try {
    source = parseAnalysisSource(rawSource, metadata["analysis.change_ref"]);
  } catch (e) {
    return { skip: `analysis.source 非法: ${(e as Error).message}` };
  }
  const rawConclusion = metadata["analysis.conclusion"];
  if (!rawConclusion?.trim()) return { skip: "analysis.conclusion 缺失（旧版分析或未提供六字段结论）" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawConclusion);
  } catch {
    return { skip: "analysis.conclusion 不是合法 JSON" };
  }
  if (isConclusionRef(parsed)) {
    const violations = conclusionRefViolations(parsed);
    if (violations.length > 0) return { skip: `analysis.conclusion 指针非法: ${violations.join("; ")}` };
    const ref = parsed as unknown as ConclusionRef;
    if (ref.change_ref !== source.change_ref) {
      return { skip: `analysis.conclusion 指针 change_ref=${ref.change_ref} 与 analysis.source=${source.change_ref} 不一致` };
    }
    return { resolve: { ref, source } };
  }
  const violations = conclusionViolations(parsed);
  if (violations.length > 0) return { skip: `analysis.conclusion 非法: ${violations.join("; ")}` };
  return {
    facts: {
      serviceAccount: serviceAccount.trim(),
      source: {
        repo: repoBasenameFromUrl(source.repo_url) || source.repo_url,
        ref: source.branch,
        commit: source.commit,
      },
      conclusion: normalizeConclusion(parsed as Record<string, unknown>),
      fullRef: `Issue ${issueId} / Change ${source.change_ref}`,
    },
  };
}

/** 指针形态解析器：固定 commit 读 analysis-handoff.json#conclusion 并校验 sha256c。 */
export type ConclusionResolver = (ref: ConclusionRef, source: AnalysisSource, rootRepo?: string) => Promise<AnalysisConclusion>;

export async function resolveConclusionRef(
  ref: ConclusionRef,
  source: AnalysisSource,
  rootRepo?: string,
): Promise<AnalysisConclusion> {
  const artifact = await readAnalysisArtifact(source, CONCLUSION_HANDOFF_FILE, rootRepo);
  let handoff: unknown;
  try {
    handoff = JSON.parse(artifact.content);
  } catch {
    throw new CliUnknownError(`${CONCLUSION_HANDOFF_FILE} 不是合法 JSON，结论指针不可解析`);
  }
  const raw = (handoff as Record<string, unknown> | null)?.["conclusion"];
  const violations = conclusionViolations(raw);
  if (violations.length > 0) throw new CliUnknownError(`${CONCLUSION_HANDOFF_FILE}#conclusion 非法: ${violations.join("; ")}`);
  const normalized = normalizeConclusion(raw as Record<string, unknown>);
  if (conclusionHash(normalized) !== ref.sha256c) {
    throw new CliUnknownError(`${CONCLUSION_HANDOFF_FILE}#conclusion 哈希与指针不一致（结论被后续修改？）`);
  }
  return normalized;
}

/**
 * D15：结论发布软门控——任何失败折叠进返回对象并记日志，绝不向送批流程抛出。
 * 默认实现走 publish-analysis 的内存入参接缝；单测注入 fake impl 覆盖折叠语义。
 * 指针形态：解析失败同样折叠为 SKIPPED（每轮 review-request 幂等重试）。
 */
export async function publishAnalysisConclusion(
  input: {
    built: BuildPublishFactsResult; tfsId: number; serviceAccount: string; dryRun: boolean; project?: string;
    /** 指针形态拼 fullRef 用（与内联形态的 Issue 标识保持一致）。 */
    issueId?: string;
    /** 非 TFS 来源（gitee SSH）解析指针需根仓检出路径；TFS 来源不用。 */
    rootRepo?: string;
  },
  publishImpl: (facts: AnalysisFacts, opts: PublishAnalysisCoreOpts) => Promise<Record<string, unknown>> = cmdPublishAnalysisWithFacts,
  resolveImpl: ConclusionResolver = resolveConclusionRef,
): Promise<Record<string, unknown>> {
  if ("skip" in input.built) return { result: "SKIPPED", reason: input.built.skip };
  let facts: AnalysisFacts;
  if ("resolve" in input.built) {
    let conclusion: AnalysisConclusion;
    try {
      conclusion = await resolveImpl(input.built.resolve.ref, input.built.resolve.source, input.rootRepo);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return { result: "SKIPPED", reason: `结论指针解析失败: ${reason}` };
    }
    const source = input.built.resolve.source;
    facts = {
      serviceAccount: input.serviceAccount.trim(),
      source: {
        repo: repoBasenameFromUrl(source.repo_url) || source.repo_url,
        ref: source.branch,
        commit: source.commit,
      },
      conclusion,
      fullRef: `Issue ${input.issueId ?? input.tfsId} / Change ${source.change_ref}`,
    };
  } else {
    facts = input.built.facts;
  }
  try {
    const out = await publishImpl(facts, {
      id: input.tfsId,
      serviceAccount: input.serviceAccount,
      dryRun: input.dryRun,
      project: input.project,
    });
    return { result: "PASS", ...out };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const result = e instanceof TfsFailError
      ? "FAIL"
      : e instanceof CliUnknownError || e instanceof TfsUnknownError
        ? "UNKNOWN"
        : "FAIL";
    log(`[review-request] 结论发布 ${result}（TFS ${input.tfsId}）：${reason}`);
    return { result, reason };
  }
}

/** 待批评论模板（【bot 待批】块标记是 review-request 的幂等闸）。 */
export function buildReviewRequestComment(input: {
  tfsId: string;
  workspaceId: string;
  issueId: string;
  timeoutHours: number;
  approveKeyword: string;
  rejectKeywords: readonly string[];
  /** D9：policy 影子判定行（可选，附加在末尾；不影响块标记幂等闸）。 */
  policyNote?: string;
}): string {
  const lines = [
    "【bot 待批】",
    `- 工作项：TFS ${input.tfsId} 分析已完成，等待批准。`,
    // `- 分析产物：workspace ${input.workspaceId} / issue ${input.issueId}（正文与 metadata 含分析事实；运维定位：multica issue get ${input.issueId} --workspace-id ${input.workspaceId}）`,
    `- 批准方式：回复本工作项，整行「${input.approveKeyword}」；不批准/分析不合理请回复「${input.rejectKeywords.join("：<原因>」或「")}：<原因>」。其他措辞一律不触发。`,
    `- 超时：${input.timeoutHours}h 无有效回复自动升级（摘 review 打 multica:blocked 转人工）。`,
  ];
  if (input.policyNote) lines.push(`- ${input.policyNote}`);
  return lines.join("\n");
}

/** D9：policy 内部原因转成人话（只用于评论展示；decision.reasons 本身保持机器可读原样）。 */
export function humanizePolicyReason(reason: string): string {
  const r = reason.trim();
  const exact: Record<string, string> = {
    "analysis.approval_scope 缺失/非法（声明缺失不放行）": "分析没有附上「改动范围声明」，缺声明的一律不自动放行",
    "声明触碰对外契约": "改动涉及对外契约",
    "声明触碰权限/路由": "改动涉及权限或路由",
    "声明触碰数据/迁移": "改动涉及数据或迁移",
  };
  if (exact[r]) return exact[r];
  if (r.startsWith("熔断已触发")) return "自动批准已熔断（之前出现过否决），须人工重新开启";
  const veto = r.match(/^路径 (.+?) 命中一票否决项 (.+)$/);
  if (veto) return `改动路径 ${veto[1]} 属于不允许自动批的范围（${veto[2]}）`;
  const allowlist = r.match(/^路径 (.+?) 未命中 UI allowlist.*$/);
  if (allowlist) return `改动路径 ${allowlist[1]} 不在 UI 小改白名单内`;
  const repos = r.match(/^受影响仓库 (\d+) 超阈值 (\d+)$/);
  if (repos) return `涉及仓库 ${repos[1]} 个，超过自动批准上限 ${repos[2]} 个`;
  const size = r.match(/^规模超阈值（(.+)）$/);
  if (size) return `改动规模超过自动批准上限（${size[1]}）`;
  if (r.startsWith("change_kind")) return "分析没有标注改动类型，无法自动判定";
  if (r.startsWith("policy 未定义")) return "自动批准规则里没有定义对应档位";
  if (r.includes("ui_minor 档要求验收标准完备声明")) return "UI 小改档要求提供完整的验收标准";
  if (r.startsWith("verify_agent.recommendation")) return "验证建议缺失或非法，无法自动放行";
  return r;
}

const TIER_LABEL: Record<string, string> = { corrective: "低风险修正", ui_minor: "UI 小改" };

/** policy 判定附注行（送批评论末尾；policy 文件在场时才产生）——面向审批人的人话说明。 */
export function buildPolicyNote(decision: PolicyDecision, enabled: boolean): string | null {
  if (decision.decision === "off") return null;
  if (decision.decision === "auto_approve") {
    const tier = TIER_LABEL[decision.tier] ?? decision.tier;
    return enabled
      ? `自动批准预检：本项符合自动批准条件（${tier}档）。`
      : `自动批准预检：本项符合自动批准条件（${tier}档）；自动批准尚未启用，本次仍请人工批准。`;
  }
  const reasons = decision.reasons.map(humanizePolicyReason).join("；");
  return enabled
    ? `自动批准预检：本项不符合自动批准条件（原因：${reasons}），转人工批准。`
    : `自动批准预检：本项不符合自动批准条件（原因：${reasons}）。本次仍请人工批准。`;
}

/** 自动批送出评论（【bot 自动批准】块标记是 auto 路径的评论幂等闸；语义锚点在 TFS）。 */
export function buildAutoApproveComment(input: {
  tfsId: string;
  workspaceId: string;
  issueId: string;
  tier: string;
  reasons: readonly string[];
  policyVersion: string;
  pendingUntil: string;
  approveKeyword: string;
  rejectKeywords: readonly string[];
}): string {
  return [
    AUTO_APPROVE_MARK,
    `- 工作项：TFS ${input.tfsId} 分析已完成，命中自动批策略（policy v${input.policyVersion}，tier ${input.tier}），否决窗到期未否决将自动续跑。`,
    ...input.reasons.map((r) => `- 命中依据：${r}`),
    // `- 分析产物：workspace ${input.workspaceId} / issue ${input.issueId}（运维定位：multica issue get ${input.issueId} --workspace-id ${input.workspaceId}）`,
    `- 否决窗：截至 ${input.pendingUntil}（工作时段顺延）；窗内回复整行「${input.rejectKeywords.join("：<原因>」或「")}：<原因>」即否决并转人工。`,
    `- 提前放行：窗内回复整行「${input.approveKeyword}」立即生效。其他措辞一律不触发。`,
  ].join("\n");
}

/** 自动批生效镜像评论（窗到期放行时写入 bot issue；comment_ref 审计锚点，幂等按头两行查重）。 */
export function buildAutoReleaseComment(input: {
  tfsId: string;
  tier: string;
  policyVersion: string;
  pendingUntil: string;
  scopeHash: string;
}): string {
  return [
    AUTO_RELEASE_MARK,
    `- TFS ${input.tfsId} 否决窗到期（${input.pendingUntil}）无否决，按 policy v${input.policyVersion}（tier ${input.tier}）自动批生效。`,
    `- scope_hash：${input.scopeHash}`,
    `- 语义锚点：TFS 侧【bot 自动批准】评论（含命中依据与否决窗说明）。`,
  ].join("\n");
}

/** 既有生效镜像查重（幂等恢复：镜像已写、metadata 未及写的崩溃场景复用旧评论 ID）。 */
export function findExistingAutoRelease(comments: ReadonlyArray<{ id?: string; content?: string }>, pending: AutoApprovalPending): string | null {
  const head = `否决窗到期（${pending.pending_until}）`;
  const hits = comments.filter((c) => typeof c.id === "string" && typeof c.content === "string" && c.content.startsWith(AUTO_RELEASE_MARK) && c.content.includes(head));
  if (hits.length > 1) throw new TfsUnknownError(`自动批生效镜像查重命中 ${hits.length} 条（pending_until=${pending.pending_until}），无法唯一认领`);
  return hits.length === 1 ? (hits[0].id as string) : null;
}

/** 批准镜像评论（TFS → bot issue；头部携带作者/时间审计锚，幂等查重按头两行匹配）。 */
export function buildApproveMirrorComment(input: { tfsId: string; author: string; at: string; lines: readonly string[] }): string {
  return [
    "【TFS 批准镜像】",
    `- TFS ${input.tfsId} 评论作者：${input.author}；时间：${input.at}`,
    "",
    ...input.lines,
  ].join("\n");
}

/** 在既有评论里找本批准的镜像（幂等恢复：镜像已写、metadata 未及写的崩溃场景复用旧评论 ID）。 */
export function findExistingMirror(comments: ReadonlyArray<{ id?: string; content?: string }>, input: { author: string; at: string }): string | null {
  const head = `评论作者：${input.author}；时间：${input.at}`;
  const hits = comments.filter((c) => typeof c.id === "string" && typeof c.content === "string" && c.content.startsWith("【TFS 批准镜像】") && c.content.includes(head));
  if (hits.length > 1) throw new TfsUnknownError(`镜像评论查重命中 ${hits.length} 条（author=${input.author}, at=${input.at}），无法唯一认领`);
  return hits.length === 1 ? (hits[0].id as string) : null;
}

/** 答复镜像评论（TFS → bot issue；v1.6 快道批准证据锚，与批准镜像同构、头部区分审计语义）。 */
export function buildAnswerMirrorComment(input: { tfsId: string; author: string; at: string; lines: readonly string[] }): string {
  return [
    "【TFS 答复镜像】",
    `- TFS ${input.tfsId} 评论作者：${input.author}；时间：${input.at}`,
    "",
    ...input.lines,
  ].join("\n");
}

/** 在既有评论里找本答复的镜像（幂等恢复，与 findExistingMirror 同法按头两行匹配）。 */
export function findExistingAnswerMirror(comments: ReadonlyArray<{ id?: string; content?: string }>, input: { author: string; at: string }): string | null {
  const head = `评论作者：${input.author}；时间：${input.at}`;
  const hits = comments.filter((c) => typeof c.id === "string" && typeof c.content === "string" && c.content.startsWith("【TFS 答复镜像】") && c.content.includes(head));
  if (hits.length > 1) throw new TfsUnknownError(`答复镜像评论查重命中 ${hits.length} 条（author=${input.author}, at=${input.at}），无法唯一认领`);
  return hits.length === 1 ? (hits[0].id as string) : null;
}

/** verify_agent_required 映射（recommendation ∈ {required, not_required}；缺失/非法 → null 不猜）。 */
export function mapVerifyAgentRequired(recommendation: string | undefined): boolean | null {
  if (recommendation === "required") return true;
  if (recommendation === "not_required") return false;
  return null;
}

/** 不批准/超时升级评论（D8 风格，类别 decision）。 */
export function buildBridgeEscalationComment(input: {
  kind: "reject" | "timeout";
  tfsId: string;
  markedAt: string;
  timeoutHours: number;
  rejectBy?: string;
  rejectAt?: string;
  rejectLines?: readonly string[];
}): string {
  const head = input.kind === "reject" ? "【bot 升级】审批未通过" : "【bot 升级】审批桥超时";
  const lines = [
    head,
    `- 类别：decision`,
    `- 工作项：TFS ${input.tfsId}（multica:review 打标时刻 ${input.markedAt}）`,
  ];
  if (input.kind === "reject") {
    lines.push(`- ${input.rejectBy} 于 ${input.rejectAt} 回复：`);
    for (const l of input.rejectLines ?? []) lines.push(`  > ${l}`);
  } else {
    lines.push(`- 待批超过 ${input.timeoutHours}h 无有效批准/不批准回复。`);
  }
  lines.push(`- 处置：已摘 multica:review、打 multica:blocked，转人工处理（处理完摘 blocked 即可被准入恢复）。`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 待定问题收口守卫（2026-12-02 方案 v1.1，docs/plans/bot-auto-run/共享工作区bot自动跑-待定问题收口守卫落地方案.md）
// ---------------------------------------------------------------------------

export type OpenDecisionsVerdict =
  /** 无未决项（缺省/空数组/无 conclusion）→ 原路径零变化 */
  | { action: "none" }
  /** 形状非法 → fail-closed 落人工门（照常送批走 human 门，不触发待定态，更不自动批） */
  | { action: "invalid"; reason: string }
  /** 有效未决项 → 待定序列（不送批、跳过 publish-analysis） */
  | { action: "question"; questions: OpenDecision[]; hash: string };

/** open_decisions 内容哈希（幂等锚点）：sha256(归一化 JSON) 全哈希。 */
export function openDecisionsHash(questions: readonly OpenDecision[]): string {
  const normalized = questions.map((q) => ({
    question: q.question,
    options: q.options,
    ...(q.default !== undefined ? { default: q.default } : {}),
  }));
  return createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex");
}

/**
 * 守卫判定纯函数：输入 = metadata 的 analysis.conclusion 原文。
 * 解析/形状非法一律 fail-closed：conclusion 缺失或 JSON 非法 = 旧版分析，不当未决项处理（none）；
 * open_decisions 形状非法 = invalid（调用方压制自动批，落人工门）。
 */
export function planOpenDecisions(rawConclusion: string | undefined): OpenDecisionsVerdict {
  if (!rawConclusion?.trim()) return { action: "none" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawConclusion);
  } catch {
    return { action: "none" };
  }
  // 指针形态（2026-12-08 投影优化）：open_decisions 始终内联；指针本身形状非法时
  // fail-closed 压制自动批（与 open_decisions 非法同一处置）。
  if (isConclusionRef(parsed)) {
    const refViolations = conclusionRefViolations(parsed);
    if (refViolations.length > 0) return { action: "invalid", reason: refViolations.join("; ") };
  }
  const od = (parsed as Record<string, unknown> | null)?.["open_decisions"];
  if (od === undefined || (Array.isArray(od) && od.length === 0)) return { action: "none" };
  const violations = openDecisionsViolations(od);
  if (violations.length > 0) return { action: "invalid", reason: violations.join("; ") };
  const questions = od as OpenDecision[];
  return { action: "question", questions, hash: openDecisionsHash(questions) };
}

/** 答复批准快道（方案 v1.6，答复即批准）：human_approval.mode 值，与 human/auto 区分审计语义。 */
export const ANSWER_APPROVAL_MODE = "answer_approval";

/** 最新【bot 待定】评论块（rev 最大者；多轮待定只认最新一轮）。无块 → null。 */
export function latestOpenDecisionsMark(
  updates: readonly WorkItemUpdate[],
): WorkItemUpdate | null {
  let latest: WorkItemUpdate | null = null;
  for (const u of updates) {
    if (u.historyNew?.includes(OPEN_DECISIONS_MARK) && (latest === null || u.rev > latest.rev)) latest = u;
  }
  return latest;
}

/**
 * 答复批准快道判定（方案 v1.6，纯函数）：核验全部机器侧，无 agent 申报键。
 * 最后一块【bot 待定】评论（rev 最大者）之后、作者 == tfs.assignee（owner）的带 History
 * 增量修订 = 答复。mark 缺失 = 未经过待定流（skip）；mark 后无 owner 答复（skip，
 * Analyst 自行收敛未消费答复的 fail-safe——回落正常审批门）。
 */
export function planAnswerApproval(input: {
  owner: string | undefined;
  updates: readonly WorkItemUpdate[];
}): { action: "approve"; markRev: number; answers: Array<{ rev: number; author: string; at: string; lines: string[] }> }
    | { action: "skip"; reason: string } {
  const mark = latestOpenDecisionsMark(input.updates);
  if (mark === null) return { action: "skip", reason: "无【bot 待定】记录（未经过待定流）" };
  const markRev = mark.rev;
  if (!input.owner?.trim()) return { action: "skip", reason: "tfs.assignee 缺失，无法判定答复作者" };
  const owner = input.owner;
  const answers = input.updates
    .filter((u) => u.rev > markRev && u.historyNew !== undefined && assigneeMatches(owner, u.author))
    .map((u) => ({ rev: u.rev, author: u.author, at: u.at, lines: normalizeCommentLines(u.historyNew as string) }));
  if (answers.length === 0) return { action: "skip", reason: "【bot 待定】后无 owner 答复评论" };
  return { action: "approve", markRev, answers };
}

// ---------------------------------------------------------------------------
// 待定问题人侧展示（docs/plans/bot-auto-run/共享工作区bot自动跑-待定问题人侧展示落地方案.md 2026-12-03）：
// D12 reconcile 拨 question 态的同一轮，把最新【bot 待定】块原文镜像为影子 Issue 评论
// 【TFS 待定镜像】（rev 水印幂等），人在影子 Issue 内读题，全程不离开 Multica。
// ---------------------------------------------------------------------------

/** 【TFS 待定镜像】影子评论块标记：mirror-answer 前缀排除的判定锚（防 self-loop），不得改字面。 */
export const QUESTION_MIRROR_MARK = "【TFS 待定镜像】";

/**
 * 待定镜像计划（纯函数）：取 updates 中最新一块【bot 待定】评论（rev 最大者 = 当前轮问题块，
 * 与 planAnswerApproval 的 mark 判定同构——多轮待定只镜像最新一轮，旧轮已成历史），与水印比对。
 * 水印 >= 块 rev → none（幂等跳过）；无块（标在但评论缺失的异常态）→ none 不阻断拨态。
 */
export function planQuestionMirror(input: {
  updates: readonly WorkItemUpdate[];
  mirroredRev: number | null;
}): { action: "mirror"; rev: number; author: string; at: string; lines: string[] }
    | { action: "none"; reason: string } {
  const latest = latestOpenDecisionsMark(input.updates);
  if (latest === null) return { action: "none", reason: "updates 中无【bot 待定】评论块（标在但评论缺失的异常态），不镜像" };
  if (input.mirroredRev !== null && input.mirroredRev >= latest.rev) {
    return { action: "none", reason: `rev ${latest.rev} 已镜像过（水印 ${input.mirroredRev}），幂等跳过` };
  }
  return { action: "mirror", rev: latest.rev, author: latest.author, at: latest.at, lines: normalizeCommentLines(latest.historyNew as string) };
}

/** 【TFS 待定镜像】影子评论模板：原文照搬（审计一致，机器不猜语义）+ 指引行把人引到「另发新评论」。 */
export function buildQuestionMirrorComment(input: { tfsId: string; rev: number; author: string; at: string; lines: readonly string[] }): string {
  return [
    QUESTION_MIRROR_MARK,
    `- TFS ${input.tfsId} 评论 rev ${input.rev}；时间：${input.at}；作者：${input.author}`,
    "- 本块为机器镜像仅供参考，答复请另发新评论（本块不会被当作答复）",
    "",
    ...input.lines,
  ].join("\n");
}

/**
 * 【TFS 待定镜像】前缀判定（防 self-loop 核心防线）：人工作区发帖身份 = owner 本人，
 * 机写镜像块会被 planMirrorAnswer 当成 owner 答复（镜像回 TFS 并代摘双标，question 态被
 * 自己的镜像提前终结）——答复判定必须排除本块。误判方向 fail-closed：人复制整块当答复
 * 发也只是不生效，重发即可。
 */
export function isQuestionMirrorComment(content: string): boolean {
  return normalizeCommentLines(content)[0]?.startsWith(QUESTION_MIRROR_MARK) ?? false;
}

/** 【bot 待定】评论模板：问题清单 + 选项与默认建议 + 答复指引（双通道）。 */
export function buildOpenDecisionsComment(input: {
  tfsId: string;
  workspaceId: string;
  issueId: string;
  returnTo: string;
  questions: readonly OpenDecision[];
}): string {
  const lines = [
    OPEN_DECISIONS_MARK,
    `- 工作项：TFS ${input.tfsId} 分析结论含 ${input.questions.length} 项待定问题，需人类 owner 定夺后 bot 才能续跑。本项未送审批门。`,
    // `- 分析产物：workspace ${input.workspaceId} / issue ${input.issueId}（运维定位：multica issue get ${input.issueId} --workspace-id ${input.workspaceId}）`,
    `- 待定问题：`,
  ];
  input.questions.forEach((q, i) => {
    lines.push(`  ${i + 1}. ${q.question}`);
    lines.push(`     - 选项：${q.options.join(" / ")}`);
    if (q.default) lines.push(`     - 默认建议：${q.default}`);
  });
  lines.push(`- 答复方式（二选一）：① 在人工作区 Issue 评论答复；② 直接在本工作项回复，回复后请自行摘除 ${QUESTION_TAG} 与 ${BLOCKED_TAG} 两个标记。`);
  lines.push(`- 处置：已打 ${QUESTION_TAG} + ${BLOCKED_TAG}、Issue 置 blocked、并已回派给 ${input.returnTo}；答复落账并摘标后 bot 经既有 blocked 恢复链自动续跑、消费答复后再送批。`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 执行层
// ---------------------------------------------------------------------------

/** updates API 由 tfs/api/workitem.ts 提供（getWorkItemUpdates/parseUpdates）。 */

interface TfsSide { tags: string[]; assignedTo: string | null; state: string }

async function readTfsSide(client: TfsClient, id: number): Promise<TfsSide> {
  const wi = await withTransientRetry(
    async () => (await client.getWitApi()).getWorkItem(id, ["System.Tags", "System.AssignedTo", "System.State"], null, null, client.config.project),
    { onBeforeRetry: () => client.rebuildTransport(), what: `读取工作项 ${id}` },
  );
  if (!wi?.id) throw new TfsFailError(`工作项 ${id} 不存在`);
  return {
    tags: splitTags(wi.fields?.["System.Tags"] as string | null),
    assignedTo: (wi.fields?.["System.AssignedTo"] as string | null) ?? null,
    state: (wi.fields?.["System.State"] as string | null) ?? "",
  };
}

function bridgeConfig(cfg: SyncConfig): { serviceAccount: string; approveKeyword: string; rejectKeywords: readonly string[]; timeoutHours: number } {
  return {
    serviceAccount: cfg.sync.service_account as string,
    approveKeyword: cfg.sync.approval_keyword ?? DEFAULT_APPROVE_KEYWORD,
    rejectKeywords: DEFAULT_REJECT_KEYWORDS,
    timeoutHours: cfg.sync.approval_timeout_hours ?? DEFAULT_TIMEOUT_HOURS,
  };
}

/**
 * 指针解析用的根仓检出路径（方案 D-E）：runtime.root_repo > sync.root_repo >
 * RONDO_ROOT_REPO 环境变量。TFS HTTP 来源不需要（走 REST）；非 TFS（gitee SSH）
 * 缺这个就只能显性 skip，不阻断送批。
 */
function approvalRootRepo(cfg: SyncConfig): string | undefined {
  const runtime = (cfg as SyncConfig & { runtime?: { root_repo?: unknown } }).runtime;
  for (const candidate of [runtime?.root_repo, (cfg.sync as { root_repo?: unknown }).root_repo, process.env.RONDO_ROOT_REPO]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

/**
 * 执行层 hold 回读（TOCTOU 防线）：判定与写入之间人可能刚打上 hold——写入前必须再读一次 tags，
 * hold 在位即 TfsFailError 停手（本轮 failed，下轮 scan 的守卫会自然 skip；零半写）。
 */
async function assertHoldAbsent(tfsId: number, phase: string): Promise<void> {
  const cur = await readTfsSide(new TfsClient(), tfsId);
  if (cur.tags.some((t) => t.toLowerCase() === HOLD_TAG)) {
    throw new TfsFailError(`multica:hold 在位（${phase} 执行前回读发现），停手不写——人的刹车最高权威`);
  }
}

async function writeTfsComment(tfsId: number, content: string, filePrefix: string): Promise<void> {
  const tmp = path.join(os.tmpdir(), `${filePrefix}-${process.pid}-${tfsId}.md`);
  fs.writeFileSync(tmp, content, "utf8");
  try {
    await cmdWorkItemComment({ id: tfsId, textFile: tmp });
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
  }
}

/** review-request：送出待批（D10）或自动批（D9：policy 命中且 enabled → 否决窗形态）。 */
async function cmdReviewRequest(opts: { id: number; config: string; dryRun: boolean }): Promise<Record<string, unknown>> {
  const cfg = loadConfig(opts.config);
  if (!cfg.sync.service_account) return { id: opts.id, action: "review-request", skipped: "个人工作区（无 sync.service_account），审批桥不适用", changed: false };
  const bc = bridgeConfig(cfg);
  const client = new MulticaClient(cfg);
  const issue = client.findByTfsId(String(opts.id));
  if (!issue) throw new TfsFailError(`tfs.id=${opts.id} 在本工作区未同步出 Issue，非桥语境，停手`);
  const issueId = String(issue.id);
  const issueStatus = String(issue.status ?? "");
  if (issueStatus !== "analysis_review") {
    return { id: opts.id, issue_id: issueId, action: "review-request", skipped: `Issue status=${issueStatus || "空"} 非 analysis_review（非待批语境）`, changed: false };
  }
  // 状态守卫（2026-12-08 实证修复）：Issue 停在 analysis_review 不代表 TFS 项仍是活动态——
  // 人可能直接在 TFS 关闭并清标。白名单外不送批、不发布结论、不打标（零写入）。
  const stateProbe = await readTfsSide(new TfsClient(), opts.id);
  if (!isActiveTfsState(stateProbe.state)) {
    return {
      id: opts.id, issue_id: issueId, action: "review-request",
      skipped: `TFS state=${stateProbe.state || "空"} 非活动态（已关闭/已解决/已移除等终态），不送待批`,
      changed: false,
    };
  }
  const meta = (issue.metadata ?? {}) as Record<string, string>;
  // 待定问题收口守卫（方案 §4）：在 publish-analysis 与 policy 判定之前拦截。
  // question → 待定序列（不送批、跳过结论发布）；invalid → fail-closed 压制自动批落人工门。
  const odVerdict = planOpenDecisions(meta["analysis.conclusion"]);
  if (odVerdict.action === "question") {
    const tfsGuard = new TfsClient();
    const guardBefore = await readTfsSide(tfsGuard, opts.id);
    const guardTags = new Set(guardBefore.tags.map((t) => t.toLowerCase()));
    if (guardTags.has(HOLD_TAG)) {
      // hold 是人的刹车最高权威：守卫同样停手不送批（沿 planReviewRequest 守卫语义），且不发布未收口结论
      return { id: opts.id, issue_id: issueId, action: "review-request", skipped: "multica:hold 在位（人的刹车），待定守卫停手不送批", changed: false, outcome: "open_decisions", questions: odVerdict.questions.length };
    }
    // 回派目标 = 人类 owner（v1.4 修复：不回派则 TFS 停在 AI003，人工作区 @me 查询拿不到本项，
    // D12/D13 镜像链断。缺失即 fail-closed，任何写入之前抛错，零副作用）
    const returnTo = meta["tfs.assignee"];
    if (!returnTo) throw new TfsFailError(`tfs.assignee 缺失，无法回派人类 owner，需人工核对 TFS ${opts.id}`);
    // 待评论查重闸：updates History 增量是否已含本项【bot 待定】块（与【bot 待批】同法）
    const guardUpdates = await getWorkItemUpdates(tfsGuard, opts.id);
    const needComment = !guardUpdates.some((u) => u.historyNew?.includes(OPEN_DECISIONS_MARK));
    const needTags = !guardTags.has(QUESTION_TAG) || !guardTags.has(BLOCKED_TAG) || guardTags.has(REVIEW_TAG);
    const needHash = meta[OPEN_DECISIONS_PENDING_KEY] !== odVerdict.hash;
    const needReassign = !assigneeMatches(guardBefore.assignedTo, returnTo);
    // status 必随守卫从 analysis_review 拨到 blocked，changed 恒 true（幂等靠各步查重，不靠整体短路）
    const result: Record<string, unknown> = {
      id: opts.id, issue_id: issueId, action: "review-request", outcome: "open_decisions",
      questions: odVerdict.questions.length, comment_added: needComment, changed: true,
      reassigned: needReassign, return_to: returnTo,
    };
    if (opts.dryRun) return { dry_run: true, ...result };
    await executeOpenDecisions(client, opts.id, issueId, odVerdict, { needComment, needTags, needHash, needReassign }, returnTo, buildOpenDecisionsComment({
      tfsId: String(opts.id),
      workspaceId: cfg.multica.workspace_id ?? "",
      issueId,
      returnTo,
      questions: odVerdict.questions,
    }));
    return result;
  }
  const odForceHumanReason = odVerdict.action === "invalid" ? odVerdict.reason : null;
  // D15：结论发布先于送批判定——首次送批后 plan 会变 skip，挂 send 分支将永不重试；
  // 结论发布本身不是"送批"动作。软门控：失败只折叠进输出，不阻断送批。
  const publish = await publishAnalysisConclusion({
    built: buildAnalysisPublishFacts(issue.metadata ?? {}, issueId, bc.serviceAccount),
    tfsId: opts.id,
    issueId,
    serviceAccount: bc.serviceAccount,
    dryRun: opts.dryRun,
    rootRepo: approvalRootRepo(cfg),
  });
  // D9：自动批 pending 已送出 → 幂等 NOOP（否决窗归 approval-scan 管）
  const existingPending = parsePending(meta[PENDING_KEY]);
  if (existingPending) {
    return { id: opts.id, issue_id: issueId, action: "review-request", mode: "auto", skipped: `自动批已送出（否决窗待到期 ${existingPending.pending_until}），不重复送`, changed: false, publish };
  }
  const tfs = new TfsClient();
  const before = await readTfsSide(tfs, opts.id);
  // 待批评论查重闸：getWorkItem 的 System.History 只含最近一次修订（2026-11-27 实证），
  // 必须走 updates API 增量扫描判定历史评论存在性
  const updates = await getWorkItemUpdates(tfs, opts.id);
  // 答复批准快道（方案 v1.6，答复即批准）：open_decisions 已清空（Analyst 消费答复收敛）
  // + pending 键已删（消费契约完成的声明）+ review/hold 标不在位 +【bot 待定】后存在
  // owner 答复评论 → 不进审批门，直接落 human_approval 续跑。核验全部机器侧（无 agent
  // 申报键）——fail-safe：pending 残留 / review 或 hold 在位 / 无答复，一律落回正常审批门。
  let ftSkipReason: string | null = null;
  if (odVerdict.action === "none"
    && meta[OPEN_DECISIONS_PENDING_KEY] === undefined
    && !before.tags.some((t) => t.toLowerCase() === REVIEW_TAG)
    && !before.tags.some((t) => t.toLowerCase() === HOLD_TAG)) {
    const ft = planAnswerApproval({ owner: meta["tfs.assignee"], updates });
    if (ft.action === "approve") {
      const result: Record<string, unknown> = {
        id: opts.id, issue_id: issueId, action: "review-request", mode: ANSWER_APPROVAL_MODE,
        answers: ft.answers.length, changed: true, publish,
      };
      if (opts.dryRun) return { dry_run: true, ...result };
      const r = await executeAnswerApprove(client, opts.id, issueId, meta, ft.answers, bc.serviceAccount, {
        ownerId: String(issue.assignee_id ?? ""),
        ownerType: String(issue.assignee_type ?? "").toLowerCase(),
      });
      return { ...result, ...r };
    }
    ftSkipReason = ft.reason;
  }
  const ftOut: Record<string, unknown> = ftSkipReason ? { answer_approval: "fallback", answer_approval_reason: ftSkipReason } : {};
  // D9 分流阀门：policy 判定（文件缺失/非法 = off = 纯人工门原行为；fail-closed）
  const policy = loadPolicy(opts.config, cfg.sync.auto_approval_policy);
  const policyState = loadPolicyState(cfg.multica.workspace_id ?? "default");
  const decision = evaluatePolicy({
    policy,
    state: policyState,
    changeKind: meta["analysis.change_kind"],
    verifyRecommendation: meta["analysis.verify_agent.recommendation"],
    scope: parseApprovalScope(meta["analysis.approval_scope"]),
  });
  // open_decisions 形状非法 → fail-closed 落人工门：压制自动批（不触发待定态，更不自动批）
  const autoActive = !odForceHumanReason && policy?.enabled === true && decision.decision === "auto_approve";
  const commentMark = autoActive ? AUTO_APPROVE_MARK : "【bot 待批】";
  const plan = planReviewRequest({
    tags: before.tags,
    assignedTo: before.assignedTo,
    returnTo: meta["tfs.assignee"],
    historyHasRequest: updates.some((u) => u.historyNew?.includes(commentMark)),
  });
  const policyOut: Record<string, unknown> = decision.decision === "off"
    ? { policy: "off", policy_reason: decision.reason }
    : { policy: decision.decision, policy_version: decision.policy_version, ...(decision.decision === "auto_approve" ? { tier: decision.tier } : {}), policy_reasons: decision.reasons };
  const odOut: Record<string, unknown> = odForceHumanReason
    ? { open_decisions: "invalid", open_decisions_reason: odForceHumanReason }
    : {};
  if (plan.action !== "send") {
    if (plan.action === "fail") throw new TfsFailError(plan.reason);
    return { id: opts.id, issue_id: issueId, action: "review-request", skipped: plan.reason, changed: false, publish, ...policyOut, ...odOut, ...ftOut };
  }
  const now = new Date().toISOString();
  const pendingUntil = autoActive && policy
    ? computePendingUntil(now, policy.veto_window.minutes, policy.veto_window.work_hours)
    : undefined;
  const result: Record<string, unknown> = {
    id: opts.id, issue_id: issueId, action: "review-request", mode: autoActive ? "auto" : "human", return_to: meta["tfs.assignee"],
    review_added: plan.addReview, comment_added: plan.needComment, reassigned: plan.reassign, changed: plan.changed,
    publish, ...policyOut, ...odOut, ...ftOut,
    ...(pendingUntil ? { pending_until: pendingUntil } : {}),
  };
  if (opts.dryRun) return { dry_run: true, ...result };
  // 顺序固定：打标 → 评论 → 回派（中断重跑各步幂等；评论闸为 History 查重，不重复留痕）
  if (plan.addReview) await cmdWorkItemTags({ id: opts.id, add: [REVIEW_TAG], remove: [] });
  if (plan.needComment) {
    await writeTfsComment(opts.id, autoActive && decision.decision === "auto_approve"
      ? buildAutoApproveComment({
          tfsId: String(opts.id),
          workspaceId: cfg.multica.workspace_id ?? "",
          issueId,
          tier: decision.tier,
          reasons: decision.reasons,
          policyVersion: decision.policy_version,
          pendingUntil: pendingUntil as string,
          approveKeyword: bc.approveKeyword,
          rejectKeywords: bc.rejectKeywords,
        })
      : buildReviewRequestComment({
          tfsId: String(opts.id),
          workspaceId: cfg.multica.workspace_id ?? "",
          issueId,
          timeoutHours: bc.timeoutHours,
          approveKeyword: bc.approveKeyword,
          rejectKeywords: bc.rejectKeywords,
          policyNote: policy ? buildPolicyNote(decision, policy.enabled) ?? undefined : undefined,
        }), "rondo-review-request");
  }
  if (plan.reassign) await cmdWorkItemSetAssignee({ id: opts.id, to: meta["tfs.assignee"] as string });
  // D9 两段式落账①：窗未关只写 pending（human_approval 窗关才写，语义纯净）
  if (autoActive && decision.decision === "auto_approve") {
    const pending: AutoApprovalPending = {
      tier: decision.tier,
      policy_version: decision.policy_version,
      pending_until: pendingUntil as string,
      force_verify_agent: decision.force_verify_agent,
      scope_hash: createHash("sha256").update(meta["analysis.approval_scope"] ?? "").digest("hex"),
      marked_at: now,
    };
    client.setMetadata(issueId, { [PENDING_KEY]: JSON.stringify(pending) });
  }
  const after = await readTfsSide(tfs, opts.id);
  const ok = after.tags.some((t) => t.toLowerCase() === REVIEW_TAG)
    && assigneeMatches(after.assignedTo, meta["tfs.assignee"] as string);
  if (!ok) throw new TfsFailError(`送出待批回读确认失败（review 标未打上或 AssignedTo 未回派），需人工核对 TFS ${opts.id}`);
  return result;
}

/** 放行序列（approve）：镜像 → human_approval → 摘标 → 回派 SA → 置 todo 续跑 → 回读。 */
async function executeApprove(
  cfg: SyncConfig,
  client: MulticaClient,
  tfsId: number,
  issueId: string,
  meta: Record<string, string>,
  decision: { author: string; at: string; lines: string[] },
  serviceAccount: string,
  owner: { ownerId: string; ownerType: string },
): Promise<Record<string, unknown>> {
  await assertHoldAbsent(tfsId, "批准放行");
  // 1. 镜像批准评论（幂等查重复用既有镜像）
  let mirrorId = findExistingMirror(client.listIssueComments(issueId), decision);
  let mirrorPosted = false;
  if (!mirrorId) {
    mirrorId = client.addIssueComment(issueId, buildApproveMirrorComment({ tfsId: String(tfsId), ...decision }));
    mirrorPosted = true;
  }
  // 2. human_approval 投影（verify 决策映射 recommendation，缺失不猜 → 单项失败转人工）
  const verifyRequired = mapVerifyAgentRequired(meta["analysis.verify_agent.recommendation"]);
  if (verifyRequired === null) {
    throw new TfsFailError(`analysis.verify_agent.recommendation 缺失/非法（值=${meta["analysis.verify_agent.recommendation"] ?? "空"}），verify 决策不猜，转人工`);
  }
  const sourceRaw = meta["analysis.source"];
  if (!sourceRaw) throw new TfsFailError("analysis.source 缺失——批准来源快照不可缺（merge-approved 硬校验），转人工");
  let source: unknown;
  try { source = JSON.parse(sourceRaw); } catch { throw new TfsFailError("analysis.source 不是合法 JSON，转人工"); }
  const approval = {
    decision: "approved",
    mode: "human",
    by: decision.author,
    at: decision.at,
    comment_ref: mirrorId,
    verify_agent_required: verifyRequired,
    source,
  };
  client.setMetadata(issueId, { "analysis.human_approval": JSON.stringify(approval) });
  // 3-5. 摘标 → 回派 SA → 置 todo + 唤醒（Squad 持有项以 mention 评论唤醒队长；merge-approved 续跑触发）
  await cmdWorkItemTags({ id: tfsId, add: [], remove: [REVIEW_TAG] });
  await cmdWorkItemSetAssignee({ id: tfsId, to: serviceAccount });
  // DL-1：同一批准事件（镜像评论 id 为锚）只唤醒一次；重复执行不再追加【bot 激活】。
  // P0-2：本次新建镜像评论已由平台 comment-trigger 拉起队长 Run → Squad 持有场景不再发唤醒评论。
  const wake = client.activateWithOwner(
    issueId,
    owner,
    "审批桥已记录 Human 批准（analysis.human_approval），Issue 已回到 todo，请按批准结论续跑。",
    approvalWakeKey(tfsId, mirrorId),
    { commentTriggered: mirrorPosted },
  );
  // 6. 回读确认
  const tfs = new TfsClient();
  const after = await readTfsSide(tfs, tfsId);
  const ok = !after.tags.some((t) => t.toLowerCase() === REVIEW_TAG)
    && assigneeMatches(after.assignedTo, serviceAccount)
    && client.getIssueMetadata(issueId)["analysis.human_approval"] !== undefined;
  if (!ok) throw new TfsFailError(`批准放行回读确认失败（review 未摘/未回派 SA/human_approval 未落），需人工核对 TFS ${tfsId}`);
  return {
    approved: true, mirror_comment_id: mirrorId, verify_agent_required: verifyRequired,
    wake_deduped: wake.wake_deduped, ...(wake.wake_comment_id ? { wake_comment_id: wake.wake_comment_id } : {}),
  };
}

/** 升级序列（reject/timeout）：摘 review + 打 blocked + 评论 + issue 置 blocked（--no-start）。 */
async function executeEscalate(
  client: MulticaClient,
  tfsId: number,
  issueId: string,
  comment: string,
): Promise<Record<string, unknown>> {
  await assertHoldAbsent(tfsId, "升级");
  await cmdWorkItemTags({ id: tfsId, add: [BLOCKED_TAG], remove: [REVIEW_TAG] });
  await writeTfsComment(tfsId, comment, "rondo-bridge-escalate");
  client.setIssueStatusNoStart(issueId, "blocked");
  const tfs = new TfsClient();
  const after = await readTfsSide(tfs, tfsId);
  const ok = after.tags.some((t) => t.toLowerCase() === BLOCKED_TAG) && !after.tags.some((t) => t.toLowerCase() === REVIEW_TAG);
  if (!ok) throw new TfsFailError(`桥升级回读确认失败（blocked 未打上或 review 未摘），需人工核对 TFS ${tfsId}`);
  return { escalated: true };
}

/**
 * 待定序列（守卫触发，与 executeEscalate 同构、各步幂等）：
 * 打 question+blocked 双标（顺带摘 review 保险，正常路径 review 不在位）→ 【bot 待定】评论
 * （History 查重，needComment=false 不重发）→ 回派人类 owner（needReassign=false 跳过；不回派
 * 则 TFS 停 AI003，人工作区 @me 查询拿不到本项，D12/D13 镜像链断——v1.4 修复）→ Issue blocked
 * （--no-start）→ open_decisions_pending 锚点 → 回读确认双标在位 + AssignedTo 已回派。
 * 不碰 auto_approval_pending / human_approval（待定态未进审批门）。
 */
async function executeOpenDecisions(
  client: MulticaClient,
  tfsId: number,
  issueId: string,
  verdict: { questions: OpenDecision[]; hash: string },
  needs: { needComment: boolean; needTags: boolean; needHash: boolean; needReassign: boolean },
  returnTo: string,
  comment: string,
): Promise<Record<string, unknown>> {
  await assertHoldAbsent(tfsId, "待定序列");
  if (needs.needTags) await cmdWorkItemTags({ id: tfsId, add: [QUESTION_TAG, BLOCKED_TAG], remove: [REVIEW_TAG] });
  if (needs.needComment) await writeTfsComment(tfsId, comment, "rondo-open-decisions");
  if (needs.needReassign) await cmdWorkItemSetAssignee({ id: tfsId, to: returnTo });
  client.setIssueStatusNoStart(issueId, "blocked");
  if (needs.needHash) client.setMetadata(issueId, { [OPEN_DECISIONS_PENDING_KEY]: verdict.hash });
  const tfs = new TfsClient();
  const after = await readTfsSide(tfs, tfsId);
  const ok = after.tags.some((t) => t.toLowerCase() === QUESTION_TAG)
    && after.tags.some((t) => t.toLowerCase() === BLOCKED_TAG)
    && !after.tags.some((t) => t.toLowerCase() === REVIEW_TAG)
    && assigneeMatches(after.assignedTo, returnTo);
  if (!ok) throw new TfsFailError(`待定序列回读确认失败（question/blocked 未打上、review 残留或 AssignedTo 未回派），需人工核对 TFS ${tfsId}`);
  return { open_decisions: true, questions: verdict.questions.length };
}

/**
 * 答复批准放行序列（v1.6 快道，答复即批准）：镜像全部答复评论进 bot Issue（【TFS 答复镜像】，
 * comment_ref 锚点——merge-approved 硬校验评论真实存在）→ human_approval{mode:answer_approval}
 * → 代摘 question/blocked 双标（TFS 直答未摘标场景保险；review 标本来就不在位）→ 回派 SA
 * → 置 todo 唤醒续跑 → 回读确认。与 executeApprove 同序列，仅批准事实来源不同（人写答复
 * 而非「批准」，镜像评论即证据）。不碰 auto_approval_pending（快道项从未进 D9 通道）。
 */
async function executeAnswerApprove(
  client: MulticaClient,
  tfsId: number,
  issueId: string,
  meta: Record<string, string>,
  answers: Array<{ author: string; at: string; lines: string[] }>,
  serviceAccount: string,
  owner: { ownerId: string; ownerType: string },
): Promise<Record<string, unknown>> {
  await assertHoldAbsent(tfsId, "答复批准");
  // 1. 镜像答复评论（幂等查重逐条：author+at 唯一锚）
  const existing = client.listIssueComments(issueId);
  const mirrorIds: string[] = [];
  let mirrorPosted = false;
  for (const a of answers) {
    let id = findExistingAnswerMirror(existing, a);
    if (!id) {
      id = client.addIssueComment(issueId, buildAnswerMirrorComment({ tfsId: String(tfsId), author: a.author, at: a.at, lines: a.lines }));
      mirrorPosted = true;
    }
    mirrorIds.push(id);
  }
  // 2. human_approval 投影（verify 决策映射 recommendation，缺失不猜 → 转人工，同批准路径）
  const verifyRequired = mapVerifyAgentRequired(meta["analysis.verify_agent.recommendation"]);
  if (verifyRequired === null) {
    throw new TfsFailError(`analysis.verify_agent.recommendation 缺失/非法（值=${meta["analysis.verify_agent.recommendation"] ?? "空"}），verify 决策不猜，转人工`);
  }
  const sourceRaw = meta["analysis.source"];
  if (!sourceRaw) throw new TfsFailError("analysis.source 缺失——批准来源快照不可缺（merge-approved 硬校验），转人工");
  let source: unknown;
  try { source = JSON.parse(sourceRaw); } catch { throw new TfsFailError("analysis.source 不是合法 JSON，转人工"); }
  const latest = answers[answers.length - 1];
  const approval = {
    decision: "approved",
    mode: ANSWER_APPROVAL_MODE,
    by: latest.author,
    at: latest.at,
    comment_ref: mirrorIds[mirrorIds.length - 1],
    verify_agent_required: verifyRequired,
    source,
  };
  client.setMetadata(issueId, { "analysis.human_approval": JSON.stringify(approval) });
  // 3-5. 代摘 question/blocked 双标 → 回派 SA → 置 todo + 唤醒（merge-approved 续跑触发）
  await cmdWorkItemTags({ id: tfsId, add: [], remove: [QUESTION_TAG, BLOCKED_TAG] });
  await cmdWorkItemSetAssignee({ id: tfsId, to: serviceAccount });
  const wakeRef = mirrorIds[mirrorIds.length - 1];
  // P0-2：新建答复镜像评论已由平台 comment-trigger 拉起队长 Run → Squad 持有场景不再发唤醒评论。
  const wake = client.activateWithOwner(
    issueId,
    owner,
    "审批桥已记录答复批准，Issue 已回到 todo，请按批准结论续跑。",
    wakeRef ? approvalWakeKey(tfsId, wakeRef) : undefined,
    { commentTriggered: mirrorPosted },
  );
  // 6. 回读确认
  const tfs = new TfsClient();
  const after = await readTfsSide(tfs, tfsId);
  const ok = assigneeMatches(after.assignedTo, serviceAccount)
    && !after.tags.some((t) => t.toLowerCase() === QUESTION_TAG)
    && !after.tags.some((t) => t.toLowerCase() === BLOCKED_TAG)
    && !after.tags.some((t) => t.toLowerCase() === REVIEW_TAG)
    && client.getIssueMetadata(issueId)["analysis.human_approval"] !== undefined;
  if (!ok) throw new TfsFailError(`答复批准放行回读确认失败（未回派 SA/标记残留/human_approval 未落），需人工核对 TFS ${tfsId}`);
  return {
    approved: true, mirror_comment_ids: mirrorIds, verify_agent_required: verifyRequired,
    wake_deduped: wake.wake_deduped, ...(wake.wake_comment_id ? { wake_comment_id: wake.wake_comment_id } : {}),
  };
}

/**
 * D9 自动批放行（否决窗到期无否决）：生效镜像评论（comment_ref 锚点）→ human_approval{mode:auto}
 * → 清 pending → 摘 review → 回派 SA → 置 todo 续跑 → 回读。与人工放行同序列，仅批准事实来源不同。
 */
async function executeAutoRelease(
  cfg: SyncConfig,
  client: MulticaClient,
  tfsId: number,
  issueId: string,
  meta: Record<string, string>,
  pending: AutoApprovalPending,
  serviceAccount: string,
  owner: { ownerId: string; ownerType: string },
): Promise<Record<string, unknown>> {
  await assertHoldAbsent(tfsId, "自动批放行");
  const now = new Date().toISOString();
  // 1. 生效镜像评论（幂等查重复用既有镜像）
  let mirrorId = findExistingAutoRelease(client.listIssueComments(issueId), pending);
  let mirrorPosted = false;
  if (!mirrorId) {
    mirrorId = client.addIssueComment(issueId, buildAutoReleaseComment({
      tfsId: String(tfsId), tier: pending.tier, policyVersion: pending.policy_version,
      pendingUntil: pending.pending_until, scopeHash: pending.scope_hash,
    }));
    mirrorPosted = true;
  }
  // 2. human_approval 两段式落账②（窗已关；ui_minor 档强制 verify）
  const verifyRequired = pending.force_verify_agent
    ? true
    : mapVerifyAgentRequired(meta["analysis.verify_agent.recommendation"]);
  if (verifyRequired === null) {
    throw new TfsFailError(`analysis.verify_agent.recommendation 缺失/非法（值=${meta["analysis.verify_agent.recommendation"] ?? "空"}），verify 决策不猜，转人工`);
  }
  const sourceRaw = meta["analysis.source"];
  if (!sourceRaw) throw new TfsFailError("analysis.source 缺失——批准来源快照不可缺（merge-approved 硬校验），转人工");
  let source: unknown;
  try { source = JSON.parse(sourceRaw); } catch { throw new TfsFailError("analysis.source 不是合法 JSON，转人工"); }
  const approval = {
    decision: "approved",
    mode: "auto",
    by: "policy:auto-approval",
    at: now,
    comment_ref: mirrorId,
    verify_agent_required: verifyRequired,
    source,
    policy: { version: pending.policy_version, tier: pending.tier, scope_hash: pending.scope_hash },
  };
  client.setMetadata(issueId, { "analysis.human_approval": JSON.stringify(approval) });
  client.deleteMetadata(issueId, PENDING_KEY);
  // 3-5. 摘标 → 回派 SA → 置 todo + 唤醒（与人工放行同一原语）
  await cmdWorkItemTags({ id: tfsId, add: [], remove: [REVIEW_TAG] });
  await cmdWorkItemSetAssignee({ id: tfsId, to: serviceAccount });
  const wake = client.activateWithOwner(
    issueId,
    owner,
    `审批桥自动批生效（policy v${pending.policy_version} / tier ${pending.tier}，否决窗 ${pending.pending_until} 到期无否决；analysis.human_approval mode=auto），Issue 已回到 todo，请按批准结论续跑。`,
    approvalWakeKey(tfsId, mirrorId),
    { commentTriggered: mirrorPosted },
  );
  // 6. 回读确认
  const tfs = new TfsClient();
  const after = await readTfsSide(tfs, tfsId);
  const metaAfter = client.getIssueMetadata(issueId);
  const ok = !after.tags.some((t) => t.toLowerCase() === REVIEW_TAG)
    && assigneeMatches(after.assignedTo, serviceAccount)
    && metaAfter["analysis.human_approval"] !== undefined
    && parsePending(metaAfter[PENDING_KEY]) === null;
  if (!ok) throw new TfsFailError(`自动批放行回读确认失败（review 未摘/未回派 SA/human_approval 未落/pending 未清），需人工核对 TFS ${tfsId}`);
  return {
    approved: true, auto: true, tier: pending.tier, policy_version: pending.policy_version,
    mirror_comment_id: mirrorId, verify_agent_required: verifyRequired,
    wake_deduped: wake.wake_deduped, ...(wake.wake_comment_id ? { wake_comment_id: wake.wake_comment_id } : {}),
  };
}

/** approval-scan 单项处理。 */
async function scanOne(
  cfg: SyncConfig,
  client: MulticaClient,
  tfsId: number,
  dryRun: boolean,
  killSwitchThreshold: number,
): Promise<Record<string, unknown>> {
  const bc = bridgeConfig(cfg);
  const issue = client.findByTfsId(String(tfsId));
  if (!issue) return { tfs_id: String(tfsId), outcome: "skip", reason: "本工作区无影子 Issue（非本区审批语境），不碰" };
  const issueId = String(issue.id);
  const issueStatus = String(issue.status ?? "");
  if (issueStatus !== "analysis_review") {
    return { tfs_id: String(tfsId), issue_id: issueId, outcome: "skip", reason: `Issue status=${issueStatus || "空"} 非 analysis_review（非本区待批语境），不碰` };
  }
  const tfs = new TfsClient();
  const cur = await readTfsSide(tfs, tfsId);
  const meta = issue.metadata ?? {};
  const gate = planApprovalScanGate({ tags: cur.tags, assignedTo: cur.assignedTo, returnTo: meta["tfs.assignee"] });
  if (gate.action === "skip") return { tfs_id: String(tfsId), issue_id: issueId, outcome: "skip", reason: gate.reason };
  if (gate.action === "fail") throw new TfsFailError(gate.reason);
  const updates = await getWorkItemUpdates(tfs, tfsId);
  const markedAt = findTagMarkTime(updates, REVIEW_TAG);
  if (!markedAt) throw new TfsFailError(`工作项 ${tfsId} 的 review 打标时刻不可考（updates 无标引入记录），停手交人工`);
  const now = new Date().toISOString();
  const pending = parsePending(meta[PENDING_KEY]);
  // 时钟冻结：hold 在位时长不计入 24h 超时；D9 否决窗从其起点 pending.marked_at 起算 hold 暂停。
  const heldMs = holdSuspendedMs(updates, markedAt, now);
  const heldMsWindow = pending ? holdSuspendedMs(updates, pending.marked_at, now) : heldMs;
  const decision = planApprovalDecision({
    assignedTo: cur.assignedTo as string,
    markedAt,
    now,
    timeoutHours: bc.timeoutHours,
    heldMs,
    approveKeyword: bc.approveKeyword,
    rejectKeywords: bc.rejectKeywords,
    comments: commentsAfterMark(updates, markedAt),
  });
  const base: Record<string, unknown> = {
    tfs_id: String(tfsId), issue_id: issueId, marked_at: markedAt,
    ...(pending ? { mode: "auto", tier: pending.tier, pending_until: pending.pending_until } : {}),
    ...(heldMs > 0 ? { hold_paused_ms: heldMs } : {}),
    ...(pending && heldMsWindow > 0 ? { window_hold_paused_ms: heldMsWindow } : {}),
  };
  // D9：自动批项不走超时升级（否决窗是唯一时限；超时语义被 pending_until 取代）
  const effective = pending && decision.action === "timeout"
    ? { action: "wait" as const, reason: "自动批项无超时升级，等否决窗到期" }
    : decision;
  if (effective.action === "wait") {
    // 否决窗到期且无否决 → 自动批放行（hold 暂停的时长顺延窗到期）
    if (pending && Date.parse(now) - heldMsWindow >= Date.parse(pending.pending_until)) {
      if (dryRun) return { dry_run: true, ...base, outcome: "auto_release" };
      const r = await executeAutoRelease(cfg, client, tfsId, issueId, meta, pending, bc.serviceAccount, {
        ownerId: String(issue.assignee_id ?? ""),
        ownerType: String(issue.assignee_type ?? "").toLowerCase(),
      });
      return { ...base, outcome: "approved", ...r };
    }
    return { ...base, outcome: "wait", reason: pending ? `否决窗待到期（${pending.pending_until}）` : effective.reason };
  }
  if (dryRun) return { dry_run: true, ...base, outcome: effective.action };
  if (effective.action === "approve") {
    // 人工整行「批准」：自动批项 = 窗内提前放行；人工门项 = 原放行
    const r = await executeApprove(cfg, client, tfsId, issueId, meta, effective.comment, bc.serviceAccount, {
      ownerId: String(issue.assignee_id ?? ""),
      ownerType: String(issue.assignee_type ?? "").toLowerCase(),
    });
    if (pending) client.deleteMetadata(issueId, PENDING_KEY);
    return { ...base, outcome: "approved", ...(pending ? { early: true } : {}), ...r };
  }
  const comment = buildBridgeEscalationComment(effective.action === "reject"
    ? { kind: "reject", tfsId: String(tfsId), markedAt, timeoutHours: bc.timeoutHours, rejectBy: effective.comment.author, rejectAt: effective.comment.at, rejectLines: effective.comment.lines }
    : { kind: "timeout", tfsId: String(tfsId), markedAt, timeoutHours: bc.timeoutHours });
  const r = await executeEscalate(client, tfsId, issueId, comment);
  // D9 熔断：自动批项被否决/升级 → 连续计数 +1，达阈值跳闸（人工显式重开，不自动复活）
  let killSwitch: Record<string, unknown> | undefined;
  if (pending) {
    client.deleteMetadata(issueId, PENDING_KEY);
    const state = recordVeto(cfg.multica.workspace_id ?? "default", killSwitchThreshold, now);
    if (state) {
      killSwitch = { consecutive_vetoes: state.consecutive_vetoes, tripped: state.tripped };
      if (state.tripped) {
        await writeTfsComment(tfsId, `【bot 熔断】自动批连续否决达 ${killSwitchThreshold} 次，自动批已停用（policy 仍启用但一律判 human_required）。恢复：人工核对后删除/重置状态文件 ${cfg.multica.workspace_id ?? ""} 对应 auto-approval state。`, "rondo-kill-switch");
      }
    }
  }
  return { ...base, outcome: effective.action === "reject" ? "rejected" : "timeout", ...r, ...(killSwitch ? { kill_switch: killSwitch } : {}) };
}

/** approval-scan：WIQL 扫 review 标项（状态白名单与准入同口径）。 */
async function cmdApprovalScan(opts: { config: string; dryRun: boolean }): Promise<Record<string, unknown>> {
  const cfg = loadConfig(opts.config);
  if (!cfg.sync.service_account) return { action: "approval-scan", skipped: "个人工作区（无 sync.service_account），审批桥不适用" };
  const client = new MulticaClient(cfg);
  const tfs = new TfsClient();
  // D9：熔断阈值取 policy（缺失/非法 = 默认 2，fail-closed 方向不放大）
  const policy: PolicyFile | null = loadPolicy(opts.config, cfg.sync.auto_approval_policy);
  const killSwitchThreshold = policy?.kill_switch.consecutive_vetoes ?? 2;
  const wiql = `SELECT [System.Id] FROM workitems WHERE [System.Tags] CONTAINS '${REVIEW_TAG}' AND [System.State] IN ${ACTIVE_TFS_STATES_WIQL} ORDER BY [System.ChangedDate]`;
  const qr = await withTransientRetry(
    async () => (await tfs.getWitApi()).queryByWiql({ query: wiql }, { project: tfs.config.project }),
    { onBeforeRetry: () => tfs.rebuildTransport(), what: "审批桥 WIQL 扫描" },
  );
  const ids: number[] = (qr.workItems ?? []).map((w: { id: number }) => w.id);
  const result: Record<string, unknown> = { action: "approval-scan", dry_run: opts.dryRun, candidates: ids.length, approved: [], escalated: [], waiting: [], skipped: [], cleaned: [] as unknown[], failed: [] as unknown[] };
  for (const id of ids) {
    try {
      const r = await scanOne(cfg, client, id, opts.dryRun, killSwitchThreshold);
      const bucket = r.outcome === "approved" ? "approved"
        : r.outcome === "rejected" || r.outcome === "timeout" ? "escalated"
        : r.outcome === "wait" ? "waiting" : "skipped";
      (result[bucket] as unknown[]).push(r);
    } catch (exc) {
      if (exc instanceof CliUnknownError || exc instanceof TfsUnknownError) throw exc;
      log(`failed: tfs ${id}: ${exc}`);
      (result.failed as unknown[]).push({ tfs_id: String(id), error: String(exc) });
    }
  }
  // 终态残留清理（2026-12-08 实证修复）：白名单外的 review 标永不会成为本段候选，只能由
  // 清理段摘除。先 WIQL 找残留，再新鲜回读复判（状态可能已回到活动态），只摘标不改其他。
  const terminalWiql = `SELECT [System.Id] FROM workitems WHERE [System.Tags] CONTAINS '${REVIEW_TAG}' AND [System.State] NOT IN ${ACTIVE_TFS_STATES_WIQL} ORDER BY [System.ChangedDate]`;
  const tqr = await withTransientRetry(
    async () => (await tfs.getWitApi()).queryByWiql({ query: terminalWiql }, { project: tfs.config.project }),
    { onBeforeRetry: () => tfs.rebuildTransport(), what: "审批桥终态残留 WIQL 扫描" },
  );
  const terminalIds: number[] = (tqr.workItems ?? []).map((w: { id: number }) => w.id);
  for (const id of terminalIds) {
    try {
      const cur = await readTfsSide(tfs, id);
      const plan = planTerminalReviewCleanup({ state: cur.state, tags: cur.tags });
      if (plan.action === "skip") {
        (result.cleaned as unknown[]).push({ tfs_id: String(id), removed: false, reason: plan.reason });
        continue;
      }
      if (opts.dryRun) {
        (result.cleaned as unknown[]).push({ tfs_id: String(id), dry_run: true, would_remove: true, state: cur.state });
        continue;
      }
      await cmdWorkItemTags({ id, add: [], remove: [REVIEW_TAG] });
      (result.cleaned as unknown[]).push({ tfs_id: String(id), removed: true, state: cur.state });
    } catch (exc) {
      if (exc instanceof CliUnknownError || exc instanceof TfsUnknownError) throw exc;
      log(`cleanup failed: tfs ${id}: ${exc}`);
      (result.failed as unknown[]).push({ tfs_id: String(id), phase: "terminal_residue_cleanup", error: String(exc) });
    }
  }
  return result;
}

/**
 * review-request --scan：批量扫描待批候选（Issue status=analysis_review 且有 tfs.id）。
 *
 * 逐项复用 cmdReviewRequest（终态守卫、hold/blocked 排除、待定守卫、免批策略全部零放宽）。
 *   - 默认（无 --apply / --dry-run）：只列候选与跳过原因，不逐项执行；
 *   - --dry-run：逐项预演（零写入）；
 *   - --apply：逐项执行，失败项不影响其他项。
 * 退出码按结果聚合：任一 failed → 2；无 failed 但有 unknown → 3；否则 0。
 */
async function cmdReviewRequestScan(opts: {
  config: string;
  apply: boolean;
  dryRun: boolean;
  limit: number | null;
}): Promise<Record<string, unknown>> {
  const empty = { action: "review-request-scan", candidates: [] as unknown[], requested: [] as unknown[], skipped: [] as unknown[], failed: [] as unknown[], unknown: [] as unknown[], dry_run: opts.dryRun, apply: opts.apply };
  const cfg = loadConfig(opts.config);
  if (!cfg.sync.service_account) {
    return { ...empty, skipped_workspace: "个人工作区（无 sync.service_account），审批桥不适用" };
  }
  const client = new MulticaClient(cfg);
  const review = client.listProjectIssues().filter((i) => String(i.status ?? "") === "analysis_review");
  const pending: Array<{ tfsId: number; issueId: string }> = [];
  const skipped: unknown[] = [];
  for (const issue of review) {
    const issueId = String(issue.id);
    const raw = String((issue.metadata ?? {})["tfs.id"] ?? "").trim();
    const tfsId = Number(raw);
    if (!raw || !Number.isInteger(tfsId) || tfsId <= 0) {
      skipped.push({ issue_id: issueId, reason: "metadata tfs.id 缺失/非法（原生 Issue，无 TFS 送批语境）" });
      continue;
    }
    pending.push({ tfsId, issueId });
  }
  const selected = opts.limit !== null ? pending.slice(0, opts.limit) : pending;
  const result: Record<string, unknown> = {
    ...empty,
    candidates: selected.map((s) => ({ tfs_id: String(s.tfsId), issue_id: s.issueId, status: "analysis_review" })),
    skipped,
  };
  if (!opts.apply && !opts.dryRun) return result;

  for (const item of selected) {
    try {
      const r = await cmdReviewRequest({ id: item.tfsId, config: opts.config, dryRun: opts.dryRun });
      if (r.skipped) {
        (result.skipped as unknown[]).push({ tfs_id: String(item.tfsId), issue_id: item.issueId, reason: String(r.skipped) });
      } else {
        (result.requested as unknown[]).push({ tfs_id: String(item.tfsId), ...r });
      }
    } catch (exc) {
      if (exc instanceof TfsUnknownError || exc instanceof CliUnknownError) {
        (result.unknown as unknown[]).push({ tfs_id: String(item.tfsId), error: exc.message });
      } else {
        log(`review-request scan failed: tfs ${item.tfsId}: ${exc}`);
        (result.failed as unknown[]).push({ tfs_id: String(item.tfsId), error: exc instanceof Error ? exc.message : String(exc) });
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// CLI 注册（沿用 release.ts 同款 wrap 形态）
// ---------------------------------------------------------------------------

function getArg(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(`--${key}`);
  return i !== -1 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

function parseId(argv: string[], usage: string): number {
  const raw = getArg(argv, "id");
  if (!raw || !Number.isInteger(Number(raw)) || Number(raw) <= 0) {
    process.stderr.write(usage + "\n");
    process.exit(64);
  }
  return Number(raw);
}

function wrap(mainFn: (argv: string[]) => Promise<Record<string, unknown>>, exitCode: (r: Record<string, unknown>) => number) {
  return async (...cbArgs: unknown[]) => {
    markLeafExecuted();
    const cmd = cbArgs[cbArgs.length - 1] as Command;
    try {
      const result = await mainFn(cmd.args);
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      throw new ExitSignal(exitCode(result));
    } catch (e) {
      if (e instanceof ExitSignal) throw e;
      if (e instanceof TfsFailError) {
        process.stderr.write(`FAIL: ${e.message}\n`);
        process.stdout.write(JSON.stringify({ result: "FAIL", reason: e.message }) + "\n");
        throw new ExitSignal(2);
      }
      if (e instanceof CliUnknownError || e instanceof TfsUnknownError) {
        process.stderr.write(`UNKNOWN: ${e.message}\n`);
        process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: e.message }) + "\n");
        throw new ExitSignal(3);
      }
      throw e;
    }
  };
}

/** commander 注册：group=tfs。 */
export function registerTfsReviewRequest(group: Command): void {
  group
    .command("review-request")
    .description("送出待批(D10 桥 phase1:issue 须 analysis_review → 打 multica:review + 待批评论 + 回派 tfs.assignee + 回读;open_decisions 非空 → 前置守卫转待定态不送批;幂等;--dry-run 预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(wrap(async (argv) => {
      const config = getArg(argv, "config");
      if (!config) {
        process.stderr.write("用法: rondo tfs review-request --id <tfs-id> --config <sync-config> [--dry-run]\n" +
          "      rondo tfs review-request --scan --config <sync-config> [--apply] [--limit <n>] [--dry-run]\n");
        process.exit(64);
      }
      if (argv.includes("--scan")) {
        const limitRaw = getArg(argv, "limit");
        let limit: number | null = null;
        if (limitRaw !== undefined) {
          if (!/^\d+$/.test(limitRaw) || Number(limitRaw) <= 0) {
            process.stderr.write(`--limit 必须是正整数（收到: ${limitRaw}）\n`);
            process.exit(64);
          }
          limit = Number(limitRaw);
        }
        return cmdReviewRequestScan({
          config,
          apply: argv.includes("--apply"),
          dryRun: argv.includes("--dry-run"),
          limit,
        });
      }
      return cmdReviewRequest({ id: parseId(argv, "用法: rondo tfs review-request --id <tfs-id> --config <sync-config> [--dry-run]"), config, dryRun: argv.includes("--dry-run") });
    }, (r) => {
      if (r.action !== "review-request-scan") return 0;
      if ((r.failed as unknown[]).length > 0) return 2;
      if ((r.unknown as unknown[]).length > 0) return 3;
      return 0;
    }));
}

/** commander 注册：group=tfs。failed 非空 → exit 2。 */
export function registerTfsApprovalScan(group: Command): void {
  group
    .command("approval-scan")
    .description("审批桥扫描(D10 桥 phase2:三守卫全与 → 镜像评论+human_approval+摘标+回派SA+置todo续跑;不批准/超时 → 摘review打blocked升级;--dry-run 预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(wrap(async (argv) => {
      const config = getArg(argv, "config");
      if (!config) { process.stderr.write("用法: rondo tfs approval-scan --config <sync-config> [--dry-run]\n"); process.exit(64); }
      return cmdApprovalScan({ config, dryRun: argv.includes("--dry-run") });
    }, (r) => ((r.failed as unknown[] | undefined)?.length ?? 0) > 0 ? 2 : 0));
}
