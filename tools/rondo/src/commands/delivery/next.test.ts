import test from "node:test";
import assert from "node:assert/strict";

import { DELIVERY_NEXT_ACTIONS, DELIVERY_NEXT_HELP, compactDeliveryNextPayload, planDeliveryNext } from "./next.js";
import { UnknownError } from "../../cli/errors.js";

const CFG = "/abs/delivery/repo-registry.json";
const KEY = "MULT-9";

function plan(status: string, metadata: Record<string, string | undefined> = {}) {
  return planDeliveryNext({ issueKey: KEY, status, metadata, configPath: CFG });
}

test("analysis_review 无 human_approval → wait_human，无 next_command", () => {
  const p = plan("analysis_review", { "analysis.gate.result": "PASS", "analysis.source": "{}" });
  assert.equal(p.action, "wait_human");
  assert.equal(p.blocked_by.includes("analysis.human_approval"), true);
  assert.equal(p.next_command, undefined);
  assert.equal(DELIVERY_NEXT_ACTIONS.includes(p.action), true);
});

test("analysis_review 有批准无合并 → merge_approved + next_command", () => {
  const p = plan("analysis_review", {
    "analysis.gate.result": "PASS",
    "analysis.human_approval": JSON.stringify({ comment_ref: "c1" }),
  });
  assert.equal(p.action, "merge_approved");
  assert.match(p.next_command ?? "", /rondo analysis merge-approved --config "\/abs\/delivery\/repo-registry\.json" --issue MULT-9/);
});

test("analysis_review 批准+已合并无派发 → dispatch_dev（含 change_ref/comment_ref）", () => {
  const p = plan("analysis_review", {
    "analysis.gate.result": "PASS",
    "analysis.human_approval": JSON.stringify({ comment_ref: "c1" }),
    "analysis.master_merge": "{}",
    "analysis.change_ref": "add-feature",
  });
  assert.equal(p.action, "dispatch_dev");
  assert.match(p.next_command ?? "", /rondo dev materialize/);
  assert.match(p.next_command ?? "", /--change-ref add-feature/);
  assert.match(p.next_command ?? "", /--approved-comment-ref c1/);
});

test("analysis_review 有 active 派发 → noop", () => {
  const p = plan("analysis_review", {
    "analysis.gate.result": "PASS",
    "analysis.human_approval": "{}",
    "analysis.master_merge": "{}",
    "dev.dispatch": JSON.stringify([{ active: true }, { active: false }]),
  });
  assert.equal(p.action, "noop");
  assert.equal(p.state_summary.active_dispatches, 1);
});

test("pr.abandoned → wait_human（人工决策）", () => {
  const p = plan("blocked", { "pr.abandoned": JSON.stringify([{ repo_key: "r", pr_id: 1, event_key: "e", detected_at: "t" }]) });
  assert.equal(p.action, "wait_human");
  assert.deepEqual(p.blocked_by, ["pr.abandoned"]);
});

test("finalize.pending → finalize（含 done 残留）", () => {
  const p = plan("in_review", { "finalize.pending": "{}" });
  assert.equal(p.action, "finalize");
  assert.match(p.next_command ?? "", /rondo delivery finalize .* --phase all/);
  const d = plan("done", { "finalize.pending": "{}" });
  assert.equal(d.action, "finalize");
  const clean = plan("done", {});
  assert.equal(clean.action, "noop");
});

test("open_decisions_pending / blocked → wait_human", () => {
  const a = plan("blocked", { "analysis.open_decisions_pending": "hash" });
  assert.equal(a.action, "wait_human");
  assert.deepEqual(a.blocked_by, ["analysis.open_decisions_pending"]);
  const b = plan("blocked", {});
  assert.equal(b.action, "wait_human");
  assert.deepEqual(b.blocked_by, ["issue.status=blocked"]);
});

test("todo + open_decisions_pending → resume_analysis（先 pending-answers 再置 in_progress）", () => {
  const p = plan("todo", { "analysis.open_decisions_pending": "hash" });
  assert.equal(p.action, "resume_analysis");
  assert.deepEqual(p.blocked_by, ["analysis.open_decisions_pending"]);
  assert.match(p.reason, /pending-answers/);
  assert.match(p.reason, /in_progress/);
  assert.match(p.next_command ?? "", /rondo analysis pending-answers .*--issue MULT-9/);
  assert.equal(DELIVERY_NEXT_ACTIONS.includes("resume_analysis"), true);
});

