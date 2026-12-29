/**
 * help exit 0 契约（rll5-replay-remediation-plan M5，F5）。
 *
 * 正常 help 求助返回 0（stdout 出用法），不再污染工具失败指标；
 * 缺必填参数仍是 64（stderr 出用法）——行为守卫，防止本修复把用法错误也放成 0。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

const CASES = [
  { name: "pr prepare", args: ["pr", "prepare"] },
];

for (const c of CASES) {
  test(`${c.name} --help → exit 0，stdout 出用法`, () => {
    const r = run([...c.args, "--help"]);
    assert.equal(r.status, 0, `stderr: ${r.stderr.slice(0, 300)}`);
    assert.match(r.stdout, /用法|usage/i);
  });

  test(`${c.name} 缺必填参数 → exit 64（行为守卫）`, () => {
    const r = run(c.args);
    assert.equal(r.status, 64, `stdout: ${r.stdout.slice(0, 300)}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /用法|usage|required option/i);
  });
}

test("workitem record --help 提供完整补录计划格式，无需 Runtime 或 TFS 连接", () => {
  const r = run(["workitem", "record", "--help"]);
  assert.equal(r.status, 0, r.stderr);
  const json = r.stdout.match(/补录计划 JSON 示例[^\n]*\n(\{[\s\S]*?\n\})/);
  assert.ok(json, r.stdout);
  const plan = JSON.parse(json[1]);
  assert.deepEqual(Object.keys(plan), ["title", "description", "fields", "task_fields", "pr_urls", "commit_urls", "tasks"]);
  assert.equal(typeof plan.fields["RaD.Center"], "string");
  assert.equal(typeof plan.task_fields["System.Tags"], "string");
  assert.deepEqual(Object.keys(plan.tasks[0]), ["summary", "description", "estimate_hours", "commits"]);
  assert.match(plan.tasks[0].commits[0].sha, /^[0-9a-f]{40}$/);
  assert.ok(plan.commit_urls[0].endsWith(plan.tasks[0].commits[0].sha));
  for (const key of ["--inspect", "--plan", "repo_key", "owners", "completed_hours"]) assert.ok(r.stdout.includes(key), key);
});

test("workitem record 恢复须明确模式，计划与模式不混用", () => {
  for (const flags of [[], ["--mode","requirement","--plan","plan.json"]]) {
    const r=run(["workitem","record",...flags]);
    assert.equal(r.status,2,r.stderr);
    assert.match(JSON.parse(r.stdout).reason,/--mode/);
  }
});
