/**
 * release.ts 单测（阶段 2.3，方案 §10-D6 + §3.2；PR 送审方案 2026-12-03 扩 pr_review）：
 * planRelease / planEscalate 纯函数。
 * 覆盖：收口摘双标+回派各自幂等、升级打 blocked+摘 pr_review+回派各自幂等、三形态同人判定
 * （复用 D5 assigneeMatches）、changed 闸（决定写不写诊断评论；仅摘 pr_review 的补扫不重写评论——
 * 评论闸只看 addBlocked || reassign，执行层语义见 cmdEscalate）。
 * 地址解析（resolveReturnAddress）走真机核验。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { planRelease, planEscalate } from "./release.js";

const HUMAN = "lintao(林涛) <WINNING\\lintao>";
const SA = "AI003(DC Copilot) <WINNING\\AI003>";

test("收口：bot 持有态（running 在位 + SA 持有）→ 摘标 + 回派双动作", () => {
  const p = planRelease(["AI-AUTO-DEV", "multica:running"], SA, HUMAN);
  assert.deepEqual(p, { removeRunning: true, removePrReview: false, reassign: true, changed: true });
});

test("收口：PR 待审态（running+pr_review 双标在位）→ 摘双标 + 回派（PR 送审方案 §5）", () => {
  const p = planRelease(["AI-AUTO-DEV", "multica:running", "multica:pr_review"], SA, HUMAN);
  assert.deepEqual(p, { removeRunning: true, removePrReview: true, reassign: true, changed: true });
});

test("收口：幂等 NOOP（双标已摘 + 已回派本人；AssignedTo 恒为 TFS 整串形态，匹配大小写不敏感）", () => {
  for (const assignedTo of [HUMAN, "LINTAO(林涛) <WINNING\\LINTAO>"]) {
    const p = planRelease(["AI-AUTO-DEV"], assignedTo, HUMAN);
    assert.deepEqual(p, { removeRunning: false, removePrReview: false, reassign: false, changed: false }, assignedTo);
  }
  // 回派目标的三形态（unique name / 显示名）也能匹配整串 current
  assert.equal(planRelease([], HUMAN, "WINNING\\lintao").reassign, false);
  assert.equal(planRelease([], HUMAN, "lintao(林涛)").reassign, false);
});

test("收口：部分态各补各的（仅摘标 / 仅摘 pr_review / 仅回派）", () => {
  assert.deepEqual(planRelease(["multica:running"], HUMAN, HUMAN), { removeRunning: true, removePrReview: false, reassign: false, changed: true });
  assert.deepEqual(planRelease(["multica:pr_review"], HUMAN, HUMAN), { removeRunning: false, removePrReview: true, reassign: false, changed: true });
  assert.deepEqual(planRelease([], SA, HUMAN), { removeRunning: false, removePrReview: false, reassign: true, changed: true });
});

test("收口：标匹配大小写不敏感；hold/准入标不动（只摘 running/pr_review）", () => {
  const p = planRelease(["MULTICA:RUNNING", "Multica:Pr_Review", "multica:hold", "AI-AUTO-DEV"], SA, HUMAN);
  assert.equal(p.removeRunning, true);
  assert.equal(p.removePrReview, true);
  assert.equal(p.changed, true);
});

test("升级：bot 持有中确定性失败 → 打 blocked + 回派（changed → 写诊断评论）", () => {
  const p = planEscalate(["AI-AUTO-DEV", "multica:running"], SA, HUMAN);
  assert.deepEqual(p, { addBlocked: true, removePrReview: false, reassign: true, changed: true });
});

test("升级：PR 待审期失败（pr_review 在位）→ 打 blocked + 显式摘 pr_review + 回派（PR 送审方案 §5）", () => {
  const p = planEscalate(["AI-AUTO-DEV", "multica:running", "multica:pr_review"], SA, HUMAN);
  assert.deepEqual(p, { addBlocked: true, removePrReview: true, reassign: true, changed: true });
});

test("升级：全幂等 NOOP（blocked 已在位 + pr_review 不在位 + 已回派）→ changed:false（不重复写评论）", () => {
  const p = planEscalate(["multica:blocked"], HUMAN, HUMAN);
  assert.deepEqual(p, { addBlocked: false, removePrReview: false, reassign: false, changed: false });
});

test("升级：blocked 已在位但 pr_review 残留 → 补摘（changed:true 触发标写，但评论闸只看 addBlocked||reassign 不重写）", () => {
  const p = planEscalate(["multica:blocked", "multica:pr_review"], HUMAN, HUMAN);
  assert.deepEqual(p, { addBlocked: false, removePrReview: true, reassign: false, changed: true });
  assert.equal(p.addBlocked || p.reassign, false, "评论闸信号：仅摘 pr_review 的补扫不构成升级事件");
});

test("升级：running 标不摘（执行链在阶段边界自摘 / 接管路径摘除，升级命令不越权）", () => {
  const p = planEscalate(["multica:running"], HUMAN, HUMAN);
  assert.equal(p.addBlocked, true);
  assert.equal(p.reassign, false);
});
