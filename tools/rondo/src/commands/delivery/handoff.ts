/**
 * delivery handoff — 收口交接：把待收口 Issue 交给 Delivery Lead 的项目 Issue Run。
 *
 * 调用方：PR Status Sync Agent（Autopilot）。背景（2026-12-01 事故）：run-only Autopilot 的 Run
 *   不注入 `.multica/project/resources.json`、也不检出项目仓，finalize 的默认根仓解析链在该 Run
 *   内不可用（runtime-paths 探测失败 → UNKNOWN）。收口必须发生在项目绑定的 Issue Run 里，
 *   因此本命令只做确定性交接：不执行 finalize-delivery 本身。
 *
 * 语义：
 *   - 独立 Bug Delivery（tfs.type=Bug 且无 analysis.change_ref）一律 NOOP：其收口无 OpenSpec
 *     根仓依赖，由 pr-status-sync Agent 直接执行 finalize 三拍（prepare → TFS Writeback → Complete），
 *     不经 Delivery Lead（2026-12-09 总线裁决；需求类型行为不变）；
 *   - 解析工作区唯一的 "Delivery Lead" Agent；
 *   - Issue 已指派给该 Agent 时不再一律 NOOP，按现场证据判定（v2，2026-12-08）：
 *       status=blocked → NOOP（等待人工，不自动重触发）；
 *       `issue runs --active` 有在飞 Run → NOOP（交接 Run 真的在排队/在跑）；
 *       从未产生过交接评论 → 补发交接评论唤醒（修"已指派但上次在评论前中断"）；
 *       交接评论已存在但 Run 已结束、finalize.pending 仍在 → 发一条带 pending 摘要标记的
 *       重试评论自动重唤醒一次；同一 pending 已重试过 → NOOP（交人工）。
 *   - 其余 Assignee：先落一条带标识的交接评论（已存在同标识评论则跳过，防重试重复）——评论创建
 *     本身会唤醒 squad leader 的项目 Issue Run（comment.created Wakeup，平台为该 Run 挂载项目资源）；
 *   - 再用 `--no-start` 把 Issue 指派给 Delivery Lead：只落归属事实，不再启动第二个 Run。
 *     （2026-12-04 MULT-31 实证：不带 --no-start 时评论唤醒 + 指派启动双发，第二个 Run 在
 *     finalize 结束后才调度，只能空转，且 direct run 无 squad leader 授权——`squad activity`
 *     报 "task is not a squad leader task"。评论已存在（本次无新唤醒）时才回落到指派启动。）
 *     已指派 Lead 的分支只发评论、不再重复指派（归属已是事实）。
 *   - 指派后回读 Assignee 确认；响应不确定 → UNKNOWN（run-start-unconfirmed，禁止自动重发）。
 *   - 所有可能唤醒 Run 的写入前统一检查共享 Run Health；本地查询与写入之间仍有 TOCTOU，
 *     跨进程原子防重必须由 Multica 条件启动、幂等键或 lease fencing 提供。
 *
 * 用法：rondo delivery handoff --issue <KEY> --config <repo-registry.json> [--dry-run]
 * 退出码：0 PASS/NOOP / 3 UNKNOWN / 64 用法错误。stdout 只出 JSON；日志走 stderr。
 */

import { createHash } from "node:crypto";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, logLine, markLeafExecuted } from "../../cli/output.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { MulticaClient, type CommentRecord, type IssueRecord } from "../../clients/multica.js";
import {
  readRunHealth,
  type RunHealthClient,
  type RunHealthProjection,
} from "../../clients/run-health.js";
import { isDirectBugDelivery } from "../bug/finalize-facts.js";

/** 收口交接目标：工作区内唯一同名 Agent（与 intake_agent 的名称解析同构）。 */
export const DELIVERY_LEAD_NAME = "Delivery Lead";
/** 交接评论标识：重试时按内容判重，避免同一 Issue 重复刷评论。 */
export const HANDOFF_COMMENT_MARKER = "【PR Status Sync】finalize 交接";
/** 自动重试评论标识前缀：同一 finalize.pending 只允许自动重唤醒一次。 */
export const HANDOFF_RETRY_MARKER_PREFIX = "【PR Status Sync】finalize 重试";

