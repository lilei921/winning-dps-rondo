// rondo delivery handoff 集成测试（mock-multica）：收口交接只做指派启动，不内联 finalize。
// 覆盖：dry-run 零副作用 / 真交接启动 Run + 幂等评论 / 复跑 NOOP 不重复评论 / Lead 缺失 UNKNOWN。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const MOCK_MULTICA = fileURLToPath(new URL("./mock-multica.cjs", import.meta.url));

function setup(t, { agents, issue, activeRuns, comments }) {
  const dir = mkdtempSync(join(tmpdir(), "rondo-delivery-handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  writeFileSync(statePath, JSON.stringify({
    agents_list: agents,
    issues: { [issue.identifier]: issue },
    ...(activeRuns ? { active_runs: activeRuns } : {}),
    ...(comments ? { comments } : {}),
  }));
  chmodSync(MOCK_MULTICA, 0o755);
  const config = join(dir, "sync-config.json");
  writeFileSync(config, JSON.stringify({ runtime: { multica_cli: MOCK_MULTICA, workspace_id: "ws-test" }, registry: {} }));
  return { dir, statePath, config };
}

function runHandoff(statePath, config, extra = [], extraEnv = {}) {
  const r = spawnSync(process.execPath, [CLI, "delivery", "handoff", "--issue", "MULT-21", "--config", config, ...extra], {
    encoding: "utf8",
    env: { ...process.env, MOCK_STATE: statePath, ...extraEnv },
  });
  assert.equal(r.error, undefined, r.error?.message);
  let body;
  try { body = JSON.parse(r.stdout); } catch { assert.fail("CLI 未输出 JSON: " + r.stdout + "\n" + r.stderr); }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  return { r, body, state, issue: state.issues["MULT-21"], comments: (state.comments || {})[state.issues["MULT-21"].id] || [] };
}

const LEAD = { id: "agent-lead", name: "Delivery Lead" };
const DEV = { id: "agent-dev", name: "Backend Engineer" };
const baseIssue = { id: "issue-1", identifier: "MULT-21", project_id: "p1", status: "in_review", assignee_id: DEV.id, metadata: { "finalize.pending": "{}" } };

