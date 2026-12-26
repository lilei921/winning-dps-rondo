import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyRunHealth,
  readRunHealth,
  type RunHealthClient,
  type RunHealthFacts,
} from "./run-health.js";

const UNSUPPORTED_SOURCES = {
  heartbeat: { status: "unsupported" },
  recent_terminal: { status: "unsupported" },
  messages: { status: "unsupported" },
} as const;

const NOW = "2026-12-24T02:00:00.000Z";

function healthFacts(overrides: Partial<RunHealthFacts> = {}): RunHealthFacts {
  return {
    active: true,
    run_id: "run-1",
    attempt: 2,
    now: NOW,
    heartbeat: { last_heartbeat_at: "2026-12-24T01:59:50.000Z", lost_after_seconds: 60 },
    tool_call: null,
    last_progress_at: "2026-12-24T01:59:55.000Z",
    idle_budget_seconds: 30,
    terminal: null,
    ...overrides,
  };
}

test("run health：active 查询成功且为空时返回空数组", () => {
  let runtimeReads = 0;
  const client: RunHealthClient = {
    listActiveIssueRuns: issueId => {
      assert.equal(issueId, "issue-1");
      return [];
    },
    listRuntimes: () => {
      runtimeReads += 1;
      return [];
    },
  };

  assert.deepEqual(readRunHealth(client, "issue-1"), {
    partial: false,
    sources: {
      runs: { status: "available" },
      runtimes: { status: "available" },
      ...UNSUPPORTED_SOURCES,
    },
    active_runs: [],
    recent_terminal_runs: null,
  });
  assert.equal(runtimeReads, 1);
});

test("run health：runs 失败时 active_runs=null，不能冒充空列表", () => {
  const client: RunHealthClient = {
    listActiveIssueRuns: () => { throw new Error("runs secret failure"); },
    listRuntimes: () => [{ id: "runtime-1", name: "builder", status: "online" }],
  };

  const projection = readRunHealth(client, "issue-1");
  assert.deepEqual(projection, {
    partial: true,
    sources: {
      runs: { status: "unavailable" },
      runtimes: { status: "available" },
      ...UNSUPPORTED_SOURCES,
    },
    active_runs: null,
    recent_terminal_runs: null,
  });
  assert.doesNotMatch(JSON.stringify(projection), /runs secret failure/);
});

test("run health：runtime 失败保留 Run 事实，health 与 usage_complete 不被推导", () => {
  const client: RunHealthClient = {
    listActiveIssueRuns: () => [{
      id: "run-1",
      issue_id: "issue-1",
      workspace_id: "workspace-1",
      runtime_id: "runtime-1",
      agent_id: "agent-1",
      kind: "issue",
      status: "completed",
      completed_at: "2026-12-24T01:00:00Z",
      result: { output: "must not leak" },
      usage: [{ input: 1, output: 2 }],
    }],
    listRuntimes: () => { throw new Error("runtime secret failure"); },
  };

  const projection = readRunHealth(client, "issue-1");
  assert.equal(projection.partial, true);
  assert.deepEqual(projection.sources, {
    runs: { status: "available" },
    runtimes: { status: "unavailable" },
    ...UNSUPPORTED_SOURCES,
  });
  assert.equal(projection.recent_terminal_runs, null);
  assert.equal(projection.active_runs?.length, 1);
  const run = projection.active_runs![0];
  assert.equal(run.run_id, "run-1");
  assert.equal(run.issue_id, "issue-1");
  assert.equal(run.status, "completed");
  assert.equal(run.completed_at, "2026-12-24T01:00:00Z");
  assert.equal(run.result_present, true);
  assert.equal(run.usage_reported, true);
  assert.equal(run.usage_complete, null);
  assert.equal(run.runtime_name, null);
  assert.equal(run.runtime_status, null);
  assert.equal(run.health, "UNKNOWN");
  assert.equal(run.health_reason, "heartbeat_unsupported");
  assert.equal(run.heartbeat_unavailable, true);
  assert.doesNotMatch(JSON.stringify(projection), /must not leak|runtime secret failure/);
});