/** finalize.pending 摘要（重试标记的幂等键；pending 内容不变 → 标记不变）。 */
export function pendingDigest(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

/** 本 pending 的重试评论标记。 */
export function retryCommentMarker(pendingHash: string): string {
  return `${HANDOFF_RETRY_MARKER_PREFIX}（${pendingHash}）`;
}

export interface HandoffPlanInput {
  status?: string;
  assignee_id?: string | null;
  /** 以下为 Assignee==Delivery Lead 时的现场证据；缺省 = 未核查（保守 NOOP）。 */
  active_run_count?: number;
  handoff_comment_present?: boolean;
  retry_comment_present?: boolean;
  pending_present?: boolean;
}

export interface HandoffPlan {
  action: "assign" | "retry" | "noop";
  reason: string;
}

/** 纯函数：Assignee 非 Lead → 交接指派；Assignee==Lead → 按现场证据判定（见文件头 v2 语义）。 */
export function planFinalizeHandoff(issue: HandoffPlanInput, leadId: string): HandoffPlan {
  if (String(issue.assignee_id ?? "") !== leadId) {
    if (issue.status === "done") {
      return { action: "assign", reason: "Issue 已 done 但存在残留 finalize.pending，交接 Delivery Lead 清理" };
    }
    return { action: "assign", reason: "PR 全部 completed，交接 Delivery Lead 执行 finalize-delivery" };
  }
  if (issue.status === "blocked") {
    return { action: "noop", reason: `已指派 ${DELIVERY_LEAD_NAME} 且 Issue 处于 blocked（等待人工），不自动重触发` };
  }
  if (issue.active_run_count === undefined) {
    return { action: "noop", reason: `已指派 ${DELIVERY_LEAD_NAME}（未核查 Run 状态，保守不重复触发）` };
  }
  if (issue.active_run_count > 0) {
    return { action: "noop", reason: `已指派 ${DELIVERY_LEAD_NAME} 且存在 ${issue.active_run_count} 个在飞 Run，不重复触发` };
  }
  if (issue.handoff_comment_present === false) {
    return { action: "assign", reason: `已指派 ${DELIVERY_LEAD_NAME} 但无交接评论记录，补发交接评论唤醒收口 Run` };
  }
  if (issue.handoff_comment_present !== true) {
    return { action: "noop", reason: `已指派 ${DELIVERY_LEAD_NAME}（交接评论状态未知，保守不重复触发）` };
  }
  if (issue.pending_present !== true) {
    return { action: "noop", reason: `已指派 ${DELIVERY_LEAD_NAME}，未发现 finalize.pending，不自动重试` };
  }
  if (issue.retry_comment_present === true) {
    return { action: "noop", reason: `已指派 ${DELIVERY_LEAD_NAME}，本 finalize.pending 已自动重试一次，等待人工处理` };
  }
  return { action: "retry", reason: `交接 Run 已结束但 finalize.pending 仍在，自动重试一次唤醒 ${DELIVERY_LEAD_NAME}` };
}

function log(msg: string): void { logLine(msg); }

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") { out["dry-run"] = "true"; continue; }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { out[key] = next; i++; }
    }
  }
  return out;
}

/** 工作区内唯一 Delivery Lead（缺失/歧义 → UNKNOWN，不猜）。 */
export function resolveDeliveryLeadId(client: Pick<MulticaClient, "listAgents">, name = DELIVERY_LEAD_NAME): string {
  const hits = client.listAgents().filter((a) => a.name === name && a.id);
  if (hits.length !== 1) {
    throw new UnknownError(`${name} 未在工作区唯一登记（匹配数=${hits.length}）——无法确定性交接`);
  }
  return String(hits[0].id);
}

function hasCommentMarker(comments: CommentRecord[], marker: string): boolean {
  return comments.some((c) => typeof c.content === "string" && c.content.includes(marker));
}

/** 交接评论（幂等：已存在同标识评论则跳过）。existing 已读取时复用，避免重复拉取。 */
function ensureHandoffComment(
  client: Pick<MulticaClient, "listComments" | "addCommentContent">,
  issue: IssueRecord,
  handoffReason: string,
  existing?: CommentRecord[],
): boolean {
  const comments: CommentRecord[] = existing ?? client.listComments(String(issue.id));
  if (hasCommentMarker(comments, HANDOFF_COMMENT_MARKER)) {
    return false;
  }
  client.addCommentContent(
    String(issue.id),
    `${HANDOFF_COMMENT_MARKER}\n\n${handoffReason}。已指派 ${DELIVERY_LEAD_NAME}，由其在该 Issue 的项目 Run 内执行 finalize-delivery（Prepare → TFS Writeback → Complete）。`,
  );
  return true;
}

