/**
 * 只读 Run Health 投影与纯分类器。
 *
 * 真实 Multica adapter 只读取 active runs 与 runtimes；尚未核实的 heartbeat、
 * recent terminal、messages 明确标记 unsupported。离线事实不得冒充平台能力，
 * 也不投影消息、错误、结果或工具正文。
 */

import type { IssueRunRecord, RuntimeRecord } from "./multica.js";

export type RunHealthSourceStatus = "available" | "unavailable" | "unsupported";

export interface RunHealthSource {
  status: RunHealthSourceStatus;
  /** 仅平台提供有界 recent 查询时有意义；true 表示结果可能被截断。 */
  truncated?: boolean;
}

export type RunHealth =
  | "healthy"
  | "command_running"
  | "stalled"
  | "execution_unknown"
  | "orphaned"
  | "recovered"
  | "UNKNOWN";

export type RunHealthReason =
  | "within_budget"
  | "tool_call_in_progress"
  | "progress_budget_exceeded"
  | "heartbeat_lost"
  | "platform_orphaned"
  | "recovered_terminal"
  | "heartbeat_unsupported"
  | "insufficient_facts"
  | "invalid_facts";

export interface RunHealthDecision {
  health: RunHealth;
  health_reason: RunHealthReason;
}

export interface RunHealthRun extends RunHealthDecision {
  run_id: string | null;
  issue_id: string | null;
  workspace_id: string | null;
  runtime_id: string | null;
  agent_id: string | null;
  kind: string | null;
  status: string | null;
  dispatched_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string | null;
  attempt: number | null;
  max_attempts: number | null;
  error_present: boolean;
  result_present: boolean;
  usage_reported: boolean;
  usage_complete: boolean | null;
  runtime_name: string | null;
  daemon_id: string | null;
  provider: string | null;
  runtime_status: string | null;
  heartbeat_unavailable: true;
}

export interface RunHealthProjection {
  partial: boolean;
  sources: {
    runs: RunHealthSource;
    runtimes: RunHealthSource;
    heartbeat: RunHealthSource;
    recent_terminal: RunHealthSource;
    messages: RunHealthSource;
  };
  /** 仅 runs 查询成功时为数组；失败时为 null，不能伪装成“无 active Run”。 */
  active_runs: RunHealthRun[] | null;
  /** 未经核实的有界查询保持 unsupported/null；不能本地切全量 runs 冒充。 */
  recent_terminal_runs: RunHealthRun[] | null;
}

/** Brief/status/handoff 共用的窄客户端接口，避免投影依赖完整 MulticaClient。 */
export interface RunHealthClient {
  listActiveIssueRuns(issueId: string): IssueRunRecord[];
  listRuntimes(): RuntimeRecord[];
}

/** 已审核适配器或离线 fixture 才能提供的规范化事实，不对应任何猜测的线上字段。 */
export interface RunHealthFacts {
  active: boolean;
  run_id: string | null;
  attempt: number | null;
  now: string;
  heartbeat: {
    last_heartbeat_at: string;
    lost_after_seconds: number;
  } | null;
  tool_call: {
    started_at: string;
    command_budget_seconds: number;
  } | null;
  last_progress_at: string | null;
  idle_budget_seconds: number | null;
  terminal: {
    kind: "orphaned" | "recovered";
    confirmed: boolean;
    has_valid_terminal: boolean;
    run_id: string;
    attempt: number;
    lease_verified: boolean;
  } | null;
}

