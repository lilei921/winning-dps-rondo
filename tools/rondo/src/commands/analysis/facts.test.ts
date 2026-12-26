/**
 * Analysis Facts 契约单测（D15 接线：facts.conclusion 软契约 + analysis.conclusion metadata 落账）。
 * 覆盖：conclusion 缺省合法 / 在场校验 / 可选字段归一 / metadata 固定键序。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  PreconditionError,
  conclusionHash,
  draftMetadataEntries,
  validateDraftFields,
  type DraftFacts,
} from "./facts.js";

const BASE: DraftFacts = {
  change_kind: "corrective",
  change_ref: "fix-123",
  verify_agent: { recommendation: "not_required", reason: "低风险修复", focus_refs: ["openspec/changes/fix-123/tasks.md"] },
};

const CONCLUSION = {
  problem: "问题定位",
  approach: "方案要点",
  scope: "影响面与改动范围",
  estimate: "规模估算",
  verify: "verify 建议",
  risk: "风险",
};

test("validateDraftFields：conclusion 缺省合法（软契约，存量 facts 零影响）", () => {
  assert.deepEqual(validateDraftFields({ ...BASE }), []);
});

test("validateDraftFields：合法六字段通过", () => {
  assert.deepEqual(validateDraftFields({ ...BASE, conclusion: { ...CONCLUSION } }), []);
});

test("validateDraftFields：可选字段缺省通过（estimate/verify/risk 可为空）", () => {
  assert.deepEqual(validateDraftFields({
    ...BASE,
    // 运行时软契约允许缺省可选字段；类型层 AnalysisConclusion 为满六字段，测试显式放宽
    conclusion: { problem: "p", approach: "a", scope: "s" } as unknown as DraftFacts["conclusion"],
  }), []);
});

test("validateDraftFields：缺 problem / estimate 非字符串 / conclusion 非对象 → 违规", () => {
  const missingProblem = validateDraftFields({
    ...BASE,
    conclusion: { ...CONCLUSION, problem: "  " },
  });
  assert.ok(missingProblem.some((m) => m.includes("conclusion.problem")));

  const badEstimate = validateDraftFields({
    ...BASE,
    conclusion: { ...CONCLUSION, estimate: 3 as unknown as string },
  });
  assert.ok(badEstimate.some((m) => m.includes("conclusion.estimate")));

  const notObject = validateDraftFields({ ...BASE, conclusion: "not-object" as unknown as DraftFacts["conclusion"] });
  assert.equal(notObject.length, 1);
  assert.ok(notObject[0].includes("conclusion"));
});

test("draftMetadataEntries：无 conclusion 不落键，既有键不变", () => {
  const entries = draftMetadataEntries(BASE);
  assert.equal(entries["analysis.conclusion"], undefined);
  assert.deepEqual(Object.keys(entries), [
    "analysis.change_kind",
    "analysis.change_ref",
    "analysis.verify_agent.recommendation",
    "analysis.verify_agent.reason",
    "analysis.verify_agent.focus_refs",
  ]);
});

test("draftMetadataEntries：conclusion 落 analysis.conclusion（固定键序、可选字段归一为空串）", () => {
  const entries = draftMetadataEntries({
    ...BASE,
    conclusion: { problem: "p", approach: "a", scope: "s" } as unknown as DraftFacts["conclusion"],
  });
  assert.equal(
    entries["analysis.conclusion"],
    JSON.stringify({ problem: "p", approach: "a", scope: "s", estimate: "", verify: "", risk: "" }),
  );
  // 既有键序保持在前，新键追加在末尾
  assert.deepEqual(Object.keys(entries), [
    "analysis.change_kind",
    "analysis.change_ref",
    "analysis.verify_agent.recommendation",
    "analysis.verify_agent.reason",
    "analysis.verify_agent.focus_refs",
    "analysis.conclusion",
  ]);
});

// --- conclusion-ref/v1 投影（2026-12-08，分析结论 metadata 投影优化方案 D2） ---

const HANDOFF_PATH = "openspec/changes/fix-123/analysis-handoff.json";
const BIG_CONCLUSION = {
  problem: "问题定位".repeat(300),
  approach: "方案要点",
  scope: "影响面与改动范围",
  estimate: "",
  verify: "",
  risk: "",
};

test("draftMetadataEntries：小结论保持内联（现有行为零变化）", () => {
  const entries = draftMetadataEntries(
    { ...BASE, conclusion: { ...CONCLUSION } },
    { factsPath: HANDOFF_PATH },
  );
  assert.equal(entries["analysis.conclusion"], JSON.stringify(CONCLUSION));
});

test("draftMetadataEntries：超阈值 + facts 位于 Change 内 → conclusion-ref/v1（含 sha256c）", () => {
  const entries = draftMetadataEntries({ ...BASE, conclusion: { ...BIG_CONCLUSION } }, { factsPath: HANDOFF_PATH });
  const ref = JSON.parse(entries["analysis.conclusion"]);
  assert.equal(ref.schema, "conclusion-ref/v1");
  assert.equal(ref.ref, "analysis-handoff.json#conclusion");
  assert.equal(ref.change_ref, "fix-123");
  assert.match(ref.sha256c, /^[0-9a-f]{64}$/);
  assert.equal(ref.open_decisions, undefined);
  assert.equal(
    ref.sha256c,
    conclusionHash({ ...BIG_CONCLUSION, estimate: "", verify: "", risk: "" }),
    "sha256c = 规范化六字段结论的 sha256",
  );
  // 指针体积远小于全文
  assert.ok(Buffer.byteLength(entries["analysis.conclusion"], "utf8") < 512);
});

test("draftMetadataEntries：超阈值但 facts 不在 Change 的 analysis-handoff.json → FAIL", () => {
  assert.throws(
    () => draftMetadataEntries({ ...BASE, conclusion: { ...BIG_CONCLUSION } }, { factsPath: "/tmp/facts.json" }),
    (e: unknown) => e instanceof PreconditionError && /analysis-handoff\.json/.test((e as Error).message),
  );
  assert.throws(
    () => draftMetadataEntries(
      { ...BASE, conclusion: { ...BIG_CONCLUSION } },
      { factsPath: "openspec/changes/fix-123/other-facts.json" },
    ),
    (e: unknown) => e instanceof PreconditionError,
  );
});

test("draftMetadataEntries：指针形态内联 open_decisions（守卫不依赖读仓）", () => {
  const od = [{ question: "选 A 还是 B？", options: ["A", "B"], default: "A" }];
  const entries = draftMetadataEntries(
    { ...BASE, conclusion: { ...BIG_CONCLUSION, open_decisions: od } },
    { factsPath: HANDOFF_PATH },
  );
  const ref = JSON.parse(entries["analysis.conclusion"]);
  assert.deepEqual(ref.open_decisions, od);
});

test("draftMetadataEntries：open_decisions 内联超过上限 → FAIL（不落超预算指针）", () => {
  const od = [{ question: "问".repeat(800), options: ["A"] }];
  assert.throws(
    () => draftMetadataEntries(
      { ...BASE, conclusion: { ...BIG_CONCLUSION, open_decisions: od } },
      { factsPath: HANDOFF_PATH },
    ),
    (e: unknown) => e instanceof PreconditionError && /open_decisions/.test((e as Error).message),
  );
});

test("draftMetadataEntries：无 factsPath 时保持内联（Gate 证据摘要等纯函数调用零影响）", () => {
  const entries = draftMetadataEntries({ ...BASE, conclusion: { ...BIG_CONCLUSION } });
  assert.ok(entries["analysis.conclusion"].startsWith("{\"problem\":\"问题定位"));
});
