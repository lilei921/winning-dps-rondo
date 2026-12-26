/**
 * writeback.ts 独立 Bug 父项收口单测（2026-12-09 裁决）：
 * 状态保持「活动」、摘 multica:running / multica:pr_review 双标、回派 tfs.assignee，
 * AI-AUTO-DEV 准入标保留（不摘、不纳入核验）。需求路径行为不变由既有交付回归覆盖。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { buildBugCompletionComment, needsPrCheckTag, planBugParentWriteback, verifyBugParentWriteback } from "./writeback.js";

test("planBugParentWriteback：已活动 / 已回派 / 无租约标 → 零计划且 changed=false", () => {
  const plan = planBugParentWriteback({
    state: "活动", tags: ["AI-AUTO-DEV"], assignedTo: "lwm(李文明) <WINNING\\lwm>",
  }, "WINNING\\lwm");
  assert.deepEqual(plan, {
    setActive: false, removeRunning: false, removePrReview: false, reassign: false, changed: false,
  });
});

test("planBugParentWriteback：已解决 → 置回活动；租约双标在 → 摘；AI-AUTO-DEV 不摘", () => {
  const plan = planBugParentWriteback({
    state: "已解决",
    tags: ["AI-AUTO-DEV", "multica:running", "multica:pr_review"],
    assignedTo: "AI003(DC Copilot) <WINNING\\AI003>",
  }, "lwm");
  assert.equal(plan.setActive, true);
  assert.equal(plan.removeRunning, true);
  assert.equal(plan.removePrReview, true);
  assert.equal(plan.reassign, true);
  assert.equal(plan.changed, true);
});

test("planBugParentWriteback：大小写不敏感匹配租约标；整串/unique name 同人判定一致", () => {
  const plan = planBugParentWriteback({
    state: "活动", tags: ["MULTICA:RUNNING", "ai-auto-dev"], assignedTo: "lwm(李文明) <WINNING\\lwm>",
  }, "WINNING\\lwm");
  assert.equal(plan.removeRunning, true);
  assert.equal(plan.removePrReview, false);
  assert.equal(plan.reassign, false);
});

test("verifyBugParentWriteback：全收敛（活动 / 已回派 / 双标摘净）→ 无问题；AI-AUTO-DEV 保留不报错", () => {
  const problems = verifyBugParentWriteback({
    state: "活动", tags: ["AI-AUTO-DEV"], assignedTo: "lwm(李文明) <WINNING\\lwm>",
  }, "WINNING\\lwm");
  assert.deepEqual(problems, []);
});

test("verifyBugParentWriteback：仍已解决 / 未回派 / 租约标残留 → 逐项报出", () => {
  const problems = verifyBugParentWriteback({
    state: "已解决", tags: ["multica:running", "multica:pr_review"], assignedTo: "WINNING\\AI003",
  }, "lwm");
  assert.equal(problems.length, 4);
  assert.ok(problems.some((p) => p.includes("应为活动")));
  assert.ok(problems.some((p) => p.includes("AssignedTo")));
  assert.ok(problems.some((p) => p.includes("multica:running")));
  assert.ok(problems.some((p) => p.includes("multica:pr_review")));
});

// --- 交付完成评论（2026-12-09）：首行标记是人侧 reconcile 的收口信号 ---

test("buildBugCompletionComment：首行【bot 交付完成】标记 + 回寄地址 + 状态保持活动说明", () => {
  const c = buildBugCompletionComment("MULT-42", "lwm(李文明) <WINNING\\lwm>");
  assert.ok(c.startsWith("【bot 交付完成】"), "首行标记必须可被 planCommentsMirror 首行判定命中");
  for (const frag of ["交付完成（Multica MULT-42）", "lwm(李文明) <WINNING\\lwm>", "TFS 状态保持「活动」"]) {
    assert.ok(c.includes(frag), `评论缺少: ${frag}`);
  }
});

// --- AI-PR-CHECK 信号标（2026-12-10 裁决）：仅「PR 已合并」信号，非收敛条件 ---

test("needsPrCheckTag：缺标 → true；在位（大小写不敏感）→ false", () => {
  assert.equal(needsPrCheckTag([]), true);
  assert.equal(needsPrCheckTag(["AI-AUTO-DEV", "multica:running"]), true);
  assert.equal(needsPrCheckTag(["AI-PR-CHECK"]), false);
  assert.equal(needsPrCheckTag(["ai-pr-check"]), false);
  assert.equal(needsPrCheckTag(["AI-AUTO-DEV", "Ai-Pr-Check"]), false);
});

test("verifyBugParentWriteback：AI-PR-CHECK 不在核验范围（信号标非收敛条件，缺标不报错）", () => {
  const problems = verifyBugParentWriteback({
    state: "活动", tags: ["AI-AUTO-DEV"], assignedTo: "lwm(李文明) <WINNING\\lwm>",
  }, "WINNING\\lwm");
  assert.deepEqual(problems, []);
});
