import test from "node:test";
import assert from "node:assert/strict";

import {
  DELIVERY_LEAD_NAME,
  executeHandoff,
  guardHandoffRunHealth,
  HANDOFF_COMMENT_MARKER,
  pendingDigest,
  planFinalizeHandoff,
  resolveDeliveryLeadId,
  retryCommentMarker,
  type HandoffClient,
} from "./handoff.js";
import { UnknownError } from "../../cli/errors.js";
import type { CommentRecord, IssueRecord, MulticaClient } from "../../clients/multica.js";
import type {
  RunHealth,
  RunHealthProjection,
  RunHealthRun,
  RunHealthSourceStatus,
} from "../../clients/run-health.js";

test("planFinalizeHandoff：其他 Assignee → 交接指派", () => {
  const p = planFinalizeHandoff({ status: "in_review", assignee_id: "dev-1" }, "lead-1");
  assert.equal(p.action, "assign");
  assert.match(p.reason, /finalize-delivery/);
});

test("planFinalizeHandoff：done 残留 pending → 仍交接（清理 pending）", () => {
  const p = planFinalizeHandoff({ status: "done", assignee_id: null }, "lead-1");
  assert.equal(p.action, "assign");
  assert.match(p.reason, /finalize\.pending/);
});

// --- Assignee==Delivery Lead：v2 证据化判定（2026-12-08） ---

test("planFinalizeHandoff：已指派 Lead 但未提供现场证据 → 保守 NOOP", () => {
  const p = planFinalizeHandoff({ status: "in_review", assignee_id: "lead-1" }, "lead-1");
  assert.equal(p.action, "noop");
  assert.match(p.reason, /已指派/);
});

test("planFinalizeHandoff：Lead ∧ Issue blocked → NOOP（等待人工，不自动重触发）", () => {
  const p = planFinalizeHandoff(
    { status: "blocked", assignee_id: "lead-1", active_run_count: 3 }, "lead-1");
  assert.equal(p.action, "noop");
  assert.match(p.reason, /blocked/);
});

test("planFinalizeHandoff：Lead ∧ 有在飞 Run → NOOP（证据化替代猜测）", () => {
  const p = planFinalizeHandoff(
    { status: "in_review", assignee_id: "lead-1", active_run_count: 1 }, "lead-1");
  assert.equal(p.action, "noop");
  assert.match(p.reason, /在飞/);
});

test("planFinalizeHandoff：Lead ∧ 无在飞 Run ∧ 无交接评论 → assign（补发评论唤醒）", () => {
  const p = planFinalizeHandoff({
    status: "in_review", assignee_id: "lead-1",
    active_run_count: 0, handoff_comment_present: false, pending_present: true,
  }, "lead-1");
  assert.equal(p.action, "assign");
  assert.match(p.reason, /补发/);
});

test("planFinalizeHandoff：Lead ∧ 无在飞 Run ∧ 交接评论在 ∧ pending 在 ∧ 未重试 → retry", () => {
  const p = planFinalizeHandoff({
    status: "in_review", assignee_id: "lead-1",
    active_run_count: 0, handoff_comment_present: true, pending_present: true, retry_comment_present: false,
  }, "lead-1");
  assert.equal(p.action, "retry");
  assert.match(p.reason, /重试/);
});

test("planFinalizeHandoff：Lead ∧ 本 pending 已重试 → NOOP（一次性上限）", () => {
  const p = planFinalizeHandoff({
    status: "in_review", assignee_id: "lead-1",
    active_run_count: 0, handoff_comment_present: true, pending_present: true, retry_comment_present: true,
  }, "lead-1");
  assert.equal(p.action, "noop");
  assert.match(p.reason, /已自动重试一次/);
});

test("planFinalizeHandoff：Lead ∧ 无 finalize.pending → NOOP（不盲目重试）", () => {
  const p = planFinalizeHandoff({
    status: "in_review", assignee_id: "lead-1",
    active_run_count: 0, handoff_comment_present: true, pending_present: false,
  }, "lead-1");
  assert.equal(p.action, "noop");
  assert.match(p.reason, /finalize\.pending/);
});

