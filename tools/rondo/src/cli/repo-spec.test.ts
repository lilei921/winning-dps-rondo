/**
 * repo-spec.ts 单测：--repos 解析的 fail-closed 校验（title 语义不外推、SHA 必须完整）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRepoSpecs, parseRepoSpecsFile, REPO_SPEC_FILE_HINT } from "./repo-spec.js";

const SHA = "a".repeat(40);

test("内联 JSON：合法条目原样保留可选字段", () => {
  const specs = parseRepoSpecs(JSON.stringify([
    { repo: "backend", candidate_commit: SHA, title: "fix: x", source_branch: "feat/1", target_branch: "dev" },
  ]));
  assert.deepEqual(specs, [{
    repo: "backend", candidate_commit: SHA, title: "fix: x", source_branch: "feat/1", target_branch: "dev",
    description: undefined,
  }]);
});

test("短 SHA → 拒绝且带文件模式 hint", () => {
  assert.throws(() => parseRepoSpecs(JSON.stringify([{ repo: "r", candidate_commit: "abc123", title: "t" }])),
    (err: Error) => /40 位完整 SHA/.test(err.message) && err.message.includes(REPO_SPEC_FILE_HINT));
});

test("缺 title → 拒绝（title 只能由 Engineer 提供）", () => {
  assert.throws(() => parseRepoSpecs(JSON.stringify([{ repo: "r", candidate_commit: SHA }])), /缺少 title/);
});

test("重复 repo → 拒绝", () => {
  assert.throws(() => parseRepoSpecs(JSON.stringify([
    { repo: "r", candidate_commit: SHA, title: "t" },
    { repo: "r", candidate_commit: SHA, title: "t2" },
  ])), /重复 repo/);
});

test("非数组 → 拒绝", () => {
  assert.throws(() => parseRepoSpecs(JSON.stringify({ repo: "r" })), /必须是 JSON 数组/);
});

test("内联 JSON 语法错误（反斜杠转义）→ 拒绝并提示 --repos-file", () => {
  assert.throws(() => parseRepoSpecs('[{"repo":"r","candidate_commit":"' + SHA + '","title":"t","description":"C:\\temp\\x.md"}]'), (err: Error) => {
    assert.match(err.message, /JSON 解析失败/);
    assert.ok(err.message.includes(REPO_SPEC_FILE_HINT));
    assert.match(err.message, /--repos-file/);
    return true;
  });
});

test("--repos 传 JSON 文件路径兼容读取", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-repo-spec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "repos.json");
  writeFileSync(file, JSON.stringify([
    { repo: "app", candidate_commit: SHA, title: "feat: x", description: "C:\\temp\\desc.md" },
  ]), "utf8");
  const specs = parseRepoSpecs(file);
  assert.equal(specs.length, 1);
  assert.equal(specs[0].repo, "app");
  assert.equal(specs[0].description, "C:\\temp\\desc.md");
});

test("parseRepoSpecsFile：文件模式读取合法 JSON 数组并保留可选字段", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-repo-spec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "repos.json");
  writeFileSync(file, JSON.stringify([
    { repo: "backend", candidate_commit: SHA, title: "fix: x", source_branch: "feat/1", target_branch: "dev", description: "C:\\d\\p.md" },
  ]), "utf8");
  const specs = parseRepoSpecsFile(file);
  assert.deepEqual(specs, [{
    repo: "backend", candidate_commit: SHA, title: "fix: x", source_branch: "feat/1", target_branch: "dev",
    description: "C:\\d\\p.md",
  }]);
});

test("parseRepoSpecsFile：缺文件/非法 JSON/空路径分别报错并带 hint", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-repo-spec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => parseRepoSpecsFile(join(dir, "missing.json")), (err: Error) => {
    assert.match(err.message, /文件不存在/);
    assert.match(err.message, /--repos-file/);
    return true;
  });
  assert.throws(() => parseRepoSpecsFile("  "), /--repos-file 需要 JSON 文件路径/);
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{not json", "utf8");
  assert.throws(() => parseRepoSpecsFile(bad), (err: Error) => {
    assert.match(err.message, /--repos-file JSON 解析失败/);
    assert.ok(err.message.includes(REPO_SPEC_FILE_HINT));
    return true;
  });
  const empty = join(dir, "empty.json");
  writeFileSync(empty, "[]", "utf8");
  assert.deepEqual(parseRepoSpecsFile(empty), []);
});

test("parseRepoSpecsFile：条目校验失败（短 SHA/缺 title）仍 fail-closed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-repo-spec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "repos.json");
  writeFileSync(file, JSON.stringify([{ repo: "r", candidate_commit: "abc", title: "t" }]), "utf8");
  assert.throws(() => parseRepoSpecsFile(file), /40 位完整 SHA/);
  writeFileSync(file, JSON.stringify([{ repo: "r", candidate_commit: SHA }]), "utf8");
  assert.throws(() => parseRepoSpecsFile(file), /缺少 title/);
});