/** 重试评论（同一 pending 摘要只发一次；内容与交接评论标记区分，避免污染其判重）。 */
function addRetryComment(
  client: Pick<MulticaClient, "addCommentContent">,
  issue: IssueRecord,
  pendingHash: string,
  retryReason: string,
): void {
  client.addCommentContent(
    String(issue.id),
    `${retryCommentMarker(pendingHash)}\n\n${retryReason}。再次唤醒 ${DELIVERY_LEAD_NAME} 在该 Issue 的项目 Run 内执行 finalize-delivery；本 pending 仅自动重试一次，若再次失败请人工处理。`,
  );
}

/** Assignee==Lead 时的现场证据（在飞 Run / 交接与重试评论 / pending 摘要）。 */
interface LeadHeldEvidence {
  active_run_count: number;
  handoff_comment_present: boolean;
  retry_comment_present: boolean;
  pending_present: boolean;
  pending_hash?: string;
  comments: CommentRecord[];
}

function inspectLeadHeldIssue(
  client: Pick<HandoffClient, "listComments" | "listMetadata">,
  issue: IssueRecord,
  activeRunCount: number,
): LeadHeldEvidence {
  const comments = client.listComments(String(issue.id));
  const metadata = client.listMetadata(String(issue.id));
  const pendingRaw = metadata["finalize.pending"];
  const pendingPresent = typeof pendingRaw === "string" && pendingRaw.length > 0;
  const pendingHash = pendingPresent ? pendingDigest(pendingRaw) : undefined;
  return {
    active_run_count: activeRunCount,
    handoff_comment_present: hasCommentMarker(comments, HANDOFF_COMMENT_MARKER),
    retry_comment_present:
      pendingHash !== undefined && hasCommentMarker(comments, retryCommentMarker(pendingHash)),
    pending_present: pendingPresent,
    pending_hash: pendingHash,
    comments,
  };
}

/** 交接执行所需的 Multica 读写面（MulticaClient 直接满足；测试可注入假实现）。 */
export interface HandoffClient extends RunHealthClient {
  getIssue(issueKey: string): IssueRecord;
  listAgents(): Array<{ id?: string; name?: string }>;
  listComments(issueRef: string): CommentRecord[];
  listMetadata(issueId: string): Record<string, string>;
  addCommentContent(issueId: string, content: string): string;
  assignNoStart(issueId: string, agentId: string, what?: string): void;
  assignWithStart(issueId: string, agentId: string, what: string): void;
}

export interface HandoffResult {
  result: "PASS" | "NOOP" | "UNKNOWN";
  issue?: string;
  issue_id?: string;
  assignee_id?: string;
  previous_assignee_id?: string | null;
  reason?: string;
  code?: "run_health_unavailable" | "orphan_recovery_required";
  recovery_required?: boolean;
  dryRun?: boolean;
  would_assign?: boolean;
  would_retry?: boolean;
  active_runs?: number;
  handed_off?: boolean;
  retry?: boolean;
  run_started?: boolean;
  run_trigger?: "handoff_comment" | "handoff_retry_comment" | "assignment";
  comment_added?: boolean;
}

export type HandoffHealthGuard =
  | { action: "proceed" }
  | { action: "noop"; reason: string; active_runs: number }
  | {
    action: "unknown";
    reason: string;
    code: "run_health_unavailable" | "orphan_recovery_required";
    recovery_required?: true;
    active_runs?: number;
  };

function runIdentity(run: { run_id: string | null; attempt: number | null }): string | null {
  return run.run_id && run.attempt !== null ? `${run.run_id}#${run.attempt}` : null;
}

