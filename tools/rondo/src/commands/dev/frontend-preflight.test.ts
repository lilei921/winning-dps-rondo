import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CmdResult, RunCommandOptions } from "../../clients/spawn.js";
import {
  evaluateNodeEngine,
  FRONTEND_PROBE_ENV,
  FRONTEND_STATUSES,
  inspectFrontendPreflight,
  sameStoreVolume,
} from "./frontend-preflight.js";

type Runner = (cmd: string[], cwd?: string, opts?: RunCommandOptions) => CmdResult;

function fixture(t: TestContext, { modules = true, manifest = true } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "rondo-frontend-preflight-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (manifest) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      packageManager: "pnpm@12.5.1",
      dependencies: { vue: "^2.6.14" },
    }));
    writeFileSync(join(dir, "pnpm-lock.yaml"), [
      "lockfileVersion: '9.0'", "importers:", "  .:", "    dependencies:",
      "      vue:", "        specifier: ^2.6.14", "        version: 2.6.14", "",
    ].join("\n"));
  }
  if (modules) {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".modules.yaml"), [
      "nodeLinker: isolated", "packageManager: pnpm@12.5.1", "pendingBuilds: []", "",
    ].join("\n"));
  }
  return dir;
}

function healthyRunner(store: string, calls: string[][] = []): Runner {
  return (cmd, _cwd, opts) => {
    calls.push(cmd);
    assert.deepEqual(opts?.envOverrides, FRONTEND_PROBE_ENV);
    assert.ok(opts?.timeoutMs && opts.timeoutMs <= 12_000);
    const stdout = cmd[0] === "node" ? "v22.0.0\n"
      : cmd[0] === "corepack" ? "0.34.5\n"
        : cmd[1] === "--version" ? "12.5.1\n" : `${store}\n`;
    return { status: 0, stdout, stderr: "" };
  };
}

function inspect(
  dir: string,
  runner: Runner = healthyRunner(join(dir, "store")),
  platform: NodeJS.Platform = process.platform,
  stat?: typeof statSync,
) {
  return inspectFrontendPreflight({
    issue: "MULT-1", configPath: join(dir, "registry.json"), repoKey: "web",
    checkoutPath: dir, rootRepo: dir, rootSource: "test",
  }, { runner, platform, ...(stat ? { stat } : {}) });
}

function codes(payload: Record<string, unknown>): string[] {
  return (payload.errors as Array<{ code: string }>).map(error => error.code);
}

test("frontend preflight：ready 只执行四个有界禁网探测，不安装或写配置", (t) => {
  const dir = fixture(t);
  const calls: string[][] = [];
  const { payload, exitCode } = inspect(dir, healthyRunner(join(dir, "store"), calls));
  assert.equal(exitCode, 0);
  assert.equal(payload.result, "PASS");
  assert.equal(payload.status, "ready");
  assert.equal(payload.schema_version, "dev-preflight-frontend/v1");
  assert.equal(payload.read_only, true);
  assert.deepEqual(calls, [
    ["node", "--version"], ["corepack", "--version"],
    ["pnpm", "--version"], ["pnpm", "store", "path"],
  ]);
  assert.ok(!calls.flat().some(arg => ["install", "exec", "prepare", "prune"].includes(arg)));
});

test("frontend preflight：冷 worktree 是 install_required，不猜 needs_online", (t) => {
  const dir = fixture(t, { modules: false });
  const { payload, exitCode } = inspect(dir);
  assert.equal(exitCode, 0);
  assert.equal(payload.status, "install_required");
  assert.match(String(payload.recommended_command), /--frozen-lockfile --prefer-offline/);
  assert.ok(FRONTEND_STATUSES.includes("needs_online"));
});

test("frontend preflight：pnpm 配置与项目双文档选择唯一项目 importer", (t) => {
  const dir = fixture(t);
  const project = readFileSync(join(dir, "pnpm-lock.yaml"), "utf8");
  const config = [
    "---", "lockfileVersion: '9.0'", "importers:", "  .:",
    "    packageManagerDependencies:", "      pnpm:", "        specifier: 12.5.1",
    "        version: 12.5.1", "",
  ].join("\n");
  writeFileSync(join(dir, "pnpm-lock.yaml"), config + "---\n" + project);
  const { payload, exitCode } = inspect(dir);
  assert.equal(exitCode, 0);
  assert.equal(payload.status, "ready");
  assert.equal((payload.lockfile as Record<string, unknown>).documents_checked, 2);
  assert.equal((payload.lockfile as Record<string, unknown>).selected_document, 2);
});

test("frontend preflight：多个项目文档匹配时 UNKNOWN，不猜测选择", (t) => {
  const dir = fixture(t);
  const project = readFileSync(join(dir, "pnpm-lock.yaml"), "utf8");
  writeFileSync(join(dir, "pnpm-lock.yaml"), project + "---\n" + project);
  const { payload, exitCode } = inspect(dir);
  assert.equal(exitCode, 3);
  assert.equal(payload.status, "unknown");
  assert.ok(codes(payload).includes("lockfile_unparseable"));
  assert.match(JSON.stringify(payload.errors), /无法唯一选择/);
});