test("dry-run：只报计划，不改 Assignee、不加评论", (t) => {
  const { statePath, config } = setup(t, { agents: [DEV, LEAD], issue: { ...baseIssue } });
  const { r, body, issue, comments } = runHandoff(statePath, config, ["--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(body.result, "PASS");
  assert.equal(body.dryRun, true);
  assert.equal(body.would_assign, true);
  assert.equal(body.assignee_id, LEAD.id);
  assert.equal(body.previous_assignee_id, DEV.id);
  assert.equal(issue.assignee_id, DEV.id, "dry-run 不得改 Assignee");
  assert.equal(comments.length, 0, "dry-run 不得加评论");
});

test("非 Lead + 已评论 + active Run：普通/dry-run 均 NOOP，禁止指派启动且状态逐字节不变", (t) => {
  const { statePath, config } = setup(t, {
    agents: [DEV, LEAD], issue: { ...baseIssue },
    activeRuns: [{ id: "run-active", status: "running", result: { output: "result-must-not-leak" } }],
    comments: { "issue-1": [{ id: "comment-seed", content: "【PR Status Sync】finalize 交接" }] },
  });
  const before = readFileSync(statePath, "utf8");

  const normal = runHandoff(statePath, config);
  assert.equal(normal.r.status, 0, normal.r.stderr);
  assert.equal(normal.body.result, "NOOP");
  assert.equal(normal.body.active_runs, 1);
  assert.match(normal.body.reason, /对账/);
  assert.doesNotMatch(normal.r.stdout, /result-must-not-leak/);
  assert.equal(readFileSync(statePath, "utf8"), before);

  const dry = runHandoff(statePath, config, ["--dry-run"]);
  assert.equal(dry.r.status, 0, dry.r.stderr);
  assert.equal(dry.body.result, "NOOP");
  assert.equal(dry.body.would_assign, undefined);
  assert.equal(dry.body.would_retry, undefined);
  assert.equal(readFileSync(statePath, "utf8"), before);
});

test("active Run 查询失败：UNKNOWN/exit 3，不评论、不指派且状态逐字节不变", (t) => {
  const { statePath, config } = setup(t, { agents: [DEV, LEAD], issue: { ...baseIssue } });
  const before = readFileSync(statePath, "utf8");
  const { r, body } = runHandoff(statePath, config, [], { MOCK_RUNS_READ_FAIL: "1" });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(body.result, "UNKNOWN");
  assert.equal(body.code, "run_health_unavailable");
  assert.doesNotMatch(r.stdout, /injected runs read failure/);
  assert.equal(readFileSync(statePath, "utf8"), before);
});

test("真交接：评论唤醒 + --no-start 落归属，复跑 NOOP 不重复评论", (t) => {
  const { statePath, config } = setup(t, { agents: [DEV, LEAD], issue: { ...baseIssue } });

  const first = runHandoff(statePath, config);
  assert.equal(first.r.status, 0, first.r.stderr);
  assert.equal(first.body.result, "PASS");
  assert.equal(first.body.handed_off, true);
  assert.equal(first.body.run_started, true);
  assert.equal(first.body.comment_added, true);
  assert.equal(first.body.previous_assignee_id, DEV.id);
  assert.equal(first.issue.assignee_id, LEAD.id);
  assert.equal(first.comments.length, 1, "应恰好 1 条交接评论");
  assert.ok(first.comments[0].content.includes("【PR Status Sync】finalize 交接"), first.comments[0].content);

  // 交接评论唤醒的 Run 已在飞（平台侧事实）；mock 需显式模拟，否则 v2 证据判定会把
  // "Run 已结束 ∧ pending 仍在"判成自动重试。
  const st = JSON.parse(readFileSync(statePath, "utf8"));
  st.active_runs = [{ id: "run-1", status: "running" }];
  writeFileSync(statePath, JSON.stringify(st));

  const second = runHandoff(statePath, config);
  assert.equal(second.r.status, 0, second.r.stderr);
  assert.equal(second.body.result, "NOOP");
  assert.equal(second.body.active_runs, 1);
  assert.equal(second.issue.assignee_id, LEAD.id);
  assert.equal(second.comments.length, 1, "复跑不得重复评论");
});

test("Lead 缺失：UNKNOWN（exit 3），零写入", (t) => {
  const { statePath, config } = setup(t, { agents: [DEV], issue: { ...baseIssue } });
  const { r, body, issue, comments } = runHandoff(statePath, config);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(body.result, "UNKNOWN");
  assert.match(body.reason, /Delivery Lead/);
  assert.equal(issue.assignee_id, DEV.id);
  assert.equal(comments.length, 0);
});

// --- handoff v2（2026-12-08）：已指派 Lead 时按现场证据判定，不再一律 NOOP ---

test("已指派 Lead 且在飞 Run：NOOP（不重复触发），零写入", (t) => {
  const leadIssue = { ...baseIssue, assignee_id: LEAD.id };
  const { statePath, config } = setup(t, {
    agents: [DEV, LEAD], issue: leadIssue, activeRuns: [{ id: "run-1", status: "running" }],
  });
  const { r, body, issue, comments } = runHandoff(statePath, config);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(body.result, "NOOP");
  assert.equal(body.active_runs, 1);
  assert.match(body.reason, /在飞 Run/);
  assert.equal(issue.assignee_id, LEAD.id);
  assert.equal(comments.length, 0, "NOOP 不得写评论");
});

test("已指派 Lead、Run 已结束但 pending 仍在：自动重试一次唤醒，复跑 NOOP", (t) => {
  const leadIssue = { ...baseIssue, assignee_id: LEAD.id };
  const { statePath, config } = setup(t, {
    agents: [DEV, LEAD], issue: leadIssue,
    comments: { "issue-1": [{ id: "comment-seed", content: "【PR Status Sync】finalize 交接" }] },
  });

  const first = runHandoff(statePath, config);
  assert.equal(first.r.status, 0, first.r.stderr);
  assert.equal(first.body.result, "PASS");
  assert.equal(first.body.retry, true);
  assert.equal(first.body.run_trigger, "handoff_retry_comment");
  assert.equal(first.comments.length, 2, "应在交接评论之外追加 1 条重试评论");
  assert.ok(first.comments[1].content.includes("【PR Status Sync】finalize 重试"), first.comments[1].content);

  const second = runHandoff(statePath, config);
  assert.equal(second.body.result, "NOOP", "同一 pending 只自动重试一次");
  assert.match(second.body.reason, /已自动重试一次/);
  assert.equal(second.comments.length, 2, "复跑不得重复评论");
});
