/**
 * finalize 内置收口回派（2026-11-30 autopilot 环境缺口修复）：planBuiltinRelease 纯函数单测。
 * 设计红线：未知一律 unknown 显性记录，绝不伪装 NOOP——agent 把"配置缺失"误判成
 * "个人工作区 NOOP"并谎报"无残留"（TFS 269563 running 标 + AI003 经办人残留实证）是本功能的由来。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { planBuiltinRelease } from "./finalize.js";

test("无 tfs.id → skip（非 TFS 来源项，收口回派不适用）", () => {
  assert.deepEqual(planBuiltinRelease("", true), { action: "skip", reason: "无 tfs.id（非 TFS 来源项），收口回派不适用" });
  assert.deepEqual(planBuiltinRelease("   ", true).action, "skip");
});

test("tfs.id 非法 → unknown（显性记录，不猜不放行）", () => {
  const r = planBuiltinRelease("26a563", true);
  assert.equal(r.action, "unknown");
  assert.match(r.reason, /tfs\.id 非法/);
});

test("sync-config 缺失 → unknown（不伪装个人工作区 NOOP）", () => {
  const r = planBuiltinRelease("269563", false);
  assert.equal(r.action, "unknown");
  assert.match(r.reason, /sync-config\.json 不可达/);
});

test("数字 id + sync-config 在位 → run", () => {
  assert.deepEqual(planBuiltinRelease("269563", true), { action: "run", reason: "" });
  assert.deepEqual(planBuiltinRelease(" 269563 ", true), { action: "run", reason: "" });
});
