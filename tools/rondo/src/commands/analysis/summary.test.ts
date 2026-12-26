/**
 * analysis/summary.ts 单测（D22）：结论六字段模板的确定性生成。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { buildAnalysisSummary } from "./summary.js";

test("完整 conclusion：六字段与待定问题齐备", () => {
  const text = buildAnalysisSummary({
    change_ref: "chg-1",
    conclusion: {
      problem: "问题", approach: "方案", scope: "范围", estimate: "1d", verify: "跑测试", risk: "低",
      open_decisions: [{ question: "选 A 还是 B", options: ["A", "B"], default: "A" }],
    },
  });
  assert.match(text, /## 分析完成：chg-1/);
  assert.match(text, /问题定位：问题/);
  assert.match(text, /风险：低/);
  assert.match(text, /### 待定问题（1 项）/);
  assert.match(text, /选 A 还是 B（选项：A \/ B；默认：A）/);
});

test("缺失可选字段 → 未提供", () => {
  const text = buildAnalysisSummary({ change_ref: "chg-2", conclusion: { problem: "只给问题" } });
  assert.match(text, /问题定位：只给问题/);
  assert.match(text, /方案要点：未提供/);
  assert.doesNotMatch(text, /待定问题/);
});

test("无 conclusion（旧版 facts）→ 明示未提供", () => {
  const text = buildAnalysisSummary({ change_ref: "chg-3" });
  assert.match(text, /旧版分析 facts 无 conclusion 字段/);
});