test("run health：usage_reported 只表示字段存在，不推断数组非空或完整性", () => {
  for (const [usage, expected] of [[undefined, false], [null, false], [[], true], [{}, true]] as const) {
    const projection = readRunHealth({
      listActiveIssueRuns: () => [{ id: "run-usage", status: "running", usage }],
      listRuntimes: () => [],
    }, "issue-1");
    assert.equal(projection.active_runs?.[0]?.usage_reported, expected);
    assert.equal(projection.active_runs?.[0]?.usage_complete, null);
  }
});

test("run health：仅导出白名单，offline Runtime 不改变 Run health", () => {
  const run = {
    id: "run-sensitive",
    issue_id: "issue-1",
    workspace_id: "workspace-1",
    runtime_id: "runtime-offline",
    agent_id: "agent-1",
    kind: "issue",
    status: "running",
    dispatched_at: "2026-12-24T00:00:00Z",
    started_at: "2026-12-24T00:00:01Z",
    completed_at: undefined,
    created_at: "2026-12-24T00:00:00Z",
    attempt: 2,
    max_attempts: 3,
    error: { message: "raw error must not leak", token: "secret-token" },
    result: { output: "result output must not leak", tool_input: "tool input must not leak" },
    usage: [{ provider: "provider-secret-detail", input: 10 }],
    trigger_summary: "trigger summary must not leak",
    messages: [{ content: "message body must not leak" }],
    tool_calls: [{ input: "tool call must not leak" }],
  };
  const runtime = {
    id: "runtime-offline",
    name: "builder-offline",
    daemon_id: "daemon-1",
    provider: "local",
    status: "offline",
    credentials: "runtime credentials must not leak",
  };
  const client: RunHealthClient = {
    listActiveIssueRuns: () => [run],
    listRuntimes: () => [runtime],
  };

  const projection = readRunHealth(client, "issue-1");
  assert.equal(projection.partial, false);
  assert.deepEqual(projection.active_runs, [{
    run_id: "run-sensitive",
    issue_id: "issue-1",
    workspace_id: "workspace-1",
    runtime_id: "runtime-offline",
    agent_id: "agent-1",
    kind: "issue",
    status: "running",
    dispatched_at: "2026-12-24T00:00:00Z",
    started_at: "2026-12-24T00:00:01Z",
    completed_at: null,
    created_at: "2026-12-24T00:00:00Z",
    attempt: 2,
    max_attempts: 3,
    error_present: true,
    result_present: true,
    usage_reported: true,
    usage_complete: null,
    runtime_name: "builder-offline",
    daemon_id: "daemon-1",
    provider: "local",
    runtime_status: "offline",
    health: "UNKNOWN",
    health_reason: "heartbeat_unsupported",
    heartbeat_unavailable: true,
  }]);

  const serialized = JSON.stringify(projection);
  for (const sensitive of [
    "trigger summary", "raw error", "secret-token", "result output", "tool input",
    "message body", "tool call", "credentials", "provider-secret-detail",
  ]) {
    assert.doesNotMatch(serialized, new RegExp(sensitive));
  }
});

test("classifyRunHealth：规范化事实覆盖六态", () => {
  const cases: Array<[string, RunHealthFacts, ReturnType<typeof classifyRunHealth>]> = [
    ["healthy", healthFacts(), { health: "healthy", health_reason: "within_budget" }],
    ["command_running", healthFacts({
      tool_call: { started_at: "2026-12-24T01:59:00.000Z", command_budget_seconds: 120 },
    }), { health: "command_running", health_reason: "tool_call_in_progress" }],
    ["stalled", healthFacts({
      tool_call: { started_at: "2026-12-24T01:59:00.000Z", command_budget_seconds: 30 },
    }), { health: "stalled", health_reason: "progress_budget_exceeded" }],
    ["execution_unknown", healthFacts({
      heartbeat: { last_heartbeat_at: "2026-12-24T01:58:30.000Z", lost_after_seconds: 60 },
    }), { health: "execution_unknown", health_reason: "heartbeat_lost" }],
    ["orphaned", healthFacts({
      active: false,
      terminal: {
        kind: "orphaned", confirmed: true, has_valid_terminal: false,
        run_id: "run-1", attempt: 2, lease_verified: false,
      },
    }), { health: "orphaned", health_reason: "platform_orphaned" }],
    ["recovered", healthFacts({
      active: false,
      terminal: {
        kind: "recovered", confirmed: true, has_valid_terminal: true,
        run_id: "run-1", attempt: 2, lease_verified: true,
      },
    }), { health: "recovered", health_reason: "recovered_terminal" }],
  ];
  for (const [name, facts, expected] of cases) {
    assert.deepEqual(classifyRunHealth(facts), expected, name);
  }
});