/** 所有评论/指派写入前的统一守卫；不支持 recent 不等于 recent 为空。 */
export function guardHandoffRunHealth(health: RunHealthProjection): HandoffHealthGuard {
  if (health.sources.runs.status !== "available" || health.active_runs === null) {
    return {
      action: "unknown", code: "run_health_unavailable",
      reason: "active Run 查询失败或结果不可信，禁止评论唤醒、重试与指派",
    };
  }
  const recent = health.sources.recent_terminal;
  if (recent.status === "unavailable" || recent.truncated === true ||
      (recent.status === "available" && health.recent_terminal_runs === null) ||
      (recent.status === "unsupported" && health.recent_terminal_runs !== null)) {
    return {
      action: "unknown", code: "run_health_unavailable",
      reason: "recent terminal 来源失败、截断或投影不一致，禁止普通交接",
      active_runs: health.active_runs.length,
    };
  }

  const observedRuns = [...health.active_runs, ...(health.recent_terminal_runs ?? [])];
  const recovered = new Set(
    observedRuns.filter(run => run.health === "recovered").map(runIdentity).filter((key): key is string => key !== null),
  );
  const hasUnrecoveredOrphan = observedRuns.some(run =>
    run.health === "orphaned" && !recovered.has(runIdentity(run) ?? ""));
  if (hasUnrecoveredOrphan) {
    return {
      action: "unknown", code: "orphan_recovery_required", recovery_required: true,
      reason: "存在平台确认且未恢复的 orphan Run，先走平台恢复，不自动重试或启动新 Owner",
      active_runs: health.active_runs.length,
    };
  }

  const activeCount = health.active_runs.length;
  if (activeCount > 0) {
    const needsReconciliation = health.active_runs.some(run =>
      run.health === "UNKNOWN" || run.health === "execution_unknown" || run.health === "recovered");
    return {
      action: "noop", active_runs: activeCount,
      reason: needsReconciliation
        ? `存在 ${activeCount} 个在飞 Run，健康 UNKNOWN/execution_unknown，需先对账，零写防重`
        : `存在 ${activeCount} 个在飞 Run，不重复触发评论、重试或指派`,
    };
  }
  return { action: "proceed" };
}

export type HandoffHealthReader = (client: RunHealthClient, issueId: string) => RunHealthProjection;

