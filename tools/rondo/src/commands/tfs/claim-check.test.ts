/**
 * claim-check.ts 单测（bot 自动跑方案 §4 护栏 + 开发计划阶段 2.4）：planClaimCheck。
 * 覆盖：持有中（running 在位且无 hold/blocked）→ holding=true；
 *       hold（人按刹车，最高权威）/ blocked（升级中）/ running 缺失（被接管收回）→ holding=false；
 *       优先级 hold > blocked > running 缺失；大小写不敏感。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { planClaimCheck } from "./claim-check.js";

test("持有中：running 在位且无 hold/blocked → holding=true", () => {
  assert.deepEqual(planClaimCheck(["AI-AUTO-DEV", "multica:running"]), { holding: true });
});

test("未持有：running 不在位（被接管/收回，或从未认领）→ holding=false", () => {
  for (const tags of [[], ["AI-AUTO-DEV"]]) {
    const d = planClaimCheck(tags);
    assert.equal(d.holding, false);
    assert.match(d.reason as string, /running 不在位/);
  }
});

test("未持有：hold 在位（人按了刹车）→ holding=false，优先级高于 running 在位", () => {
  const d = planClaimCheck(["multica:running", "multica:hold"]);
  assert.equal(d.holding, false);
  assert.match(d.reason as string, /hold/);
});

test("未持有：blocked 在位（升级中）→ holding=false", () => {
  const d = planClaimCheck(["multica:running", "multica:blocked"]);
  assert.equal(d.holding, false);
  assert.match(d.reason as string, /blocked/);
});

test("优先级：hold 与 blocked 同在 → 报 hold（人的刹车最高权威）", () => {
  const d = planClaimCheck(["multica:running", "multica:blocked", "multica:hold"]);
  assert.equal(d.holding, false);
  assert.match(d.reason as string, /hold/);
});

test("大小写不敏感（WIQL/打标路径均不保证大小写）", () => {
  assert.deepEqual(planClaimCheck(["MULTICA:RUNNING"]), { holding: true });
  assert.equal(planClaimCheck(["multica:running", "MULTICA:HOLD"]).holding, false);
});