test("classifyRunHealth：heartbeat 丢失只报 execution_unknown，长命令不能冒充 orphan", () => {
  const result = classifyRunHealth(healthFacts({
    heartbeat: { last_heartbeat_at: "2026-12-24T01:57:00.000Z", lost_after_seconds: 60 },
    tool_call: { started_at: "2026-12-24T01:00:00.000Z", command_budget_seconds: 7200 },
  }));
  assert.deepEqual(result, { health: "execution_unknown", health_reason: "heartbeat_lost" });
});

test("classifyRunHealth：completed、error/result 或 usage 不完整不能代替平台终态", () => {
  const noHeartbeat = healthFacts({ heartbeat: null });
  assert.equal(classifyRunHealth(noHeartbeat).health, "UNKNOWN");
  assert.equal(classifyRunHealth(healthFacts({
    terminal: {
      kind: "orphaned", confirmed: false, has_valid_terminal: false,
      run_id: "run-1", attempt: 2, lease_verified: false,
    },
  })).health, "UNKNOWN");
  assert.equal(classifyRunHealth(healthFacts({
    terminal: {
      kind: "orphaned", confirmed: true, has_valid_terminal: true,
      run_id: "run-1", attempt: 2, lease_verified: false,
    },
  })).health, "UNKNOWN");
});

test("classifyRunHealth：recovered 必须匹配 run/attempt 并经平台 lease 核验", () => {
  const terminal = {
    kind: "recovered", confirmed: true, has_valid_terminal: true,
    run_id: "run-1", attempt: 1, lease_verified: true,
  } as const;
  assert.equal(classifyRunHealth(healthFacts({ terminal })).health, "UNKNOWN");
  assert.equal(classifyRunHealth(healthFacts({
    terminal: { ...terminal, attempt: 2, lease_verified: false },
  })).health, "UNKNOWN");
  assert.equal(classifyRunHealth(healthFacts({
    terminal: { ...terminal, attempt: 2 },
  })).health, "recovered");
});

test("classifyRunHealth：缺失、非法、冲突或未来时间均 fail-closed", () => {
  const cases: RunHealthFacts[] = [
    healthFacts({ active: false }),
    healthFacts({ run_id: null }),
    healthFacts({ attempt: null }),
    healthFacts({ now: "not-a-time" }),
    healthFacts({ heartbeat: { last_heartbeat_at: "bad", lost_after_seconds: 60 } }),
    healthFacts({ heartbeat: { last_heartbeat_at: "2026-12-24T01:59:50.000Z", lost_after_seconds: 0 } }),
    healthFacts({ heartbeat: { last_heartbeat_at: "2026-12-24T02:00:01.000Z", lost_after_seconds: 60 } }),
    healthFacts({ last_progress_at: null }),
    healthFacts({ idle_budget_seconds: null }),
    healthFacts({ idle_budget_seconds: Number.NaN }),
    healthFacts({ last_progress_at: "2026-12-24T02:00:01.000Z" }),
    healthFacts({ tool_call: { started_at: "2026-12-24T01:59:50.000Z", command_budget_seconds: 0 } }),
  ];
  for (const facts of cases) assert.equal(classifyRunHealth(facts).health, "UNKNOWN");
});

test("classifyRunHealth：无工具调用时按独立空闲预算区分 healthy/stalled", () => {
  assert.equal(classifyRunHealth(healthFacts({
    last_progress_at: "2026-12-24T01:59:00.000Z", idle_budget_seconds: 30,
  })).health, "stalled");
  assert.equal(classifyRunHealth(healthFacts({
    last_progress_at: "2026-12-24T01:59:00.000Z", idle_budget_seconds: 120,
  })).health, "healthy");
});
