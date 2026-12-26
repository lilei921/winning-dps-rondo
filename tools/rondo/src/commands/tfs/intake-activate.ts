/**
 * intake-activate.ts — D3（共享工作区 bot 自动跑方案 §10-D3）：限量准入激活。
 *
 * 职责：reconcile 把 TFS 工作项落成 backlog + Wayfinder Agent 停放的 Issue 之后，
 * 本命令把其中"已获准自动跑"的部分限量置 todo（携带启动信号，Run 随之启动）。
 * 候选集 = 配置 WIQL 命中的 TFS 工作项（bot overlay 的 WIQL 由准入标圈定，标命名见方案 §10-D2 裁决），
 * 激活条件 = Issue 已同步存在 ∧ status=backlog ∧ Owner 仍是准入 Agent（幂等 + 人工接管保护）。
 *
 * blocked 恢复（方案 §8-1，同命令收口）：Issue 仍 blocked ∧ Owner 非准入 Agent（bot 执行持有中）
 * ∧ 项仍命中 WIQL（= 人侧已摘 multica:blocked 且未打 hold）→ 先回派 TFS AssignedTo 回
 * service account（升级时 escalate 已回派人类 owner；守卫与审批桥放行同构，v1.4.11）→ 置 todo 恢复接续。
 * 启动原语按 Owner 类型分叉（activation-start.ts）：agent/member 用状态写启动信号；
 * Squad 持有项状态写不派队长 Run、同值指派亦为空操作，改以 @mention 队长评论唤醒队长 Run。
 * needs_human 停放（blocked ∧ Owner 仍是准入 Agent）不由标记恢复——它等的是人，不是标。
 *
 * 与 reconcile 的分工：reconcile 绝不改状态/Owner（来源事实同步）；intake-activate 只做
 * backlog/blocked → todo 这一步执行事实，且是唯一带启动信号的入口。
 *
 * 认领序列（方案 §3.2/§5，阶段 2.2；仅 from=backlog 且配置含 sync.service_account 时执行）：
 *   新鲜回读（hold/blocked 间隙守卫 + 当前 AssignedTo）→ ① 记账（metadata tfs.assignee ←
 *   原经办人，复用 D4 planAssigneeRefresh 规则）→ ② 改派 service account（D5）→
 *   ③ 打 multica:running（D1）→ ④ TFS 认领评论（带时间戳/原经办人/issue 标识）→
 *   ⑤ 置 todo 带启动 → ⑥ 回读确认（AssignedTo=SA ∧ running 在位）。
 *   顺序不可反：先记账后改派（先改派回寄地址就没了）；步骤由 planClaim 的 steps 数组显式排序。
 *   崩溃续跑幂等：已改派 SA 的项不再写认领评论（宁可缺评论不重复——评论是兜底，metadata 是权威）。
 *   from=blocked（恢复）在 bot 工作区先回派 SA 再置 todo（v1.4.11，与审批桥放行「摘标→回派 SA→置 todo」同构）；
 *   无 service_account（个人工作区兼容）保持纯置 todo。
 *
 * 护栏与竞态（方案 §7，阶段 2.4）：
 *   ① 认领竞态仲裁（新鲜认领路径）：comment 步之后、activate 之前回读 History，
 *      本 bot 认领时刻前 10 分钟窗口内存在更早认领 → 礼让（留礼让评论，不激活）；
 *      TFS 2018 PATCH 无 CAS，时间序是唯一不依赖平台能力的仲裁依据。
 *   ② 激活前状态再确认（所有路径）：回读 issue status 已非 backlog/blocked → skip 停手
 *      （他方已激活/接管；恢复续跑路径无评论可仲裁，靠本护栏收口）。
 *
 * 幂等：已 todo / 进行中的 Issue 跳过；崩溃后续跑天然安全（状态即事实）。
 * 限额：--limit N 封顶本轮激活数（默认 10），防 WIQL 误配导致批量起跑。
 *
 * 退出码（与 reconcile-workitem 对齐）：
 *   0 = 全部成功（含全部 skipped / 空队列）
 *   2 = 存在单项失败
 *   3 = 配置 / 查询 / 环境不可用（UNKNOWN，整体未执行或部分执行，需人工核对）
 *
 * 输出：stdout 仅输出一个 JSON 对象，日志走 stderr。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { TfsClient, UnknownError as TfsUnknownError } from "../../tfs/client.js";
import {
  assigneeMatches,
  cmdWorkItemComment,
  cmdWorkItemSetAssignee,
  cmdWorkItemTags,
  getWorkItemUpdates,
  splitTags,
} from "../../tfs/api/workitem.js";
import {
  loadConfig,
  planAssigneeRefresh,
  queryWorkItems,
  MulticaClient,
  type SyncConfig,
} from "./reconcile-workitem.js";

const DEFAULT_LIMIT = 10;

/** 准入判定所需的 Issue 最小事实（issue list 输出字段；metadata 不需要）。 */
export interface ActivationIssue {
  id?: string | number;
  status?: unknown;
  assignee_id?: unknown;
  /** Owner 类型（issue list 的 assignee_type：agent / squad / member）。
   *  Squad 持有项的 Run 由指派拉起、状态写不派队长 Run（2026-12-01 实证），启动原语按此分叉。 */
  assignee_type?: unknown;
}