test("resolveDeliveryLeadId：唯一同名 Agent → ID", () => {
  const client = {
    listAgents: () => [
      { id: "agent-other", name: "Backend Engineer" },
      { id: "agent-lead", name: DELIVERY_LEAD_NAME },
    ],
  } as unknown as Pick<MulticaClient, "listAgents">;
  assert.equal(resolveDeliveryLeadId(client), "agent-lead");
});

test("resolveDeliveryLeadId：缺失/歧义 → UnknownError（不猜）", () => {
  const none = { listAgents: () => [{ id: "a", name: "Backend Engineer" }] } as unknown as Pick<MulticaClient, "listAgents">;
  assert.throws(() => resolveDeliveryLeadId(none), UnknownError);
  const dup = {
    listAgents: () => [
      { id: "a", name: DELIVERY_LEAD_NAME },
      { id: "b", name: DELIVERY_LEAD_NAME },
    ],
  } as unknown as Pick<MulticaClient, "listAgents">;
  assert.throws(() => resolveDeliveryLeadId(dup), UnknownError);
});

const PENDING_RAW = JSON.stringify({ event_keys: ["MULT-41#4300#completed"] });

function healthRun(health: RunHealth, overrides: Partial<RunHealthRun> = {}): RunHealthRun {
  return {
    run_id: "run-1", issue_id: "issue-1", workspace_id: null, runtime_id: null,
    agent_id: null, kind: null, status: "running", dispatched_at: null, started_at: null,
    completed_at: null, created_at: null, attempt: 1, max_attempts: null,
    error_present: false, result_present: false, usage_reported: false, usage_complete: null,
    runtime_name: null, daemon_id: null, provider: null, runtime_status: null,
    health, health_reason: health === "UNKNOWN" ? "heartbeat_unsupported" : "within_budget",
    heartbeat_unavailable: true,
    ...overrides,
  };
}

function healthProjection(options: {
  active?: RunHealthRun[] | null;
  recent?: RunHealthRun[] | null;
  runsStatus?: RunHealthSourceStatus;
  recentStatus?: RunHealthSourceStatus;
  recentTruncated?: boolean;
} = {}): RunHealthProjection {
  const active = options.active === undefined ? [] : options.active;
  const recent = options.recent === undefined ? null : options.recent;
  return {
    partial: options.runsStatus === "unavailable" || options.recentStatus === "unavailable",
    sources: {
      runs: { status: options.runsStatus ?? "available" },
      runtimes: { status: "available" },
      heartbeat: { status: "unsupported" },
      recent_terminal: {
        status: options.recentStatus ?? "unsupported",
        ...(options.recentTruncated !== undefined ? { truncated: options.recentTruncated } : {}),
      },
      messages: { status: "unsupported" },
    },
    active_runs: active,
    recent_terminal_runs: recent,
  };
}

/** 假客户端：记录写调用顺序，用于钉死「评论单通道触发」回归（2026-12-04 MULT-31）。 */
function fakeClient(
  issue: IssueRecord,
  comments: CommentRecord[] = [],
  opts: {
    activeRuns?: Array<{ id?: string; status?: string }>;
    metadata?: Record<string, string>;
    runsReadError?: boolean;
  } = {},
): { client: HandoffClient; calls: string[] } {
  const calls: string[] = [];
  const list = [...comments];
  const client: HandoffClient = {
    getIssue: () => issue,
    listAgents: () => [
      { id: "squad-1", name: "Delivery Squad" },
      { id: "lead-1", name: DELIVERY_LEAD_NAME },
    ],
    listComments: () => list,
    listMetadata: () => opts.metadata ?? {},
    listActiveIssueRuns: () => {
      if (opts.runsReadError) throw new Error("runs read failed");
      return opts.activeRuns ?? [];
    },
    listRuntimes: () => [],
    addCommentContent: (_issueId, content) => {
      calls.push("comment");
      list.push({ id: `c-${list.length + 1}`, content });
      return `c-${list.length}`;
    },
    assignNoStart: (_issueId, agentId) => { calls.push(`assignNoStart:${agentId}`); },
    assignWithStart: (_issueId, agentId) => { calls.push(`assignWithStart:${agentId}`); },
  };
  return { client, calls };
}

