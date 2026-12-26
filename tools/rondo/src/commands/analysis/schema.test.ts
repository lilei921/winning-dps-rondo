/**
 * analysis schema 子命令单测（M4-2）：--section 按需输出顶层小节、未知/缺值用法错误。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analysisSchemaDocument } from "./contract.js";
import { resolveSchemaSection } from "./schema.js";

const CLI = fileURLToPath(new URL("../../index.js", import.meta.url));

function run(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

test("resolveSchemaSection：合法顶层键返回值，未知键给出可用列表", () => {
  const doc = analysisSchemaDocument() as Record<string, unknown>;
  const ok = resolveSchemaSection(doc, "triage_schema");
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.value, doc.triage_schema);
  const bad = resolveSchemaSection(doc, "nope");
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.ok(bad.available.includes("triage_schema"));
});

test("analysis schema 无 --section：与完整文档一致且合法 JSON", () => {
  const r = run(["analysis", "schema"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), JSON.parse(JSON.stringify(analysisSchemaDocument())));
});

test("analysis schema --section triage_schema：合法 JSON、≈1,952 字符、仅该小节；stdout 仅 JSON", () => {
  const doc = analysisSchemaDocument() as Record<string, unknown>;
  const r = run(["analysis", "schema", "--section", "triage_schema"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), JSON.parse(JSON.stringify(doc.triage_schema)));
  assert.ok(r.stdout.trim().length <= 2048, `字符数 ${r.stdout.trim().length}`);
  assert.equal(r.stdout.includes("\"facts_schema\""), false);
});

test("analysis schema 用法错误：未知 section / 缺值 → exit 64、stdout 空、stderr 可用列表", () => {
  const unknown = run(["analysis", "schema", "--section", "nope"]);
  assert.equal(unknown.status, 64);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /可用:/);
  assert.match(unknown.stderr, /triage_schema/);

  const missing = run(["analysis", "schema", "--section"]);
  assert.equal(missing.status, 64);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /--section/);
});

test("analysis schema --help：exit 0 且说明 --section 与按需读取", () => {
  const r = run(["analysis", "schema", "--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--section/);
  assert.match(r.stdout, /triage_schema/);
});
