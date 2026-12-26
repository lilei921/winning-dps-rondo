/**
 * hold.ts 单测：打/摘 multica:hold 的幂等判定（人区刹车入口，hold 落地方案 Drop 2 / D4）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { HOLD_TAG, planHold } from "./hold.js";

test("planHold：打 hold → changed；已在位（大小写不敏感）→ 幂等 NOOP", () => {
  const add = planHold({ tags: ["AI-AUTO-DEV"], off: false });
  assert.equal(add.action, "hold");
  assert.equal(add.changed, true);
  assert.match(add.reason, /暂停 bot 后续自动动作/);

  const noop = planHold({ tags: ["MULTICA:HOLD"], off: false });
  assert.equal(noop.action, "hold");
  assert.equal(noop.changed, false);
  assert.match(noop.reason, /幂等 NOOP/);
});

test("planHold：--off 在位 → 摘除恢复；不在位 → 幂等 NOOP", () => {
  const resume = planHold({ tags: [HOLD_TAG], off: true });
  assert.equal(resume.action, "resume");
  assert.equal(resume.changed, true);
  assert.match(resume.reason, /恢复 bot 处理/);

  const noop = planHold({ tags: ["multica:review"], off: true });
  assert.equal(noop.action, "resume");
  assert.equal(noop.changed, false);
  assert.match(noop.reason, /幂等 NOOP/);
});