test("blocked/in_progress + pending → wait_human（不自动恢复；仅 todo 触发 resume_analysis）", () => {
  for (const status of ["blocked", "in_progress", "analysis_review"]) {
    const p = plan(status, { "analysis.open_decisions_pending": "hash" });
    assert.equal(p.action, "wait_human", `status=${status}`);
    assert.deepEqual(p.blocked_by, ["analysis.open_decisions_pending"]);
  }
  const todoNoPending = plan("todo", {});
  assert.equal(todoNoPending.action, "dispatch_analysis");
});

test("todo 无 pending 走既有 dispatch_analysis（不误触 resume_analysis）", () => {
  const p = plan("todo", { "analysis.open_decisions_pending": "" });
  assert.equal(p.action, "dispatch_analysis");
  assert.equal(p.next_command, undefined);
});

test("in_progress 有 pr_prep 无 current_pr → pr_materialize", () => {
  const p = plan("in_progress", {
    "pr_prep": JSON.stringify([{ repo_key: "r" }]),
    "dev.dispatch": JSON.stringify([{ active: true }]),
  });
  assert.equal(p.action, "pr_materialize");
  assert.match(p.next_command ?? "", /rondo pr materialize --issue MULT-9 --config/);
});

test("in_review → reconcile（只读判定后给对账命令）", () => {
  const p = plan("in_review", { "current_pr": "[]" });
  assert.equal(p.action, "reconcile");
  assert.match(p.next_command ?? "", /rondo pr reconcile-status .* --apply/);
});

test("in_progress active 派发无交付物 → noop；独立 Bug 无事实 → noop", () => {
  const a = plan("in_progress", { "dev.dispatch": JSON.stringify([{ active: true }]) });
  assert.equal(a.action, "noop");
  const b = plan("in_progress", { "tfs.type": "Bug" });
  assert.equal(b.action, "noop");
});

test("backlog 无分析事实 → dispatch_analysis（reason 指向确定性契约）", () => {
  const p = plan("backlog", {});
  assert.equal(p.action, "dispatch_analysis");
  assert.equal(p.blocked_by.includes("analysis.gate.result"), true);
  assert.match(p.reason, /contracts\/references\/analysis-dispatch-contract\.md/);
  assert.equal(p.next_command, undefined);
});

test("delivery next --help 指向 dispatch/wait 两份契约并说明 resume_analysis", () => {
  assert.match(DELIVERY_NEXT_HELP, /contracts\/references\/analysis-dispatch-contract\.md/);
  assert.match(DELIVERY_NEXT_HELP, /contracts\/references\/delivery-wait-contract\.md/);
  assert.match(DELIVERY_NEXT_HELP, /≤5 工具/);
  assert.match(DELIVERY_NEXT_HELP, /resume_analysis/);
  assert.match(DELIVERY_NEXT_HELP, /contracts\/references\/analysis-open-decisions-contract\.md/);
  assert.match(DELIVERY_NEXT_HELP, /--config <repo-registry\.json>/);
  assert.match(DELIVERY_NEXT_HELP, /\[--config/);
});

test("非法 metadata JSON → UnknownError（不猜状态）", () => {
  assert.throws(() => plan("in_review", { "current_pr": "{bad" }), UnknownError);
  assert.throws(() => plan("blocked", { "pr.abandoned": "{}" }), UnknownError);
});

test("compactDeliveryNextPayload：保留动作/下一步/状态摘要，去除 config_path 等大字段", () => {
  const compact = compactDeliveryNextPayload({
    result: "PASS", issue: "MULT-9", issue_id: "id-9", read_only: true,
    config_path: "/x/y/repo-registry.json", config_source: "arg",
    action: "dispatch_dev", reason: "r", next_command: "rondo dev materialize",
    blocked_by: ["dev.dispatch"], state_summary: { status: "analysis_review" },
    required_checkouts: [{ repo_key: "app" }], duration_ms: 5,
    skill_root: "/x/skills/delivery", skills_root: "/x/skills",
    contracts_root: "/x/skills/contracts", contracts_references_root: "/x/skills/contracts/references",
  });
  assert.equal(compact.compact, true);
  assert.equal("config_path" in compact, false);
  assert.equal("config_source" in compact, false);
  assert.equal(compact.action, "dispatch_dev");
  assert.equal(compact.next_command, "rondo dev materialize");
  assert.deepEqual(compact.blocked_by, ["dev.dispatch"]);
  assert.ok(Array.isArray(compact.required_checkouts));
  assert.equal(compact.skill_root, "/x/skills/delivery");
  assert.equal(compact.contracts_root, "/x/skills/contracts");
  assert.equal(DELIVERY_NEXT_HELP.includes("--compact"), true);
});