// --- 非 Lead 持有：单通道交接（既有行为） ---

test("executeHandoff：新建交接评论 → 指派只落归属（--no-start），评论先于指派且不双发 Run", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-31", status: "in_review", assignee_id: "squad-1" };
  const { client, calls } = fakeClient(issue);

  const out = executeHandoff(client, "MULT-31");

  assert.deepEqual(calls, ["comment", "assignNoStart:lead-1"], "评论唤醒 Run，指派不得带启动信号");
  assert.equal(out.result, "PASS");
  assert.equal(out.comment_added, true);
  assert.equal(out.run_trigger, "handoff_comment");
});

test("executeHandoff：交接评论已存在（本次无新唤醒）→ 回落指派启动，保证收口 Run 存在", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-31", status: "in_review", assignee_id: "squad-1" };
  const { client, calls } = fakeClient(issue, [{ id: "c-old", content: `${HANDOFF_COMMENT_MARKER}\n\n历史交接` }]);

  const out = executeHandoff(client, "MULT-31");

  assert.deepEqual(calls, ["assignWithStart:lead-1"]);
  assert.equal(out.comment_added, false);
  assert.equal(out.run_trigger, "assignment");
});

test("executeHandoff：非 Lead + 已评论 + active Run → NOOP，禁止回落 assignWithStart", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-31", status: "in_review", assignee_id: "squad-1" };
  const { client, calls } = fakeClient(
    issue,
    [{ id: "c-old", content: `${HANDOFF_COMMENT_MARKER}\n\n历史交接` }],
    { activeRuns: [{ id: "r-active", status: "running" }] },
  );

  const out = executeHandoff(client, "MULT-31");

  assert.equal(out.result, "NOOP");
  assert.equal(out.active_runs, 1);
  assert.match(String(out.reason), /对账/);
  assert.deepEqual(calls, []);
});

test("executeHandoff：active 健康分类均不启动第二 Owner", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-31", status: "in_review", assignee_id: "squad-1" };
  for (const health of ["healthy", "command_running", "stalled", "execution_unknown", "UNKNOWN"] as const) {
    const { client, calls } = fakeClient(
      issue, [{ id: "c-old", content: `${HANDOFF_COMMENT_MARKER}\n\n历史交接` }]);
    const out = executeHandoff(client, "MULT-31", false, () => healthProjection({
      active: [healthRun(health)], recent: [], recentStatus: "available",
    }));
    assert.equal(out.result, "NOOP", health);
    assert.deepEqual(calls, [], health);
  }
});

test("executeHandoff：active 查询失败 → UNKNOWN 零写，dry-run 也不伪报计划", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-31", status: "in_review", assignee_id: "squad-1" };
  const { client, calls } = fakeClient(issue, [], { runsReadError: true });

  const out = executeHandoff(client, "MULT-31", true);

  assert.equal(out.result, "UNKNOWN");
  assert.equal(out.code, "run_health_unavailable");
  assert.equal(out.dryRun, true);
  assert.equal(out.would_assign, undefined);
  assert.equal(out.would_retry, undefined);
  assert.deepEqual(calls, []);
});

test("guardHandoffRunHealth：recent 来源失败、截断或投影不一致均拒绝普通交接", () => {
  for (const projection of [
    healthProjection({ recentStatus: "unavailable" }),
    healthProjection({ recent: [], recentStatus: "available", recentTruncated: true }),
    healthProjection({ recent: null, recentStatus: "available" }),
    healthProjection({ recent: [], recentStatus: "unsupported" }),
  ]) {
    const guard = guardHandoffRunHealth(projection);
    assert.equal(guard.action, "unknown");
    assert.equal(guard.action === "unknown" ? guard.code : null, "run_health_unavailable");
  }
});