test("frontend preflight：锁文件 YAML 错误保留行号且不回显源文", (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters: [secret-source\n");
  const { payload, exitCode } = inspect(dir);
  assert.equal(exitCode, 3);
  assert.ok(codes(payload).includes("lockfile_unparseable"));
  assert.match(JSON.stringify(payload.errors), /第 3 行/);
  assert.doesNotMatch(JSON.stringify(payload), /secret-source/);
});

test("frontend preflight：未检出与缺必要清单分别分类，均不运行探测", (t) => {
  const dir = fixture(t, { manifest: false });
  let reads = 0;
  const runner: Runner = () => { reads += 1; return { status: 0, stdout: "", stderr: "" }; };
  const missing = inspect(dir, runner);
  assert.equal(missing.payload.status, "missing_env");
  assert.ok(codes(missing.payload).includes("package_json_missing"));
  const absent = inspect(join(dir, "absent"), runner);
  assert.equal(absent.payload.status, "repo_not_checked_out");
  assert.equal(reads, 0);
});

test("frontend preflight：shim 失败与未预热区分，错误正文不泄漏", (t) => {
  const dir = fixture(t);
  const broken = inspect(dir, (cmd, cwd, opts) => {
    if (cmd[0] === "pnpm") throw new Error("命令无法执行: pnpm: https://user:secret@example.test");
    return healthyRunner(join(dir, "store"))(cmd, cwd, opts);
  });
  assert.equal(broken.payload.status, "missing_env");
  assert.ok(codes(broken.payload).includes("pnpm_shim_broken"));
  const cold = inspect(dir, (cmd, cwd, opts) => {
    if (cmd[0] === "pnpm") return { status: 1, stdout: "", stderr: "COREPACK_ENABLE_NETWORK=0 download required; PAT=secret" };
    return healthyRunner(join(dir, "store"))(cmd, cwd, opts);
  });
  assert.equal(cold.payload.status, "environment_not_ready");
  assert.ok(codes(cold.payload).includes("pnpm_not_prewarmed"));
  assert.doesNotMatch(JSON.stringify([broken.payload, cold.payload]), /secret|PAT=/);
});

test("frontend preflight：pnpm 版本与 lockfile specifier 必须匹配声明", (t) => {
  const dir = fixture(t);
  const wrongVersion = inspect(dir, (cmd, cwd, opts) => {
    const result = healthyRunner(join(dir, "store"))(cmd, cwd, opts);
    return cmd[0] === "pnpm" && cmd[1] === "--version" ? { ...result, stdout: "11.0.0\n" } : result;
  });
  assert.equal(wrongVersion.payload.status, "environment_not_ready");
  assert.ok(codes(wrongVersion.payload).includes("pnpm_version_mismatch"));
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  pkg.dependencies.vue = "^2.7.0";
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  const mismatch = inspect(dir);
  assert.equal(mismatch.payload.status, "environment_not_ready");
  assert.ok(codes(mismatch.payload).includes("lockfile_mismatch"));
});

test("frontend preflight：hoisted、allowBuilds 占位和 Store 跨卷 fail-closed", (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, ".npmrc"), "node-linker=hoisted\n");
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "allowBuilds:\n  esbuild: set this to true or false\n");
  const { payload } = inspect(dir);
  assert.equal(payload.status, "environment_not_ready");
  assert.ok(codes(payload).includes("node_linker_mismatch"));
  assert.ok(codes(payload).includes("ignored_builds_unresolved"));
  assert.equal(sameStoreVolume("C:\\work\\web", "D:\\pnpm-store", "win32"), false);
  const devStat = ((path: string) => ({ dev: path.startsWith("/mnt") ? 2 : 1 })) as unknown as typeof statSync;
  assert.equal(sameStoreVolume("/work/web", "/mnt/pnpm-store", "linux", devStat), false);
});

test("frontend preflight：Store 跨卷输出确定错误码", (t) => {
  const dir = fixture(t);
  const windows = process.platform === "win32";
  const crossStat = ((path: string) => path.startsWith("/mnt")
    ? { dev: Number(statSync(dir).dev) + 1 }
    : statSync(path)) as unknown as typeof statSync;
  const { payload } = inspect(
    dir,
    healthyRunner(windows ? "D:\\pnpm-store" : "/mnt/pnpm-store"),
    windows ? "win32" : "linux",
    windows ? undefined : crossStat,
  );
  assert.equal(payload.status, "environment_not_ready");
  assert.ok(codes(payload).includes("store_cross_volume"));
});

test("frontend preflight：超时和不可解析安装状态均为 UNKNOWN/3", (t) => {
  const dir = fixture(t);
  const timeout = inspect(dir, () => { throw new Error("命令超时（8000ms）: node"); });
  assert.equal(timeout.exitCode, 3);
  assert.equal(timeout.payload.result, "UNKNOWN");
  assert.equal(timeout.payload.status, "unknown");
  assert.ok(codes(timeout.payload).includes("command_timeout"));
  rmSync(join(dir, "node_modules", ".modules.yaml"));
  const installUnknown = inspect(dir);
  assert.equal(installUnknown.exitCode, 3);
  assert.ok(codes(installUnknown.payload).includes("install_state_unknown"));
});

test("frontend preflight：Node engines 只判定可靠窄表达式", () => {
  assert.equal(evaluateNodeEngine(">=18 <23", "22.0.0"), true);
  assert.equal(evaluateNodeEngine(">=18 <23", "16.20.0"), false);
  assert.equal(evaluateNodeEngine(">=20 || >=18 <20", "18.19.0"), true);
  assert.equal(evaluateNodeEngine("^22.0.0", "22.1.0"), null);
  assert.equal(evaluateNodeEngine("18", "18.19.0"), null);
  assert.equal(evaluateNodeEngine(">18", "18.19.0"), null);
});
