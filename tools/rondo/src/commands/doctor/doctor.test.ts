import test from "node:test";
import assert from "node:assert/strict";
import { aggregate } from "./doctor.js";
import { selectChecks } from "./checks/registry.js";
import { runProbe } from "./probe.js";

test("必检项未实际完成时不得通过门禁", () => {
  for (const result of ["SKIP", "INFO", "WARN", "FAIL"] as const) {
    assert.equal(aggregate({ require: ["workflow_statuses"] }, [{ name: "workflow_statuses", level: "WARN", result, detail: "fixture" }]).exitCode, 2);
  }
  assert.equal(aggregate({}, [{ name: "offline", level: "WARN", result: "WARN", detail: "fixture" }]).exitCode, 0);
});

test("单选版本一致性检查时自动包含版本探测依赖", () => {
  assert.deepEqual(selectChecks(["version_alignment"]).map(c => c.name), ["openspec_cli", "version_alignment"]);
});

test("仓/平台级检查挂 opt-in：默认面（用户机器体检）不含，--require 可点名召回", () => {
  const defaults = selectChecks().map((c) => c.name);
  // 用户修不了的项不进默认面（病灶在仓/平台，remediation 指向管理员动作）
  for (const n of ["openspec_root", "repo_registry", "workflow_statuses"]) {
    assert.ok(!defaults.includes(n), `${n} 不应在默认面`);
  }
  // 用户可处置的机器级项留在默认面
  for (const n of ["node_runtime", "git", "path_precedence", "tfs_config"]) {
    assert.ok(defaults.includes(n), `${n} 应在默认面`);
  }
  // --require 点名 opt-in 项不受限（HEY-37 防线走 CI/管理员体检出口）
  assert.deepEqual(selectChecks(["openspec_root", "repo_registry", "workflow_statuses"]).map((c) => c.name),
    ["openspec_root", "repo_registry", "workflow_statuses"]);
});

test("探测参数中的空格和 shell 元字符必须原样传递", async () => {
  const value = 'profile name&echo INJECTED|x%PATH%"';
  const result = await runProbe(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", value], { timeoutMs: 5000, shell: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [value]);
});

test("超时探测返回失败，不能当成正常退出", async () => {
  const result = await runProbe(process.execPath, ["-e", "setTimeout(()=>{}, 10000)"], { timeoutMs: 50 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
});

test("硬护栏：孙进程持有 stdout 管道不放时，探测也必须在超时边界返回（2026-11-22 corepack 按需下载挂死实证）", async () => {
  // 复现：直接子进程 spawn 一个 stdio:inherit 的 detached 孙进程后立即退出——
  // 孙进程持有管道 6s 期间 execa 等管道关闭，timeout 杀子进程于事无补（旧实现挂到 6s+）。
  // 硬护栏应在 timeoutMs+500ms（≈1s）强制返回 timedOut。
  const t0 = Date.now();
  const result = await runProbe(process.execPath, [
    "-e",
    "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},6000)'],{stdio:'inherit',detached:true}).unref()",
  ], { timeoutMs: 500 });
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.ok(elapsed < 4000, `elapsed=${elapsed}ms 越过护栏边界（孙进程 6s 才放管道）`);
});
