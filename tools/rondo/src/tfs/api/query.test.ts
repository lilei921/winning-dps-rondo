/**
 * query.ts 纯函数单测（M3.3）：workItemsUrl 形状 + WORKITEM_BATCH。
 * 迁移正确性（SDK → rawRequest GET）依赖 test220 实环境人工比对（无活 TFS 的补偿，见计划 §验证）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { workItemsUrl, WORKITEM_BATCH } from "./query.js";

test("workItemsUrl：ids 逗号连接 + $expand=all + api-version=4.1", () => {
  assert.equal(
    workItemsUrl("http://tfs.example.com/tfs/DefaultCollection", [1, 22, 333]),
    "http://tfs.example.com/tfs/DefaultCollection/_apis/wit/workitems?ids=1,22,333&$expand=all&api-version=4.1",
  );
});

test("workItemsUrl：空数组与单元素边界", () => {
  assert.equal(
    workItemsUrl("http://tfs/x", []),
    "http://tfs/x/_apis/wit/workitems?ids=&$expand=all&api-version=4.1",
  );
  assert.equal(
    workItemsUrl("http://tfs/x", [7]),
    "http://tfs/x/_apis/wit/workitems?ids=7&$expand=all&api-version=4.1",
  );
});

test("WORKITEM_BATCH = 50（raw GET URL 长度与单批体量的稳妥值）", () => {
  assert.equal(WORKITEM_BATCH, 50);
});
