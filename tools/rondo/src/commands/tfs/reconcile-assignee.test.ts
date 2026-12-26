/**
 * reconcile-workitem.ts D4 单测（bot 自动跑方案 §10-D4）：planAssigneeRefresh 刷新规则。
 * tfs.assignee = 回寄地址唯一依据：空值写入 / 同人不动 / service account 痕迹可被真人覆盖 /
 * 人类 owner 绝不覆盖 / 查询未带 AssignedTo 不动。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { planAssigneeRefresh } from "./reconcile-workitem.js";

const SA = "AI003(DC Copilot) <WINNING\\AI003>";
const HUMAN = "lintao(林涛) <WINNING\\lintao>";
const HUMAN2 = "张三 <WINNING\\zhangsan>";

test("现值为空/缺失 → 写入", () => {
  assert.equal(planAssigneeRefresh(undefined, HUMAN), HUMAN);
  assert.equal(planAssigneeRefresh("", HUMAN), HUMAN);
});

test("现值与目标同人（unique name / 显示名 / 整串）→ 不动", () => {
  assert.equal(planAssigneeRefresh(HUMAN, HUMAN), undefined);
  assert.equal(planAssigneeRefresh(HUMAN, "WINNING\\lintao"), undefined);
  assert.equal(planAssigneeRefresh(HUMAN, "lintao(林涛)"), undefined);
});

test("现值是 service account → 跟随新 AssignedTo 覆盖（bot 持有期痕迹）", () => {
  assert.equal(planAssigneeRefresh(SA, HUMAN, SA), HUMAN);
  // service_account 配置也接受裸 unique name 形态
  assert.equal(planAssigneeRefresh(SA, HUMAN, "WINNING\\AI003"), HUMAN);
});

test("现值是人类 owner → 绝不覆盖（即使 TFS 当前 AssignedTo 已是 bot）", () => {
  // bot 持有期：TFS AssignedTo=AI003，metadata 现值=lintao（认领时记账）——查询回灌 SA 值不得覆盖
  assert.equal(planAssigneeRefresh(HUMAN, SA, SA), undefined);
  // 未配 service_account（个人工作区）：现值是人也一律不动
  assert.equal(planAssigneeRefresh(HUMAN, HUMAN2), undefined);
  assert.equal(planAssigneeRefresh(HUMAN, SA, undefined), undefined);
});

test("查询未带 AssignedTo（fields 缺失旧契约）→ 不动", () => {
  assert.equal(planAssigneeRefresh(undefined, undefined, SA), undefined);
  assert.equal(planAssigneeRefresh(HUMAN, undefined, SA), undefined);
});