export type ActivationDecision =
  | { action: "activate"; issueId: string; from: "backlog" | "blocked"; ownerId: string; ownerType: string }
  | { action: "skip"; reason: string };

/**
 * 单项准入判定（纯函数）。
 * ① Issue 不存在 → 跳过（reconcile 先行的链式纪律：本命令不负责创建）；
 * ② status = backlog → 激活，但 Owner 必须仍是准入 Agent（人工已接管/改派则不抢单）；
 * ③ status = blocked → bot 持有的（Owner 非准入 Agent）随 WIQL 命中恢复置 todo（标消失信号）；
 *    Owner 仍是准入 Agent 的 blocked = needs_human 停放，等的是人不是标，不自动恢复；
 * ④ 其余状态（todo/doing/done…）→ 幂等跳过。
 * 激活决策携带 Owner 事实，供执行层按 agent/squad 选择启动原语。
 */
export function planActivation(issue: ActivationIssue | null, intakeAgentId: string): ActivationDecision {
  if (!issue || issue.id == null) {
    return { action: "skip", reason: "TFS 来源 Issue 尚未同步（reconcile 未创建），等下一轮" };
  }
  const status = String(issue.status ?? "");
  const ownerId = String(issue.assignee_id ?? "");
  const ownerType = String(issue.assignee_type ?? "").toLowerCase();
  const ownerIsIntake = ownerId === intakeAgentId;
  if (status === "backlog") {
    if (!ownerIsIntake) {
      return { action: "skip", reason: "Owner 非准入 Agent（人工已接管/改派），不抢单" };
    }
    return { action: "activate", issueId: String(issue.id), from: "backlog", ownerId, ownerType };
  }
  if (status === "blocked") {
    if (ownerIsIntake) {
      return { action: "skip", reason: "needs_human 停放（Owner 仍是准入 Agent），等人工处理，不由标记恢复" };
    }
    if (!ownerId) {
      return { action: "skip", reason: "Owner 缺失（assignee_id 为空），启动目标不可考，停手不猜" };
    }
    return { action: "activate", issueId: String(issue.id), from: "blocked", ownerId, ownerType };
  }
  return { action: "skip", reason: `状态非 backlog/blocked（${status || "空"}），幂等跳过` };
}

export { planActivationStart } from "./activation-start.js";
export type { ActivationStartPlan } from "./activation-start.js";
import { planActivationStart } from "./activation-start.js";
import { statusWakeKey } from "./wake-events.js";

/**
 * 全量规划（惰性查证）：按 WIQL 顺序逐项 lookup + 判定；一旦 activate 决策达到 limit，
 * 剩余项不再查证（避免大候选集下为不激活的项逐个发 issue list 请求），直接记限额 skip。
 * lookup 的 UnknownError（身份不唯一等）直接上抛 = UNKNOWN 整体停止，与 reconcile 同纪律。
 */
