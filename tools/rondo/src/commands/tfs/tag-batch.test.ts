/**
 * tag-batch.ts D11 单测（bot 自动跑方案 §10-D11）：参数解析纯函数。
 * 覆盖：ids 解析（分隔符/去重/保序/非法值/空）、add/remove 解析、交叠拒绝、缺一拒绝。
 * 逐项执行本体 = D1 cmdWorkItemTags（单测在 D1 已覆盖：幂等/并集/回读）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { parseIds, parseTagArgs } from "./tag-batch.js";

test("ids：逗号/分号分隔、空白容忍、去重保序", () => {
  assert.deepEqual(parseIds("1,2,3"), [1, 2, 3]);
  assert.deepEqual(parseIds("268901; 268902,268901"), [268901, 268902]);
  assert.deepEqual(parseIds(" 5 , 3 ;5"), [5, 3]);
});

test("ids：空 / 非正整数 / 非数字 → 用法错误", () => {
  assert.throws(() => parseIds(""), /--ids 不能为空/);
  assert.throws(() => parseIds(" , ; "), /--ids 不能为空/);
  assert.throws(() => parseIds("0"), /非法工作项 ID/);
  assert.throws(() => parseIds("-3"), /非法工作项 ID/);
  assert.throws(() => parseIds("abc"), /非法工作项 ID/);
  assert.throws(() => parseIds("1.5"), /非法工作项 ID/);
});

test("add/remove 解析：分隔符、空白、可单边", () => {
  assert.deepEqual(parseTagArgs("AI-AUTO-DEV", undefined), { add: ["AI-AUTO-DEV"], remove: [] });
  assert.deepEqual(parseTagArgs(undefined, "a;b"), { add: [], remove: ["a", "b"] });
  assert.deepEqual(parseTagArgs(" x , y ", "z"), { add: ["x", "y"], remove: ["z"] });
});

test("add、remove 全缺 → 用法错误", () => {
  assert.throws(() => parseTagArgs(undefined, undefined), /至少其一/);
  assert.throws(() => parseTagArgs("", " "), /至少其一/);
});

test("add∩remove 交叠（大小写不敏感）→ 用法错误", () => {
  assert.throws(() => parseTagArgs("AI-AUTO-DEV", "ai-auto-dev"), /相同标记/);
  assert.throws(() => parseTagArgs("a,b", "c,B"), /相同标记: b/);
});
