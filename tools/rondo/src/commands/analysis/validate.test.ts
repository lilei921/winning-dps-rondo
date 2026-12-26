/**
 * validate.ts emitResult（--out 落盘，P1-4）桩测试。
 *
 * 验收点：
 *  1. --out 产物与 stdout JSON 逐字节一致（含末尾换行）；
 *  2. 目标目录不存在时自动创建；
 *  3. 原子写：完成后不残留临时文件；
 *  4. outPath=null 时不落盘、仅 stdout（由返回值与无文件断言）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { emitResult, checkIdentity, projectPreviewMetadata } from "./validate.js";
import { PreconditionError } from "./facts.js";

/** 捕获一次 stdout 写入。 */
function withCapturedStdout<T>(fn: () => T): { result: T; stdout: string } {
  const orig = process.stdout.write.bind(process.stdout);
  let buf = "";
  (process.stdout as { write: typeof orig }).write = ((chunk: unknown, ...rest: unknown[]) => {
    buf += String(chunk);
    return true;
  }) as typeof orig;
  try {
    return { result: fn(), stdout: buf };
  } finally {
    (process.stdout as { write: typeof orig }).write = orig;
  }
}

test("--out writes atomically and matches stdout byte-for-byte; dirs auto-created", () => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-validate-"));
  try {
    const outPath = join(dir, "nested", "logs", "analysis-gate-result.json");
    const payload = { result: "PASS", tool_version: "test", checks: [{ name: "identity", result: "PASS", reasons: [] }], reasons: [] };
    const { result: code, stdout } = withCapturedStdout(() => emitResult(payload, 0, outPath));
    assert.equal(code, 0);
    const fileText = readFileSync(outPath, "utf8");
    assert.equal(fileText, stdout);
    assert.equal(fileText, JSON.stringify(payload, null, 2) + "\n");
    // 原子写：目录中只剩目标文件，无临时文件残留
    assert.deepEqual(readdirSync(join(dir, "nested", "logs")), ["analysis-gate-result.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("null outPath emits stdout only", () => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-validate-"));
  try {
    const payload = { result: "UNKNOWN", checks: [], reasons: ["x"] };
    const { result: code, stdout } = withCapturedStdout(() => emitResult(payload, 3, null));
    assert.equal(code, 3);
    assert.equal(stdout, JSON.stringify(payload, null, 2) + "\n");
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("second emit overwrites previous result (overwrite via rename)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-validate-"));
  try {
    const outPath = join(dir, "gate.json");
    writeFileSync(outPath, '{"stale":true}');
    const payload = { result: "FAIL", checks: [], reasons: ["[tasks] 缺少 tasks.md"] };
    withCapturedStdout(() => emitResult(payload, 2, outPath));
    assert.equal(readFileSync(outPath, "utf8"), JSON.stringify(payload, null, 2) + "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── checkIdentity 双轨身份：TFS 来源 / Multica 原生 Issue ──

test("checkIdentity TFS 轨：tfs.id + tfs.type 齐全且 schema/kind 一致 → PASS", () => {
  const meta = {
    "tfs.id": 12345,
    "tfs.type": "Bug",
    "analysis.change_kind": "corrective",
    "analysis.change_ref": "some-change",
  };
  const check = checkIdentity(meta, "corrective-change");
  assert.equal(check.result, "PASS");
  assert.deepEqual(check.reasons, []);
});

test("checkIdentity 原生轨：无 tfs.* + change_kind=intentional + intentional schema → PASS", () => {
  const meta = {
    "analysis.change_kind": "intentional",
    "analysis.change_ref": "native-change",
  };
  const check = checkIdentity(meta, "intentional-change");
  assert.equal(check.result, "PASS");
  assert.deepEqual(check.reasons, []);
});

test("checkIdentity 原生轨：无 tfs.* + change_kind=corrective + corrective schema → PASS", () => {
  const meta = {
    "analysis.change_kind": "corrective",
    "analysis.change_ref": "native-fix",
  };
  const check = checkIdentity(meta, "corrective-change");
  assert.equal(check.result, "PASS");
  assert.deepEqual(check.reasons, []);
});

test("checkIdentity 原生轨：无 tfs.* 且 change_kind 缺失 → FAIL（要求 change_kind 分类）", () => {
  const meta = { "analysis.change_ref": "native-no-kind" };
  const check = checkIdentity(meta, "corrective-change");
  assert.equal(check.result, "FAIL");
  assert.ok(check.reasons.some((r) => r.includes("Multica 原生 Issue 的身份分类")));
});

test("checkIdentity 原生轨：corrective + intentional-change schema → FAIL（同 bug 类越界边界）", () => {
  const meta = {
    "analysis.change_kind": "corrective",
    "analysis.change_ref": "native-fix",
  };
  const check = checkIdentity(meta, "intentional-change");
  assert.equal(check.result, "FAIL");
  assert.ok(check.reasons.some((r) => r.includes("Multica 原生 corrective Issue + Intentional Change")));
});

test("checkIdentity TFS 轨回归：Bug + intentional-change → FAIL（TFS 边界不变）", () => {
  const meta = {
    "tfs.id": 1,
    "tfs.type": "Bug",
    "analysis.change_kind": "intentional",
    "analysis.change_ref": "x",
  };
  const check = checkIdentity(meta, "intentional-change");
  assert.equal(check.result, "FAIL");
  assert.ok(check.reasons.some((r) => r.includes("TFS Bug + Intentional Change")));
});

test("checkIdentity TFS 轨回归：tfs.type 无法分类 → FAIL（原生轨不兜底 TFS 事实）", () => {
  const meta = {
    "tfs.id": 1,
    "tfs.type": "Task",
    "analysis.change_kind": "intentional",
    "analysis.change_ref": "x",
  };
  const check = checkIdentity(meta, "intentional-change");
  assert.equal(check.result, "FAIL");
  assert.ok(check.reasons.some((r) => r.includes("tfs.type 缺失或不支持")));
});

test("checkIdentity schema 未知：原生 + change_kind 在位 → PASS；缺失 → FAIL", () => {
  assert.equal(checkIdentity({ "analysis.change_kind": "corrective" }, null).result, "PASS");
  const fail = checkIdentity({}, null);
  assert.equal(fail.result, "FAIL");
  assert.ok(fail.reasons.some((r) => r.includes("analysis.change_kind")));
});

// ── M5-1 preview-facts：只读投影校验（零写入）──

const VALID_DRAFT = {
  change_kind: "corrective",
  change_ref: "fix-1",
  verify_agent: { recommendation: "not_required", reason: "本地可验证", focus_refs: ["openspec/changes/fix-1/proposal.md"] },
};

test("projectPreviewMetadata：投影 stage 后事实，不改平台现状对象、不落盘", () => {
  const platformMeta: Record<string, unknown> = { "tfs.id": "123", "tfs.type": "Bug" };
  const { metadata, draft } = projectPreviewMetadata(platformMeta, VALID_DRAFT, "openspec/changes/fix-1/analysis-handoff.json");
  assert.equal(platformMeta["analysis.change_ref"], undefined);
  assert.equal(metadata["analysis.change_ref"], "fix-1");
  assert.equal(metadata["analysis.change_kind"], "corrective");
  assert.equal(metadata["analysis.verify_agent.recommendation"], "not_required");
  assert.equal(metadata["tfs.id"], "123");
  assert.equal(draft.change_ref, "fix-1");
  // 投影结果符合 draftMetadataEntries 语义（不含 gate）
  assert.equal("analysis.gate.result" in metadata, false);
});

test("projectPreviewMetadata：缺字段/draft 含 gate/非对象 均抛 PreconditionError", () => {
  assert.throws(
    () => projectPreviewMetadata({}, { change_kind: "corrective", change_ref: "x" }, "f.json"),
    (e: unknown) => e instanceof PreconditionError && /facts 字段缺失或非法/.test((e as Error).message),
  );
  assert.throws(
    () => projectPreviewMetadata({}, { ...VALID_DRAFT, gate: { result: "PASS", reasons_ref: "r" } }, "f.json"),
    (e: unknown) => e instanceof PreconditionError && /禁止含 gate/.test((e as Error).message),
  );
  assert.throws(
    () => projectPreviewMetadata({}, [], "f.json"),
    (e: unknown) => e instanceof PreconditionError && /不是 JSON 对象/.test((e as Error).message),
  );
});

test("validate CLI：--preview-facts 与 --out 冲突 / 缺值 → exit 64 且 stdout 空", () => {
  const cli = fileURLToPath(new URL("../../index.js", import.meta.url));
  const base = ["analysis", "validate", "--issue", "MULT-1", "--workspace-id", "ws", "--openspec-root", "root"];
  const conflict = spawnSync(process.execPath, [cli, ...base, "--preview-facts", "facts.json", "--out", "x.json"], { encoding: "utf8" });
  assert.equal(conflict.status, 64);
  assert.equal(conflict.stdout, "");
  assert.match(conflict.stderr, /--preview-facts 与 --out/);
  const missing = spawnSync(process.execPath, [cli, ...base, "--preview-facts", "--out", "x.json"], { encoding: "utf8" });
  assert.equal(missing.status, 64);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /--preview-facts 需要/);
});
