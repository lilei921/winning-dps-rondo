/**
 * M6-5：runtime resolve-root-repo --help/-h 对齐帮助约定（exit 0 输出用法），
 * 正常解析/输出/退出码逐字节保持不变。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../index.js", import.meta.url));

function run(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

test("resolve-root-repo --help/-h：exit 0，stdout 输出用法且 stderr 为空，不需要 --config", () => {
  for (const flag of ["--help", "-h"]) {
    const r = run(["runtime", "resolve-root-repo", flag]);
    assert.equal(r.status, 0, `${flag} stderr=${r.stderr}`);
    assert.equal(r.stderr, "");
    assert.match(r.stdout, /用法: rondo runtime resolve-root-repo --config <repo-registry\.json>/);
    assert.match(r.stdout, /--issue <KEY> \| --project-id <id> \| --root-repo <path>/);
    assert.match(r.stdout, /--help \/ -h/);
  }
});

test("resolve-root-repo 缺必填参数仍 exit 64（用法走 stderr，stdout 纯净）", () => {
  const r = run(["runtime", "resolve-root-repo"]);
  assert.equal(r.status, 64);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /用法: rondo runtime resolve-root-repo --config <repo-registry\.json>/);
});

test("resolve-root-repo 未知参数仍 exit 3 JSON unknown；正常 --root-repo 输出 JSON 不变", (t) => {
  const unknown = run(["runtime", "resolve-root-repo", "--bogus"]);
  assert.equal(unknown.status, 3);
  assert.equal(JSON.parse(unknown.stdout).unknown, true);

  const dir = mkdtempSync(join(tmpdir(), "rondo-resolve-root-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rootRepo = join(dir, "root");
  mkdirSync(join(rootRepo, "docs", "config"), { recursive: true });
  mkdirSync(join(rootRepo, "openspec", "changes"), { recursive: true });
  writeFileSync(join(rootRepo, "docs", "config", "repo-context.yaml"), 'version: "0.7.0"\n', "utf8");
  const init = spawnSync("git", ["init", "-q", rootRepo], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", cwd: rootRepo });
  assert.equal(top.status, 0, top.stderr);
  const canonicalRoot = top.stdout.trim();
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: { multica_cli: "multica", workspace_id: "ws-test" },
    registry: {},
  }), "utf8");
  const ok = run(["runtime", "resolve-root-repo", "--config", cfg, "--root-repo", rootRepo]);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.equal(ok.stderr.includes("fatal"), false, ok.stderr);
  const body = JSON.parse(ok.stdout);
  assert.deepEqual(Object.keys(body).sort(), ["openspec_root", "project_id", "repo_context", "root_repo", "source"]);
  assert.equal(body.root_repo, canonicalRoot);
  assert.equal(body.repo_context, join(canonicalRoot, "docs", "config", "repo-context.yaml"));
});