test("guardHandoffRunHealth：active orphan 同样走恢复出口，不当作普通活跃 Owner", () => {
  const guard = guardHandoffRunHealth(healthProjection({
    active: [healthRun("orphaned", { status: "orphaned" })], recent: [], recentStatus: "available",
  }));
  assert.equal(guard.action, "unknown");
  assert.equal(guard.action === "unknown" ? guard.code : null, "orphan_recovery_required");
});

// --- Lead 持有：v2 证据化判定（2026-12-08） ---

test("executeHandoff：Lead 持有 ∧ Issue blocked → NOOP，零写入（等待人工）", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-41", status: "blocked", assignee_id: "lead-1" };
  const { client, calls } = fakeClient(issue, [], { activeRuns: [{ id: "r-1", status: "running" }] });

  const out = executeHandoff(client, "MULT-41");

  assert.equal(out.result, "NOOP");
  assert.match(String(out.reason), /blocked/);
  assert.deepEqual(calls, []);
});

test("executeHandoff：Lead 持有 ∧ 有在飞 Run → NOOP，零写入", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-41", status: "in_review", assignee_id: "lead-1" };
  const { client, calls } = fakeClient(issue, [], { activeRuns: [{ id: "r-1", status: "running" }] });

  const out = executeHandoff(client, "MULT-41");

  assert.equal(out.result, "NOOP");
  assert.match(String(out.reason), /在飞/);
  assert.deepEqual(calls, []);
});

test("executeHandoff：Lead 持有 ∧ 从未产生交接评论 → 只补发评论唤醒，不重复指派", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-41", status: "in_review", assignee_id: "lead-1" };
  const { client, calls } = fakeClient(issue, [], { metadata: { "finalize.pending": PENDING_RAW } });

  const out = executeHandoff(client, "MULT-41");

  assert.deepEqual(calls, ["comment"], "归属已是 Lead，评论即唤醒，不得再指派");
  assert.equal(out.run_trigger, "handoff_comment");
  assert.equal(out.comment_added, true);
});

test("executeHandoff：Lead 持有 ∧ Run 已结束 ∧ pending 仍在 → 发带 pending 摘要的重试评论", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-41", status: "in_review", assignee_id: "lead-1" };
  const { client, calls } = fakeClient(
    issue,
    [{ id: "c-old", content: `${HANDOFF_COMMENT_MARKER}\n\n历史交接` }],
    { metadata: { "finalize.pending": PENDING_RAW } },
  );

  const out = executeHandoff(client, "MULT-41");

  assert.deepEqual(calls, ["comment"]);
  assert.equal(out.result, "PASS");
  assert.equal(out.retry, true);
  assert.equal(out.run_trigger, "handoff_retry_comment");
});

test("executeHandoff：recent orphan + pending → 专用 UNKNOWN，禁止 retry 与所有写入", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-41", status: "in_review", assignee_id: "lead-1" };
  const { client, calls } = fakeClient(
    issue,
    [{ id: "c-old", content: `${HANDOFF_COMMENT_MARKER}\n\n历史交接` }],
    { metadata: { "finalize.pending": PENDING_RAW } },
  );

  const out = executeHandoff(client, "MULT-41", false, () => healthProjection({
    recent: [healthRun("orphaned", { status: "orphaned" })], recentStatus: "available",
  }));

  assert.equal(out.result, "UNKNOWN");
  assert.equal(out.code, "orphan_recovery_required");
  assert.equal(out.recovery_required, true);
  assert.deepEqual(calls, []);
});

test("guardHandoffRunHealth：同 run/attempt 已 recovered 的 orphan 不重复拦截", () => {
  const orphan = healthRun("orphaned", { run_id: "run-1", attempt: 2 });
  const recovered = healthRun("recovered", { run_id: "run-1", attempt: 2 });
  assert.deepEqual(
    guardHandoffRunHealth(healthProjection({ recent: [orphan, recovered], recentStatus: "available" })),
    { action: "proceed" },
  );
  const oldRecovery = healthRun("recovered", { run_id: "run-1", attempt: 1 });
  assert.equal(
    guardHandoffRunHealth(healthProjection({ recent: [orphan, oldRecovery], recentStatus: "available" })).action,
    "unknown",
  );
});