/** 交接主体（纯执行，不读写 stdout；main 负责输出）。 */
export function executeHandoff(
  client: HandoffClient,
  issueKey: string,
  dryRun = false,
  healthReader: HandoffHealthReader = readRunHealth,
): HandoffResult {
  const issue = client.getIssue(issueKey);
  const key = issue.identifier ?? String(issue.id);

  // 独立 Bug：收口由 pr-status-sync 直跑（无根仓依赖），此处硬性 NOOP——即使调用方误路由，
  // 也不会把 Bug 送给 Delivery Lead（需求类型不受影响）。
  if (isDirectBugDelivery(issue.metadata ?? {})) {
    return {
      result: "NOOP", issue: key, issue_id: issue.id,
      ...(issue.assignee_id ? { assignee_id: issue.assignee_id } : {}),
      reason: "独立 Bug Delivery 由 pr-status-sync 直跑收口（prepare → TFS Writeback → Complete），不交接 Delivery Lead",
    };
  }

  const previousAssignee = issue.assignee_id ?? null;
  const leadId = resolveDeliveryLeadId(client);
  const heldByLead = String(issue.assignee_id ?? "") === leadId;

  // direct Bug 与 Lead+blocked 保持既有零写 NOOP，不额外读取健康来源。
  if (heldByLead && issue.status === "blocked") {
    const plan = planFinalizeHandoff(issue, leadId);
    return { result: "NOOP", issue: key, assignee_id: leadId, reason: plan.reason };
  }

  // 统一守卫必须先于所有评论、retry 和指派写入；healthReader 仅用于离线事实测试。
  const health = healthReader(client, String(issue.id));
  const guard = guardHandoffRunHealth(health);
  if (guard.action !== "proceed") {
    return {
      result: guard.action === "noop" ? "NOOP" : "UNKNOWN",
      issue: key, issue_id: issue.id, assignee_id: leadId,
      previous_assignee_id: previousAssignee, reason: guard.reason,
      ...(guard.action === "unknown" ? { code: guard.code } : {}),
      ...(guard.action === "unknown" && guard.recovery_required ? { recovery_required: true } : {}),
      ...(guard.active_runs !== undefined ? { active_runs: guard.active_runs } : {}),
      ...(dryRun ? { dryRun: true } : {}),
    };
  }

  const evidence = heldByLead
    ? inspectLeadHeldIssue(client, issue, health.active_runs?.length ?? 0)
    : undefined;
  const comments = evidence?.comments ?? client.listComments(String(issue.id));
  const plan = planFinalizeHandoff(evidence ? { ...issue, ...evidence } : issue, leadId);

  if (plan.action === "noop") {
    return {
      result: "NOOP", issue: key, assignee_id: leadId, reason: plan.reason,
      active_runs: health.active_runs?.length ?? 0,
    };
  }

  if (dryRun) {
    return {
      result: "PASS", dryRun: true, would_assign: plan.action === "assign",
      would_retry: plan.action === "retry",
      issue: key, assignee_id: leadId, previous_assignee_id: previousAssignee, reason: plan.reason,
      ...(evidence ? { active_runs: evidence.active_run_count } : {}),
    };
  }

  if (plan.action === "retry") {
    const pendingHash = evidence?.pending_hash;
    if (!pendingHash) {
      // plan 只在 pending_present===true 时给 retry；此处为防御，不猜测标记。
      throw new UnknownError("重试判定缺少 finalize.pending 摘要——无法生成幂等重试标记");
    }
    addRetryComment(client, issue, pendingHash, plan.reason);
    return {
      result: "PASS", handed_off: true, retry: true, issue: key, issue_id: issue.id,
      assignee_id: leadId, previous_assignee_id: previousAssignee,
      run_started: true, run_trigger: "handoff_retry_comment",
      comment_added: true, reason: plan.reason,
    };
  }

  const commentAdded = ensureHandoffComment(client, issue, plan.reason, comments);
  // 单通道原则（2026-12-04 MULT-31 实证）：交接评论创建本身会唤醒 Delivery Lead 的项目
  // Issue Run；不带 --no-start 的指派会再启动一个 Run，第二个在 finalize 结束后才调度，
  // 只能空转且失去 squad leader 授权。故本次新建评论时指派只落归属；仅当评论已存在
  // （本次未产生新唤醒，如上次交接在评论后、指派前中断）才回落到指派启动。
  // 已指派 Lead 的分支（补发交接评论）归属已是事实，只发评论、不重复指派。
  if (commentAdded) {
    if (!heldByLead) {
      client.assignNoStart(String(issue.id), leadId, `Issue ${key} 交接 ${DELIVERY_LEAD_NAME}（归属落账，--no-start）`);
    }
  } else {
    client.assignWithStart(String(issue.id), leadId, `Issue ${key} 交接 ${DELIVERY_LEAD_NAME}（启动收口 Run）`);
  }

  return {
    result: "PASS", handed_off: true, issue: key, issue_id: issue.id,
    assignee_id: leadId, previous_assignee_id: previousAssignee,
    run_started: true, run_trigger: commentAdded ? "handoff_comment" : "assignment",
    comment_added: commentAdded, reason: plan.reason,
  };
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (!args.config || !args.issue) {
    process.stderr.write("用法: rondo delivery handoff --issue <KEY> --config <repo-registry.json> [--dry-run]\n");
    return 64;
  }
  const dryRun = args["dry-run"] === "true";

  try {
    const cfg = loadConfig<BaseRegistryConfig>(args.config);
    const client = new MulticaClient(cfg.runtime);
    const result = executeHandoff(client, args.issue, dryRun);

    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    if (result.result === "NOOP") {
      log(`handoff noop: ${String(result.issue)}（${String(result.reason)}）`);
    } else if (result.result === "UNKNOWN") {
      log(`handoff UNKNOWN: ${String(result.issue)}（${String(result.code ?? "run_health_unavailable")}；${String(result.reason)}）`);
    } else if (dryRun) {
      log(`handoff dry-run: ${String(result.issue)} → ${DELIVERY_LEAD_NAME}（${String(result.reason)}）`);
    } else {
      const trigger = result.run_trigger === "handoff_comment"
        ? "Run 由交接评论唤醒"
        : result.run_trigger === "handoff_retry_comment"
          ? "Run 由重试评论唤醒（本 pending 仅自动重试一次）"
          : "Run 由指派启动";
      log(`handoff: ${String(result.issue)} → ${DELIVERY_LEAD_NAME}（${trigger}；comment_added=${String(result.comment_added)}）`);
    }
    return result.result === "UNKNOWN" ? 3 : 0;
  } catch (exc) {
    if (exc instanceof UnknownError) {
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }, null, 2) + "\n");
      log(`UNKNOWN: ${exc.message}`);
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=delivery。参数解析沿用本仓命令行形态以保证契约等价。 */
export function registerDeliveryHandoff(group: Command): void {
  group
    .command("handoff")
    .description("收口交接：写前检查 Run Health，异常零写防重；本地守卫不替代平台原子启动")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      const code = await main(cmd.args);
      if (code !== 0) throw new ExitSignal(code);
    });
}