function optionalString(value: string | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function optionalNumber(value: number | undefined): number | null {
  return typeof value === "number" ? value : null;
}

function decision(health: RunHealth, health_reason: RunHealthReason): RunHealthDecision {
  return { health, health_reason };
}

function validIdentity(runId: string | null, attempt: number | null): boolean {
  return typeof runId === "string" && runId.length > 0 &&
    typeof attempt === "number" && Number.isInteger(attempt) && attempt > 0;
}

function validBudget(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function elapsedSeconds(nowMs: number, timestamp: string): number | null {
  const thenMs = Date.parse(timestamp);
  if (!Number.isFinite(thenMs)) return null;
  const elapsed = (nowMs - thenMs) / 1000;
  return elapsed >= 0 ? elapsed : null;
}

/** 纯六态分类；completed/result/error/usage 与 Runtime offline 均不是终态证据。 */
export function classifyRunHealth(facts: RunHealthFacts): RunHealthDecision {
  const nowMs = Date.parse(facts.now);
  if (!Number.isFinite(nowMs)) return decision("UNKNOWN", "invalid_facts");

  if (facts.terminal) {
    const terminal = facts.terminal;
    if (!validIdentity(facts.run_id, facts.attempt) ||
        terminal.run_id !== facts.run_id || terminal.attempt !== facts.attempt) {
      return decision("UNKNOWN", "invalid_facts");
    }
    if (terminal.kind === "recovered") {
      return terminal.confirmed && terminal.has_valid_terminal && terminal.lease_verified
        ? decision("recovered", "recovered_terminal")
        : decision("UNKNOWN", "insufficient_facts");
    }
    return terminal.confirmed && !terminal.has_valid_terminal
      ? decision("orphaned", "platform_orphaned")
      : decision("UNKNOWN", "insufficient_facts");
  }

  if (!facts.active) return decision("UNKNOWN", "insufficient_facts");
  if (!validIdentity(facts.run_id, facts.attempt) || !facts.heartbeat) {
    return decision("UNKNOWN", "insufficient_facts");
  }
  if (!validBudget(facts.heartbeat.lost_after_seconds)) {
    return decision("UNKNOWN", "invalid_facts");
  }
  const heartbeatAge = elapsedSeconds(nowMs, facts.heartbeat.last_heartbeat_at);
  if (heartbeatAge === null) return decision("UNKNOWN", "invalid_facts");
  if (heartbeatAge > facts.heartbeat.lost_after_seconds) {
    return decision("execution_unknown", "heartbeat_lost");
  }

  if (facts.tool_call) {
    if (!validBudget(facts.tool_call.command_budget_seconds)) {
      return decision("UNKNOWN", "invalid_facts");
    }
    const commandAge = elapsedSeconds(nowMs, facts.tool_call.started_at);
    if (commandAge === null) return decision("UNKNOWN", "invalid_facts");
    return commandAge > facts.tool_call.command_budget_seconds
      ? decision("stalled", "progress_budget_exceeded")
      : decision("command_running", "tool_call_in_progress");
  }

  if (facts.last_progress_at === null || facts.idle_budget_seconds === null) {
    return decision("UNKNOWN", "insufficient_facts");
  }
  if (!validBudget(facts.idle_budget_seconds)) return decision("UNKNOWN", "invalid_facts");
  const progressAge = elapsedSeconds(nowMs, facts.last_progress_at);
  if (progressAge === null) return decision("UNKNOWN", "invalid_facts");
  return progressAge > facts.idle_budget_seconds
    ? decision("stalled", "progress_budget_exceeded")
    : decision("healthy", "within_budget");
}

function projectRun(run: IssueRunRecord, runtime: RuntimeRecord | undefined): RunHealthRun {
  return {
    run_id: optionalString(run.id),
    issue_id: optionalString(run.issue_id),
    workspace_id: optionalString(run.workspace_id),
    runtime_id: optionalString(run.runtime_id),
    agent_id: optionalString(run.agent_id),
    kind: optionalString(run.kind),
    status: optionalString(run.status),
    dispatched_at: optionalString(run.dispatched_at),
    started_at: optionalString(run.started_at),
    completed_at: optionalString(run.completed_at),
    created_at: optionalString(run.created_at),
    attempt: optionalNumber(run.attempt),
    max_attempts: optionalNumber(run.max_attempts),
    error_present: run.error !== undefined && run.error !== null,
    result_present: run.result !== undefined && run.result !== null,
    usage_reported: run.usage !== undefined && run.usage !== null,
    usage_complete: null,
    runtime_name: optionalString(runtime?.name),
    daemon_id: optionalString(runtime?.daemon_id),
    provider: optionalString(runtime?.provider),
    runtime_status: optionalString(runtime?.status),
    health: "UNKNOWN",
    health_reason: "heartbeat_unsupported",
    heartbeat_unavailable: true,
  };
}

/** 读取 active runs，并以 Runtime 列表补充独立事实；任一来源失败均不抛出。 */
export function readRunHealth(client: RunHealthClient, issueId: string): RunHealthProjection {
  let runs: IssueRunRecord[] | null = null;
  let runsStatus: RunHealthSourceStatus = "available";
  try {
    runs = client.listActiveIssueRuns(issueId);
  } catch {
    runsStatus = "unavailable";
  }

  let runtimes: RuntimeRecord[] | null = null;
  let runtimesStatus: RunHealthSourceStatus = "available";
  try {
    runtimes = client.listRuntimes();
  } catch {
    runtimesStatus = "unavailable";
  }

  const runtimesById = new Map<string, RuntimeRecord>();
  for (const runtime of runtimes ?? []) {
    if (typeof runtime.id === "string") runtimesById.set(runtime.id, runtime);
  }

  return {
    partial: runsStatus === "unavailable" || runtimesStatus === "unavailable",
    sources: {
      runs: { status: runsStatus },
      runtimes: { status: runtimesStatus },
      heartbeat: { status: "unsupported" },
      recent_terminal: { status: "unsupported" },
      messages: { status: "unsupported" },
    },
    active_runs: runs === null
      ? null
      : runs.map(run => projectRun(run, run.runtime_id === undefined ? undefined : runtimesById.get(run.runtime_id))),
    recent_terminal_runs: null,
  };
}