test("executeHandoff：同一 pending 已自动重试过 → NOOP，零写入（一次性上限）", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-41", status: "in_review", assignee_id: "lead-1" };
  const retry = retryCommentMarker(pendingDigest(PENDING_RAW));
  const { client, calls } = fakeClient(
    issue,
    [
      { id: "c-old", content: `${HANDOFF_COMMENT_MARKER}\n\n历史交接` },
      { id: "c-retry", content: `${retry}\n\n上次重试` },
    ],
    { metadata: { "finalize.pending": PENDING_RAW } },
  );

  const out = executeHandoff(client, "MULT-41");

  assert.equal(out.result, "NOOP");
  assert.match(String(out.reason), /已自动重试一次/);
  assert.deepEqual(calls, []);
});

test("executeHandoff：Lead 持有但无 finalize.pending → NOOP，零写入（不盲目重试）", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-41", status: "in_review", assignee_id: "lead-1" };
  const { client, calls } = fakeClient(
    issue, [{ id: "c-old", content: `${HANDOFF_COMMENT_MARKER}\n\n历史交接` }]);

  const out = executeHandoff(client, "MULT-41");

  assert.equal(out.result, "NOOP");
  assert.match(String(out.reason), /finalize\.pending/);
  assert.deepEqual(calls, []);
});

test("executeHandoff：dry-run 只出计划，不评论不指派", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-31", status: "in_review", assignee_id: "squad-1" };
  const { client, calls } = fakeClient(issue);

  const out = executeHandoff(client, "MULT-31", true);

  assert.equal(out.dryRun, true);
  assert.deepEqual(calls, []);
});

// --- 独立 Bug Delivery：硬性 NOOP（2026-12-09） ---

test("executeHandoff：独立 Bug Delivery → NOOP，零写入（由 pr-status-sync 直跑收口，不交接 Lead）", () => {
  const issue: IssueRecord = {
    id: "issue-1", identifier: "MULT-42", status: "in_review", assignee_id: "bug-agent-1",
    metadata: { "tfs.type": "Bug", "bug.delivery": "[]" },
  };
  const { client, calls } = fakeClient(issue);

  const out = executeHandoff(client, "MULT-42");

  assert.equal(out.result, "NOOP");
  assert.match(String(out.reason), /Bug/);
  assert.equal(out.assignee_id, "bug-agent-1");
  assert.deepEqual(calls, [], "不得评论、不得改派");
});

test("executeHandoff：带 analysis.change_ref 的 Bug 不属于独立 Bug 交付 → 需求路径照旧交接", () => {
  const issue: IssueRecord = {
    id: "issue-1", identifier: "MULT-43", status: "in_review", assignee_id: "squad-1",
    metadata: { "tfs.type": "Bug", "bug.delivery": "[]", "analysis.change_ref": "fix-bug-43" },
  };
  const { client, calls } = fakeClient(issue);

  const out = executeHandoff(client, "MULT-43");

  assert.equal(out.result, "PASS");
  assert.deepEqual(calls, ["comment", "assignNoStart:lead-1"], "非独立 Bug 走既有单通道交接");
});

test("executeHandoff：Lead 持有 ∧ 可重试的 dry-run → 报告 would_retry，零写入", () => {
  const issue: IssueRecord = { id: "issue-1", identifier: "MULT-41", status: "in_review", assignee_id: "lead-1" };
  const { client, calls } = fakeClient(
    issue,
    [{ id: "c-old", content: `${HANDOFF_COMMENT_MARKER}\n\n历史交接` }],
    { metadata: { "finalize.pending": PENDING_RAW } },
  );

  const out = executeHandoff(client, "MULT-41", true);

  assert.equal(out.dryRun, true);
  assert.equal(out.would_retry, true);
  assert.equal(out.would_assign, false);
  assert.deepEqual(calls, []);
});
