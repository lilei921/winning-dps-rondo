/**
 * metadata 预算预检单测（2026-12-08，分析结论 metadata 投影优化方案 D3）。
 * 覆盖：安全线、同键替换、Top 占用、错误类型（FAIL vs UNKNOWN 兜底）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { FailError, UnknownError } from "../cli/errors.js";
import {
  METADATA_SAFETY_BUDGET_BYTES,
  assertMetadataBudget,
  assertMetadataBudgetForClient,
  checkMetadataBudget,
  metadataBudgetBytes,
  metadataEntryBytes,
  metadataTotalBytes,
} from "./metadata-budget.js";

const withBudget = (bytes: number, fn: () => void): void => {
  const prev = process.env.RONDO_METADATA_BUDGET_BYTES;
  process.env.RONDO_METADATA_BUDGET_BYTES = String(bytes);
  try { fn(); } finally {
    if (prev === undefined) delete process.env.RONDO_METADATA_BUDGET_BYTES;
    else process.env.RONDO_METADATA_BUDGET_BYTES = prev;
  }
};

test("metadataTotalBytes：按 UTF-8 字节计 key+value", () => {
  assert.equal(metadataEntryBytes("k", "中文"), 1 + 6);
  assert.equal(metadataTotalBytes({ a: "1234", b: undefined }), 1 + 4);
});

test("checkMetadataBudget：未越线通过；越线给出 Top 占用与可操作信息", () => {
  withBudget(100, () => {
    assert.equal(checkMetadataBudget({ a: "1234" }, { b: "5678" }), null);
    const v = checkMetadataBudget({ big: "x".repeat(120) }, { k: "v" });
    assert.ok(v);
    assert.equal(v!.budget, 100);
    assert.ok(v!.total > 100);
    assert.equal(v!.top[0].key, "big");
    assert.match(v!.message, /metadata 总量/);
    assert.match(v!.message, /analysis\.conclusion 转指针/);
  });
});

test("checkMetadataBudget：同键写入按替换计，不叠加", () => {
  withBudget(100, () => {
    assert.equal(checkMetadataBudget({ k: "x".repeat(90) }, { k: "y".repeat(90) }), null);
  });
});

test("checkMetadataBudget：存量已越线时放行等量替换与缩减，拦截增量写入", () => {
  withBudget(100, () => {
    const existing = { k: "x".repeat(120) };
    assert.ok(metadataTotalBytes(existing) > 100);
    assert.equal(checkMetadataBudget(existing, { k: "y".repeat(120) }), null);
    assert.ok(checkMetadataBudget(existing, { k: "y".repeat(130) }));
    assert.ok(checkMetadataBudget(existing, { n: "1" }));
    assert.equal(checkMetadataBudget(existing, { k: "y".repeat(110) }), null);
    assert.ok(checkMetadataBudget(existing, { k: "y".repeat(120), n: "1" }));
  });
});

test("预算覆盖值：非法/越界回落默认安全线", () => {
  withBudget(0, () => assert.equal(metadataBudgetBytes(), METADATA_SAFETY_BUDGET_BYTES));
  withBudget(999999, () => assert.equal(metadataBudgetBytes(), METADATA_SAFETY_BUDGET_BYTES));
  withBudget(4096, () => assert.equal(metadataBudgetBytes(), 4096));
});

test("assertMetadataBudget 抛 FailError（exit 2 语义）；client 兜底抛 UnknownError", () => {
  withBudget(50, () => {
    assert.throws(() => assertMetadataBudget({ a: "x".repeat(60) }, { b: "y" }), (e: unknown) => e instanceof FailError);
    assert.throws(() => assertMetadataBudgetForClient({ a: "x".repeat(60) }, { b: "y" }), (e: unknown) => e instanceof UnknownError);
  });
});