export function planActivations(
  tfsIds: string[],
  lookup: (tfsId: string) => ActivationIssue | null,
  intakeAgentId: string,
  limit: number,
): Array<{ tfsId: string; decision: ActivationDecision }> {
  const out: Array<{ tfsId: string; decision: ActivationDecision }> = [];
  let used = 0;
  for (const tfsId of tfsIds) {
    if (used >= limit) {
      out.push({ tfsId, decision: { action: "skip", reason: `超出本轮限额 --limit ${limit}，留待下轮（未查证）` } });
      continue;
    }
    const decision = planActivation(lookup(tfsId), intakeAgentId);
    if (decision.action === "activate") used += 1;
    out.push({ tfsId, decision });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 认领序列（方案 §3.2/§5，阶段 2.2）：from=backlog + service_account 在场时，
// 置 todo 之前先在 TFS 侧完成「记账 → 改派 → 打标 → 评论」四步。
// ---------------------------------------------------------------------------

/** 认领步骤的固定顺序（先记账后改派——顺序不可反，方案 §3.2）。executor 按此数组逐步落写。 */
export const CLAIM_STEP_ORDER = ["record_assignee", "reassign", "tag_running", "comment"] as const;
export type ClaimStep = (typeof CLAIM_STEP_ORDER)[number];

export type ClaimDecision =
  | {
      action: "claim";
      /** 实际要执行的步骤（CLAIM_STEP_ORDER 的子序列，保序） */
      steps: ClaimStep[];
      /** 记账值（steps 含 record_assignee 时必给）：metadata tfs.assignee 应写入的原经办人整串 */
      recordAssignee?: string;
      /** 新鲜回读到的原经办人整串（认领评论引用） */
      originalAssignee: string;
    }
  | { action: "skip"; reason: string }
  | { action: "fail"; reason: string };

/**
 * 单项认领规划（纯函数，输入均为认领前新鲜回读的事实）。
 * 守卫：hold/blocked 标在间隙中被人打上 → skip 停手（人的刹车最高权威）；
 *       AssignedTo 为空 → fail（回寄地址缺失，宁可停手不猜，方案 §3.2）。
 * 幂等：已是 SA 持有（reassign=false）= 崩溃/部分失败后的恢复续跑 → 不再写认领评论
 *       （宁可缺评论不重复；评论是兜底，metadata tfs.assignee 才是权威回寄地址）。
 * 记账复用 D4 planAssigneeRefresh：空→写 / SA 痕迹→随 AssignedTo 更新 / 人类 owner 绝不覆盖。
 */
export function planClaim(input: {
  assignedTo: string | null | undefined;
  tags: readonly string[];
  metaAssignee: string | undefined;
  serviceAccount: string;
}): ClaimDecision {
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  if (tagSet.has("multica:hold")) {
    return { action: "skip", reason: "间隙中人侧打了 multica:hold（人的刹车），本轮停手不认领" };
  }
  if (tagSet.has("multica:blocked")) {
    return { action: "skip", reason: "间隙中人侧打了 multica:blocked，本轮不动（等下一轮信号稳定）" };
  }
  const assignedTo = typeof input.assignedTo === "string" && input.assignedTo.trim() ? input.assignedTo : null;
  if (!assignedTo) {
    return { action: "fail", reason: "System.AssignedTo 为空，回寄地址缺失——宁可停手不猜（方案 §3.2）" };
  }
  const recordAssignee = planAssigneeRefresh(input.metaAssignee, assignedTo, input.serviceAccount);
  const reassign = !assigneeMatches(assignedTo, input.serviceAccount);
  const tagRunning = !tagSet.has("multica:running");
  const need: Record<ClaimStep, boolean> = {
    record_assignee: recordAssignee !== undefined,
    reassign,
    tag_running: tagRunning,
    comment: reassign, // 新鲜认领才留评论；恢复续跑不重复留痕
  };
  const steps = CLAIM_STEP_ORDER.filter((s) => need[s]);
  return { action: "claim", steps, ...(recordAssignee !== undefined ? { recordAssignee } : {}), originalAssignee: assignedTo };
}

/** 认领评论（认领评论须带时间戳，方案 §3.2 / handoff 契约 D8 认领模板）。
 *  issue 标识用 workspace_id + issue UUID（平台深链 URL 格式未经实证，不拼猜测链接——
 *  运维定位：`multica issue get <issue> --workspace-id <ws>`）。 */
export function buildClaimComment(input: {
  tfsId: string;
  at: string;
  originalAssignee: string;
  serviceAccount: string;
  workspaceId: string;
  issueId: string;
}): string {
  return [
    "【bot 认领】",
    `- 工作项：TFS ${input.tfsId}；认领时间：${input.at}`,
    `- 原经办人：${input.originalAssignee}`,
    // `- bot Issue：workspace ${input.workspaceId} / issue ${input.issueId}`,
    `- 执行身份：${input.serviceAccount}`,
    `- 接管：告诉你的助理「接管 TFS ${input.tfsId}」，或自行摘 multica:running 标；暂停/永久收回：告诉你的助理「暂停 TFS ${input.tfsId}」（打 multica:hold）`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// 认领竞态仲裁（方案 §7，阶段 2.4）：双 daemon 同时认领同一项时，TFS 2018 PATCH 无 CAS，
// 以认领评论时间序仲裁——窗口内存在比我早的认领则礼让（不激活）。
// ---------------------------------------------------------------------------

/** 仲裁窗口：只看本 bot 认领时刻前 10 分钟内的认领评论（防历史 episode 干扰——
 *  上次崩溃遗留的旧认领评论不构成对我本次认领的优先权）。 */
export const ARBITRATION_WINDOW_MS = 10 * 60 * 1000;

/** 从 History 累积 HTML 提取所有「【bot 认领】」块的认领时间（ISO 串数组，按出现顺序）。
 *  「【bot 认领礼让】」不会误中（"认领"后是"礼"不是"】"），且礼让评论措辞用「认领时刻」
 *  而非「认领时间：」，双保险。History 是 HTML（< 转义为 &lt;），但「认领时间：」后的
 *  ISO 串无 HTML 特殊字符，正则直接可行（真机评论格式已实证）。 */
export function parseClaimTimes(historyHtml: string): string[] {
  const re = /【bot 认领】[\s\S]{0,300}?认领时间：(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/g;
  const out: string[] = [];
  for (const m of historyHtml.matchAll(re)) out.push(m[1]);
  return out;
}

/** 仲裁判定（纯函数）：窗口内存在比我早的认领 → yield（报最早者）；其余 → win。
 *  比我晚的认领不影响我胜——晚者回读时会看到我更早而礼让，判定天然收敛；
 *  与本时刻完全相等的串视为我本人（同毫秒双认领概率忽略，不额外决胜）。 */
export function planArbitration(
  myAt: string,
  times: readonly string[],
): { outcome: "win" } | { outcome: "yield"; earlierAt: string } {
  const my = Date.parse(myAt);
  const earlier = times
    .filter((t) => t !== myAt)
    .map((t) => ({ t, ms: Date.parse(t) }))
    .filter((e) => Number.isFinite(e.ms) && e.ms < my && my - e.ms <= ARBITRATION_WINDOW_MS)
    .sort((a, b) => a.ms - b.ms);
  if (earlier.length > 0) return { outcome: "yield", earlierAt: earlier[0].t };
  return { outcome: "win" };
}

/** 礼让评论（措辞禁区：绝不出现「认领时间：<ISO>」，否则会被 parseClaimTimes 误计为一次认领）。 */
export function buildYieldComment(input: { tfsId: string; at: string; earlierAt: string; serviceAccount: string }): string {
  return [
    "【bot 认领礼让】",
    `- 工作项：TFS ${input.tfsId}；本 bot 认领时刻 ${input.at}，检测到窗口内更早认领（${input.earlierAt}），本 bot 礼让不激活。`,
    `- 本项保持 backlog 停放，由胜方激活；胜方若崩溃，下一轮 intake-activate 以恢复续跑自愈（方案 §8-1）。`,
    `- 执行身份：${input.serviceAccount}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// blocked 恢复回派（v1.4.11）：升级时 escalate 三合一已把 AssignedTo 回派人类 owner
// （通知通道：进人的 @me 待办），人摘 blocked 标后 bot 续跑前必须把执行权收回——
// 与审批桥放行「摘标 → 回派 SA → 置 todo 续跑」同构（approval-bridge executeApprove）。
// running 标升级时不摘（法定出口只有收口/unsupported/被接管），在位即租约仍在；
// running 不在位 = 可能已被接管/收口，停手不抢。
// ---------------------------------------------------------------------------

export type ResumeClaimDecision =
  | { action: "reclaim"; reassign: boolean; currentAssignee: string }
  | { action: "skip"; reason: string }
  | { action: "fail"; reason: string };

/**
 * 恢复回派判定（纯函数，输入为恢复前新鲜回读的 TFS 事实）。
 * 守卫顺序：hold（人的刹车）→ blocked 标残留（信号未稳定）→ running 不在位（疑似接管/收口）
 * → AssignedTo 归属核验（空 = fail；已是 SA = 幂等跳过改派；等于 metadata 人类 owner = 改派；
 * 其他值 = 人已转派/接管，停手不猜）。
 */
export function planResumeClaim(input: {
  assignedTo: string | null | undefined;
  tags: readonly string[];
  metaAssignee: string | undefined;
  serviceAccount: string;
}): ResumeClaimDecision {
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  if (tagSet.has("multica:hold")) {
    return { action: "skip", reason: "间隙中人侧打了 multica:hold（人的刹车），本轮不恢复" };
  }
  if (tagSet.has("multica:blocked")) {
    return { action: "skip", reason: "multica:blocked 标仍在位（摘标信号未落），等下一轮" };
  }
  if (!tagSet.has("multica:running")) {
    return { action: "skip", reason: "multica:running 不在位（可能已被接管/收口），停手不抢" };
  }
  const assignedTo = typeof input.assignedTo === "string" && input.assignedTo.trim() ? input.assignedTo : null;
  if (!assignedTo) {
    return { action: "fail", reason: "System.AssignedTo 为空，执行权归属不可考——停手不猜" };
  }
  if (assigneeMatches(assignedTo, input.serviceAccount)) {
    return { action: "reclaim", reassign: false, currentAssignee: assignedTo };
  }
  const meta = typeof input.metaAssignee === "string" && input.metaAssignee.trim() ? input.metaAssignee : null;
  if (!meta) {
    return { action: "fail", reason: "metadata tfs.assignee 缺失（回寄地址不可考），停手不猜" };
  }
  if (assigneeMatches(assignedTo, meta)) {
    return { action: "reclaim", reassign: true, currentAssignee: assignedTo };
  }
  return {
    action: "fail",
    reason: `AssignedTo（${assignedTo}）既非 service account 也非 metadata 人类 owner（${meta}），可能已转派/接管，停手不猜`,
  };
}

interface ResumeClaimResult {
  outcome: "reclaimed" | "skipped" | "failed";
  reason?: string;
  reassign?: boolean;
}

/** 恢复回派执行：新鲜回读 → planResumeClaim → 需要时改派 SA → 回读确认（AssignedTo=SA ∧ running 在位）。
 *  不重写认领评论、不补打 running（在位才恢复）。写未确认类错误上抛由调用方按 UNKNOWN 整体停止。 */
async function resumeReclaim(
  client: MulticaClient,
  tfsId: string,
  issueId: string,
  serviceAccount: string,
): Promise<ResumeClaimResult> {
  const tfs = new TfsClient();
  const wi = await (await tfs.getWitApi()).getWorkItem(Number(tfsId), ["System.Tags", "System.AssignedTo"], null, null, tfs.config.project);
  if (!wi?.id) throw new Error(`工作项 ${tfsId} 不存在`);
  const plan = planResumeClaim({
    assignedTo: wi.fields?.["System.AssignedTo"] as string | null,
    tags: splitTags(wi.fields?.["System.Tags"] as string | null),
    metaAssignee: client.getIssueMetadata(issueId)["tfs.assignee"],
    serviceAccount,
  });
  if (plan.action === "skip") return { outcome: "skipped", reason: plan.reason };
  if (plan.action === "fail") return { outcome: "failed", reason: plan.reason };
  if (plan.reassign) {
    await cmdWorkItemSetAssignee({ id: Number(tfsId), to: serviceAccount });
    const after = await (await tfs.getWitApi()).getWorkItem(Number(tfsId), ["System.Tags", "System.AssignedTo"], null, null, tfs.config.project);
    const ok = assigneeMatches(after?.fields?.["System.AssignedTo"] as string | null, serviceAccount)
      && splitTags(after?.fields?.["System.Tags"] as string | null).some((t) => t.toLowerCase() === "multica:running");
    if (!ok) throw new Error(`恢复回派回读确认失败（AssignedTo 未回派 SA 或 running 不在位），需人工核对 TFS ${tfsId}`);
  }
  return { outcome: "reclaimed", reassign: plan.reassign };
}

interface ActivateResult {
  dry_run: boolean;
  limit: number;
  candidates: number;
  activated: Array<Record<string, unknown>>;
  skipped: Array<Record<string, unknown>>;
  failed: Array<Record<string, unknown>>;
}

function log(msg: string): void {
  process.stderr.write(msg + "\n");
}

/** 认领执行（bot 工作区，from=backlog）：TFS 侧四步按 plan.steps 保序落写 → 置 todo → 回读确认。
 *  认领评论走 --text-file 契约（落临时文件，uid+pid 防撞），与 takeover 同款。
 *  UnknownError（写未确认/run-start-unconfirmed）上抛 = 整体停止；其余异常由调用方归单项 failed。 */
async function claimThenActivate(
  cfg: SyncConfig,
  client: MulticaClient,
  tfsId: string,
  issueId: string,
  serviceAccount: string,
  wakeKey?: string,
): Promise<{ claim: Record<string, unknown> }> {
  const tfs = new TfsClient();
  // 认领前新鲜回读：WIQL 快照可能秒级过期（人摘标/打 hold/改派），记账必须以现值为准
  const wi = await (await tfs.getWitApi()).getWorkItem(Number(tfsId), ["System.Tags", "System.AssignedTo"], null, null, tfs.config.project);
  if (!wi?.id) throw new Error(`工作项 ${tfsId} 不存在`);
  const plan = planClaim({
    assignedTo: wi.fields?.["System.AssignedTo"] as string | null,
    tags: splitTags(wi.fields?.["System.Tags"] as string | null),
    metaAssignee: client.getIssueMetadata(issueId)["tfs.assignee"],
    serviceAccount,
  });
  if (plan.action !== "claim") return { claim: { outcome: plan.action, reason: plan.reason } };

  const claimInfo: Record<string, unknown> = { outcome: "claimed", steps: plan.steps, original_assignee: plan.originalAssignee };
  let myAt: string | null = null; // 本 bot 认领评论的时间戳（comment 步执行过才有 = 新鲜认领路径）
  for (const step of plan.steps) {
    if (step === "record_assignee") {
      client.setMetadata(issueId, { "tfs.assignee": plan.recordAssignee as string });
    } else if (step === "reassign") {
      await cmdWorkItemSetAssignee({ id: Number(tfsId), to: serviceAccount });
    } else if (step === "tag_running") {
      await cmdWorkItemTags({ id: Number(tfsId), add: ["multica:running"], remove: [] });
    } else if (step === "comment") {
      myAt = new Date().toISOString();
      const tmp = path.join(os.tmpdir(), `rondo-claim-${process.pid}-${tfsId}.md`);
      fs.writeFileSync(tmp, buildClaimComment({
        tfsId,
        at: myAt,
        originalAssignee: plan.originalAssignee,
        serviceAccount,
        workspaceId: cfg.multica.workspace_id ?? "",
        issueId,
      }), "utf8");
      try {
        await cmdWorkItemComment({ id: Number(tfsId), textFile: tmp });
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      }
    }
  }
  // 仲裁（仅新鲜认领路径）：读 updates API 逐条评论增量看窗口内有无更早认领。
  // ⚠️ 不读 getWorkItem 的 System.History——该字段只含最近一次修订（2026-11-27 实证），
  // 早认领者的评论会被后写者覆盖出视野，仲裁数据源必须是 updates 增量。
  if (myAt) {
    const updates = await getWorkItemUpdates(tfs, Number(tfsId));
    const times = updates.flatMap((u) => (u.historyNew ? parseClaimTimes(u.historyNew) : []));
    const arb = planArbitration(myAt, times);
    if (arb.outcome === "yield") {
      const tmp = path.join(os.tmpdir(), `rondo-yield-${process.pid}-${tfsId}.md`);
      fs.writeFileSync(tmp, buildYieldComment({ tfsId, at: myAt, earlierAt: arb.earlierAt, serviceAccount }), "utf8");
      try {
        await cmdWorkItemComment({ id: Number(tfsId), textFile: tmp });
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      }
      // 礼让即停：tag/改派双方同值幂等无需撤销；项留 backlog 由胜方激活
      return { claim: { outcome: "yielded", reason: `窗口内存在更早认领（${arb.earlierAt}），已礼让不激活` } };
    }
  }
  // 激活前状态再确认（所有路径）：规划至今的间隙内他方可能已激活/接管（恢复续跑路径无评论可仲裁，靠本护栏）
  const curStatus = client.getIssueStatus(issueId);
  if (curStatus !== "backlog" && curStatus !== "blocked") {
    return { claim: { outcome: "skipped", reason: `激活前回读 status=${curStatus || "空"}，已非 backlog/blocked（他方已激活/接管），停手` } };
  }
  client.activate(issueId, wakeKey); // run-start-unconfirmed → UnknownError 上抛（整体停止，禁自动重发）
  // 回读确认：改派与 running 标双双在位才算认领完成（单项失败语义，非 UNKNOWN——各写已被原语各自确认）
  const after = await (await tfs.getWitApi()).getWorkItem(Number(tfsId), ["System.Tags", "System.AssignedTo"], null, null, tfs.config.project);
  const afterOk = assigneeMatches(after?.fields?.["System.AssignedTo"] as string | null, serviceAccount)
    && splitTags(after?.fields?.["System.Tags"] as string | null).some((t) => t.toLowerCase() === "multica:running");
  if (!afterOk) throw new Error(`认领回读确认失败（AssignedTo/running 标未同时在位），需人工核对 TFS ${tfsId}`);
  return { claim: claimInfo };
}

async function run(cfg: SyncConfig, limit: number, dryRun: boolean): Promise<ActivateResult> {
  const result: ActivateResult = { dry_run: dryRun, limit, candidates: 0, activated: [], skipped: [], failed: [] };
  const items = queryWorkItems(cfg);
  const client = new MulticaClient(cfg);
  const intakeAgentId = client.resolveIntakeAgentId();
  const serviceAccount = cfg.sync.service_account;
  result.candidates = items.length;

  // 判定与限额先做完整规划（惰性查证：满限额后不再为剩余项发查证请求），再逐个落写；规划阶段零副作用。
  const changedById = new Map(items.map((wi) => [String(wi.id), String(wi.changedDate ?? "")]));
  const planned = planActivations(
    items.map((wi) => String(wi.id)),
    (tfsId) => client.findByTfsId(tfsId) as ActivationIssue | null,
    intakeAgentId,
    limit,
  );

  for (const { tfsId, decision } of planned) {
    if (decision.action === "skip") {
      result.skipped.push({ tfs_id: tfsId, reason: decision.reason });
      continue;
    }
    // 认领序列只在新激活（from=backlog）且 bot 工作区（service_account 在场）执行；
    // blocked 恢复在 bot 工作区先做「回派 SA」收回执行权（v1.4.11，与审批桥放行同构）；
    // 个人工作区（无 service_account，人工准入语境）保持纯置 todo。
    const needClaim = decision.from === "backlog" && !!serviceAccount;
    const needResume = decision.from === "blocked" && !!serviceAccount;
    const startPlan = planActivationStart(decision);
    // DL-1：状态迁移事件键（TFS changedDate 作修订事实；同一次 blocked→todo 重跑同键）。
    const wakeKey = statusWakeKey(
      decision.issueId,
      decision.from,
      "todo",
      `${tfsId}:${changedById.get(tfsId) || "unknown"}`,
    );
    const startNote = [
      needClaim ? "含认领序列" : "",
      needResume ? "含恢复回派 SA" : "",
      startPlan.mode === "status-then-wake-leader" ? "Squad 持有：mention 唤醒队长 Run" : "",
    ].filter(Boolean).map((s) => `，${s}`).join("");
    if (dryRun) {
      result.activated.push({
        tfs_id: tfsId,
        issue_id: decision.issueId,
        from: decision.from,
        dry_run: true,
        start: startPlan.mode,
        claim: needClaim ? "would claim（记账→改派→打标→评论）" : false,
        resume: needResume ? "would reclaim（回派 SA）" : false,
      });
      log(`[dry-run] would activate: tfs ${tfsId} -> issue ${decision.issueId}（from ${decision.from}${startNote}）`);
      continue;
    }
    try {
      let claim: Record<string, unknown> | undefined;
      let resume: Record<string, unknown> | undefined;
      if (needClaim) {
        const r = await claimThenActivate(cfg, client, tfsId, decision.issueId, serviceAccount as string, wakeKey);
        claim = r.claim;
        if (claim.outcome !== "claimed") {
          result.skipped.push({ tfs_id: tfsId, reason: `认领前守卫：${String(claim.reason)}` });
          continue;
        }
      } else if (needResume) {
        // 恢复回派先于平台激活：改派失败则 Issue 保持 blocked，下轮自然重试（不会出现"已唤醒但 TFS 仍在人名下"）
        const r = await resumeReclaim(client, tfsId, decision.issueId, serviceAccount as string);
        if (r.outcome === "skipped") {
          result.skipped.push({ tfs_id: tfsId, reason: `恢复前守卫：${String(r.reason)}` });
          continue;
        }
        if (r.outcome === "failed") {
          result.failed.push({ tfs_id: tfsId, issue_id: decision.issueId, error: String(r.reason) });
          continue;
        }
        resume = { reassigned: r.reassign };
      }
      if (!needClaim) {
        // 激活前状态再确认（与认领路径同款护栏）：规划至今的间隙内他方可能已激活/接管
        const cur = client.getIssueStatus(decision.issueId);
        if (cur !== "backlog" && cur !== "blocked") {
          result.skipped.push({ tfs_id: tfsId, reason: `激活前回读 status=${cur || "空"}，已非 backlog/blocked（他方已激活/接管），停手` });
          continue;
        }
        client.activateWithOwner(
          decision.issueId,
          { ownerId: decision.ownerId, ownerType: decision.ownerType },
          decision.from === "blocked"
            ? buildResumeWakeMessage(client.getIssueMetadata(decision.issueId))
            : undefined,
          wakeKey,
        );
      }
      result.activated.push({ tfs_id: tfsId, issue_id: decision.issueId, from: decision.from, ...(claim ? { claim } : {}), ...(resume ? { resume } : {}) });
      log(`activated: tfs ${tfsId} -> issue ${decision.issueId}（from ${decision.from}${claim ? "，认领序列已落" : resume ? "，恢复回派 SA 已落" : ""}）`);
    } catch (exc) {
      if (exc instanceof UnknownError || exc instanceof TfsUnknownError) throw exc; // 写未确认/run-start-unconfirmed：整体停止，禁止自动重发
      log(`failed: tfs ${tfsId}: ${exc}`);
      result.failed.push({ tfs_id: tfsId, issue_id: decision.issueId, error: String(exc) });
    }
  }
  return result;
}

/**
 * 恢复唤醒文案（v1.5，question 态路由修复）：
 * analysis.open_decisions_pending 在位 = 本项是「待定问题已答复」的恢复，不是普通 blocked 恢复。
 * 此时继续跑的是分析收敛（消费答复、清空 open_decisions），不是派发——通用文案把 Squad/Lead
 * 唤醒后会误判为「等批准、缺 human_approval」而停在原地（270968 实测暴露）。定向文案要求
 * @Workitem Analyst 消费答复后再送批。
 * 注意：消费答复时须同步删除 analysis.open_decisions_pending（见 workitem-analyst /
 * analysis-completion 契约），否则本分支会把后续普通恢复误路由回 Analyst。
 */
export function buildResumeWakeMessage(meta: Record<string, string>): string {
  if (meta["analysis.open_decisions_pending"]) {
    return "TFS 侧 multica:blocked 已解除（待定问题已有人答复）。请 @Workitem Analyst 续跑：读取 TFS 上【bot 待定】评论之后人类 owner 的评论作为各待定项答复，把决定并入 conclusion 并清空 open_decisions（同时删除 analysis.open_decisions_pending），重新 stage/complete 后再送批；消费答复前不得派发 Engineer，也不在 Issue 直接请求批准。";
  }
  return "TFS 侧 multica:blocked 已解除，Issue 已回到 todo，请以当前事实重新评估阶段并续跑。";
}

function parseArgs(argv: string[]): { config: string; limit: number; dryRun: boolean } {
  const ci = argv.indexOf("--config");
  if (ci === -1 || ci + 1 >= argv.length) {
    process.stderr.write("用法: rondo tfs intake-activate --config <sync-config.json 路径> [--limit N] [--dry-run]\n");
    process.exit(64);
  }
  let limit = DEFAULT_LIMIT;
  const li = argv.indexOf("--limit");
  if (li !== -1) {
    const raw = li + 1 < argv.length ? argv[li + 1] : "";
    limit = Number(raw);
    if (!Number.isInteger(limit) || limit < 1) {
      process.stderr.write(`--limit 必须是正整数（收到: ${raw || "缺失"}）\n`);
      process.exit(64);
    }
  }
  return { config: argv[ci + 1], limit, dryRun: argv.includes("--dry-run") };
}

async function main(rawArgs: string[]): Promise<number> {
  const args = parseArgs(rawArgs);
  let result: ActivateResult;
  try {
    const cfg = loadConfig(args.config);
    result = await run(cfg, args.limit, args.dryRun);
  } catch (exc) {
    if (exc instanceof UnknownError || exc instanceof TfsUnknownError) {
      log(`UNKNOWN: ${exc.message}`);
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }) + "\n");
      return 3;
    }
    throw exc;
  }

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return result.failed.length === 0 ? 0 : 2;
}

/** commander 注册：group=tfs；参数解析沿用 reconcile-workitem 同款手写约定。 */
export function registerTfsIntakeActivate(group: Command): void {
  group
    .command("intake-activate")
    .description("限量准入激活(from=backlog 含认领序列:记账→改派SA→打running→认领评论→置todo→回读;blocked 恢复回派 SA+置 todo+唤醒;--limit 封顶;--dry-run 预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
