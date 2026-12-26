/**
 * takeover.ts D14 单测（bot 自动跑方案 §10-D14 L0）：planTakeover 判定 + 现场评论模板。
 * 覆盖：双标摘除 / 单标 / 无标幂等 / 大小写不敏感 / hold 与准入标不动 /
 * 回派判定三形态 / 现场评论模板（D8）必备字段与阶段描述。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  planTakeover,
  takeoverStage,
  buildTakeoverComment,
  TAKEOVER_TAGS,
} from "./takeover.js";

const ME = "lintao(林涛)";
const BOT = "AI003(DC Copilot) <WINNING\\AI003>";

test("双标在位 + bot 名下 → 摘双标 + 回派 + changed", () => {
  const p = planTakeover(["multica:running", "multica:review", "AI-AUTO-DEV"], BOT, ME);
  assert.deepEqual(p.tagsToRemove, ["multica:running", "multica:review"]);
  assert.equal(p.reassign, true);
  assert.equal(p.changed, true);
});

test("整标匹配、大小写不敏感（A16）；hold 与准入标不在摘除范围", () => {
  const p = planTakeover(["Multica:Running", "multica:hold", "AI-AUTO-DEV"], BOT, ME);
  assert.deepEqual(p.tagsToRemove, ["multica:running"]); // review 不在位不摘；hold/准入标保留
  assert.equal(p.reassign, true);
});

test("标不在位 + 已在本人名下 → 全幂等 NOOP（不写评论的信号）", () => {
  const p = planTakeover(["AI-AUTO-DEV"], "lintao(林涛) <WINNING\\lintao>", ME);
  assert.deepEqual(p.tagsToRemove, []);
  assert.equal(p.reassign, false);
  assert.equal(p.changed, false);
});

test("回派判定同人三形态（unique name / 显示名 / 整串）", () => {
  const cur = "lintao(林涛) <WINNING\\lintao>";
  assert.equal(planTakeover([], cur, "WINNING\\lintao").reassign, false);
  assert.equal(planTakeover([], cur, "lintao(林涛)").reassign, false);
  assert.equal(planTakeover([], cur, cur).reassign, false);
  assert.equal(planTakeover([], cur, ME).reassign, false);
});

test("AssignedTo 为空/他人 → 回派；仅回派也算 changed（要写评论）", () => {
  assert.equal(planTakeover([], null, ME).reassign, true);
  const p = planTakeover([], "张三 <WINNING\\zhangsan>", ME);
  assert.equal(p.changed, true);
  assert.deepEqual(p.tagsToRemove, []);
});

test("阶段描述：双标=分析待批 / 单 running=执行中 / pr_review=PR 待审（优先级最高）/ 无标=幂等确认", () => {
  assert.equal(takeoverStage(["multica:running", "multica:review"]), "分析待批（running+review 标在位）");
  assert.equal(takeoverStage(["multica:running"]), "执行中（running 标在位）");
  assert.equal(takeoverStage(["multica:running", "multica:pr_review"]), "PR 待审（pr_review 标在位）");
  assert.equal(takeoverStage(["multica:pr_review"]), "PR 待审（pr_review 标在位）");
  assert.equal(takeoverStage([]), "无 bot 持有标（仅经办人校正/幂等确认）");
});

test("PR 待审期接管（PR 送审方案 §5）：pr_review 随接管摘除，running 一并摘", () => {
  const p = planTakeover(["multica:running", "multica:pr_review", "AI-AUTO-DEV"], BOT, ME);
  assert.deepEqual(p.tagsToRemove, ["multica:running", "multica:pr_review"]);
  assert.equal(p.reassign, true);
  assert.equal(p.changed, true);
});

test("现场评论模板（D8）：必备小项齐全、类别=接管、含工作项与接续跑法", () => {
  const c = buildTakeoverComment(268901, ["multica:running", "multica:review"], ME);
  assert.ok(c.startsWith("【bot 现场交接】接管"));
  for (const frag of [
    "- 工作项：TFS 268901",
    "- 已完成 task_refs：",
    "- 分支：feat/268901",
    "- Run：",
    "- 类别：接管",
    "- 原因 / 待确认事项：",
    "- 建议接续跑法：",
    "分析待批",
  ]) {
    assert.ok(c.includes(frag), `评论缺少: ${frag}`);
  }
});

test("摘除标清单常量 = D14 双标 + PR 送审方案扩的 pr_review（三连扩四连）", () => {
  assert.deepEqual([...TAKEOVER_TAGS], ["multica:running", "multica:review", "multica:pr_review"]);
});
