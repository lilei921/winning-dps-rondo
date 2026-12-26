/**
 * analysis repos 子命令单测（M4-2）：只读紧凑清单、排序与错误退出码。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { compactRepoIdentities } from "./repos.js";

const CLI = fileURLToPath(new URL("../../index.js", import.meta.url));

function run(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

const FIXTURE = {
  runtime: { multica_cli: "multica" },
  registry: {
    "zeta-repo": { repo_path: "winning-zeta", repo_url: "https://secret.example/zeta", tfs_repo: "winning-zeta", tfs_project: "Proj Z" },
    "alpha-repo": { repo_path: "winning-alpha", repo_url: "https://secret.example/alpha", tfs_repo: "winning-alpha", tfs_project: "Proj A" },
    "no-project": { repo_path: "winning-np", repo_url: "https://secret.example/np", tfs_repo: "winning-np" },
  },
};

test("compactRepoIdentities：按 repo_id 排序、只保留身份字段（不含 URL/凭据）、缺 project 回落 tfs_repo", () => {
  const out = compactRepoIdentities(FIXTURE);
  assert.deepEqual(out, [
    { repo_id: "alpha-repo", repo_path: "winning-alpha", tfs_project: "Proj A" },
    { repo_id: "no-project", repo_path: "winning-np", tfs_project: "winning-np" },
    { repo_id: "zeta-repo", repo_path: "winning-zeta", tfs_project: "Proj Z" },
  ]);
  assert.equal(JSON.stringify(out).includes("secret.example"), false);
});

test("compactRepoIdentities：根/registry/entry/repo_path 非法 throw", () => {
  assert.throws(() => compactRepoIdentities(null));
  assert.throws(() => compactRepoIdentities({}));
  assert.throws(() => compactRepoIdentities({ registry: [] }));
  assert.throws(() => compactRepoIdentities({ registry: { a: "x" } }));
  assert.throws(() => compactRepoIdentities({ registry: { a: { repo_path: " " } } }));
});

test("analysis repos --config：输出紧凑数组，stdout 仅 JSON", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-repos-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = join(dir, "repo-registry.json");
  writeFileSync(cfg, JSON.stringify(FIXTURE), "utf8");
  const r = run(["analysis", "repos", "--config", cfg]);
  assert.equal(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.ok(Array.isArray(body));
  assert.equal(body.length, 3);
  assert.deepEqual(Object.keys(body[0]).sort(), ["repo_id", "repo_path", "tfs_project"]);
  assert.equal(r.stdout.includes("repo_url"), false);
});

test("analysis repos 错误路径：缺失/非法 JSON/缺 registry → exit 2 JSON FAIL；缺 --config → 64", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-repos-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, "nope.json");
  const rMissing = run(["analysis", "repos", "--config", missing]);
  assert.equal(rMissing.status, 2);
  assert.equal(JSON.parse(rMissing.stdout).code, "config_missing");

  const badJson = join(dir, "bad.json");
  writeFileSync(badJson, "{bad", "utf8");
  const rBad = run(["analysis", "repos", "--config", badJson]);
  assert.equal(rBad.status, 2);
  assert.equal(JSON.parse(rBad.stdout).code, "config_invalid");

  const noRegistry = join(dir, "noreg.json");
  writeFileSync(noRegistry, "{}", "utf8");
  const rNoReg = run(["analysis", "repos", "--config", noRegistry]);
  assert.equal(rNoReg.status, 2);
  assert.equal(JSON.parse(rNoReg.stdout).code, "config_invalid");

  const usage = run(["analysis", "repos"]);
  assert.equal(usage.status, 64);
  assert.equal(usage.stdout, "");
});

test("analysis repos --help：exit 0 输出用法", () => {
  const r = run(["analysis", "repos", "--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--config/);
});
