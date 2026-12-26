/**
 * dev warmup CLI 集成测试（EV-05 在线依赖预热）：
 * 仅临时目录、临时本地 Git 仓与 process.execPath 静态 fixture；不联网、不调用真实 Maven、
 * 不写 Evidence/Issue/TFS/远端 Git、不自动执行 dev validate。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function git(cwd, ...args) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} 失败: ${r.stderr}`);
  return r.stdout.trim();
}

function setupRepo(path, branch) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-b", branch);
  writeFileSync(join(path, "app.txt"), "init\n", "utf8");
  git(path, "add", ".");
  git(path, "commit", "-m", "init");
}

function entry(argv, extra = {}) {
  return {
    argv,
    timeout_ms: 30_000,
    env: {},
    toolchain: [{ name: "node", argv: [process.execPath, "--version"] }],
    fingerprint_env: [],
    ...extra,
  };
}

function fixture(t, quickScript, warmupExtra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rondo-dev-warmup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runDir = join(dir, "run");
  const workdir = join(runDir, "workdir");
  const spec = join(workdir, "spec");
  const app = join(workdir, "app");
  setupRepo(spec, "master");
  setupRepo(app, "dev");
  mkdirSync(join(workdir, ".multica", "project"), { recursive: true });
  writeFileSync(
    join(workdir, ".multica", "project", "resources.json"),
    JSON.stringify({
      project_id: "project-1",
      resources: [{ id: "r1", resource_type: "github_repo", resource_ref: { url: "https://example.test/spec.git" } }],
    }),
  );
  const script = join(dir, "check.mjs");
  writeFileSync(script, quickScript, "utf8");
  const hangScript = join(dir, "hang.mjs");
  writeFileSync(hangScript, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
setTimeout(() => {}, 30_000);
`, "utf8");
  const counter = join(dir, "counter.txt");
  const config = join(dir, "repo-registry.json");
  const registry = {
    spec_root_repo: "spec",
    runtime: { multica_cli: process.execPath, workspace_id: "ws-test" },
    registry: {
      app: {
        repo_path: "app",
        validation: {
          build: entry([process.execPath, script, counter], {
            online_warmup: {
              argv: [process.execPath, script, counter],
              timeout_ms: 1_000,
              ...warmupExtra,
            },
          }),
        },
      },
      noWarmup: {
        repo_path: "app",
        validation: { build: entry([process.execPath, script, counter]) },
      },
      missing: {
        repo_path: "does-not-exist",
        validation: {
          build: entry([process.execPath, script, counter], {
            online_warmup: { argv: [process.execPath, script, counter] },
          }),
        },
      },
    },
  };
  writeFileSync(config, JSON.stringify(registry), "utf8");
  const runCli = (args, cwd = workdir) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd, timeout: 60000 });
    assert.equal(r.error, undefined, r.error?.message);
    return r;
  };
  const baseArgs = ["dev", "warmup", "--config", config, "--issue", "MULT-1", "--repo", "app", "--check", "build"];
  return { dir, runDir, workdir, spec, app, script, hangScript, counter, config, registry, runCli, baseArgs };
}

function parseJson(r) {
  assert.doesNotMatch(r.stdout, /^[^{]/s, `stdout 必须只含 JSON: ${r.stdout.slice(0, 120)}`);
  return JSON.parse(r.stdout);
}

test("dev warmup 参数错误 exit 64（stdout 空），--help exit 0 且零执行", (t) => {
  const f = fixture(t, "process.stdout.write('noop');\n");
  const cases = [
    ["dev", "warmup", "--config", f.config],
    ["dev", "warmup", "--config", f.config, "--issue", "MULT-1", "--repo", "app", "--check", "deploy"],
    ["dev", "warmup", "--config", f.config, "--issue", "MULT-1", "--repo", "app", "--check", "build", "--command", "echo x"],
    ["dev", "warmup", "--config", f.config, "--issue", "MULT-1", "--repo", "app", "--check", "build", "extra"],
    ["dev", "warmup", "--config"],
    ["dev", "warmup", "--config", f.config, "--issue", "MULT-1", "--repo", "app", "--check", "build", "--root-repo"],
  ];
  for (const args of cases) {
    const r = f.runCli(args);
    assert.equal(r.status, 64, `${args.join(" ")} rc=${r.status} stderr=${r.stderr.slice(0, 120)}`);
    assert.equal(r.stdout, "");
  }
  const help = f.runCli(["dev", "warmup", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法: rondo dev warmup/);
  assert.match(help.stdout, /online_warmup/);
  assert.match(help.stdout, /不自动重试/);
  assert.equal(existsSync(join(f.runDir, "output")), false);
  assert.equal(existsSync(f.counter), false);
});

test("dev warmup 未登记/非法配置/未知仓库/缺 checkout 均 FAIL 2 且零执行", (t) => {
  const f = fixture(t, "process.stdout.write('noop');\n");
  const runWarmup = (config, repo = "app") => f.runCli([
    "dev", "warmup", "--config", config, "--issue", "MULT-1", "--repo", repo, "--check", "build",
  ]);

  let r = runWarmup(f.config, "noWarmup");
  assert.equal(r.status, 2, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  let out = parseJson(r);
  assert.equal(out.schema_version, "dev-warmup/v1");
  assert.equal(out.result, "FAIL");
  assert.equal(out.code, "online_warmup_not_registered");
  assert.equal(out.execution, undefined);

  const bad = join(f.dir, "bad-warmup.json");
  writeFileSync(bad, JSON.stringify({
    ...f.registry,
    registry: {
      app: {
        repo_path: "app",
        validation: {
          build: entry([process.execPath, f.script, f.counter], {
            online_warmup: { argv: ["sh", "-c", "mvn dependency:go-offline"] },
          }),
        },
      },
    },
  }));
  r = runWarmup(bad);
  assert.equal(r.status, 2);
  out = parseJson(r);
  assert.equal(out.code, "validation_config_invalid");
  assert.match(out.reasons.join(" "), /shell/);

  r = runWarmup(f.config, "nope");
  assert.equal(r.status, 2);
  out = parseJson(r);
  assert.equal(out.code, "repo_key_not_in_registry");

  r = runWarmup(join(f.dir, "missing.json"));
  assert.equal(r.status, 2);
  out = parseJson(r);
  assert.equal(out.code, "config_missing");

  r = runWarmup(f.config, "missing");
  assert.equal(r.status, 2);
  out = parseJson(r);
  assert.equal(out.code, "checkout_missing");
  assert.equal(existsSync(f.counter), false, "前置失败不得执行预热或检查");
  assert.equal(existsSync(join(f.runDir, "output")), false);
});

test("dev warmup PASS → 独立 warmup 记录、next_step 仅建议离线 validate 且不自动执行/不复用", (t) => {
  const f = fixture(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stdout.write("warmed\\n");
`);
  const first = f.runCli(f.baseArgs);
  assert.equal(first.status, 0, `stderr=${first.stderr}\nstdout=${first.stdout}`);
  const out1 = parseJson(first);
  assert.equal(out1.schema_version, "dev-warmup/v1");
  assert.equal(out1.kind, "online_dependency_warmup");
  assert.equal(out1.result, "PASS");
  assert.equal(out1.code, "warmup_succeeded");
  assert.equal(out1.execution, "executed");
  assert.equal(out1.persistence, "run_output");
  assert.deepEqual(out1.reuse, { eligible: false, reason: "online_warmup_not_reusable" });
  assert.equal(typeof out1.warmup_registration_digest, "string");
  assert.equal(out1.evidence_refs.length, 3);
  assert.equal(out1.record_path, out1.evidence_refs[0]);
  assert.equal(out1.timeout_ms, 1_000);
  assert.deepEqual(out1.next_step, {
    mode: "offline_first",
    action: "rerun_validation_offline",
    auto_executed: false,
    reason: "在线依赖预热已完成；显式恢复离线优先的 dev validate，不自动切换在线模式重试检查",
    command: "rondo dev validate --issue MULT-1 --repo app --check build",
  });
  assert.equal(existsSync(join(realpathSync.native(f.runDir), "output", "rondo", "validation", "MULT-1", "app", "build", "warmup")), true);
  assert.equal(existsSync(join(realpathSync.native(f.runDir), "output", "rondo", "validation", "MULT-1", "app", "build", out1.attempt_id)), false, "PASS 后不得自动执行 dev validate");
  assert.equal(readFileSync(f.counter, "utf8"), "x", "只执行一次预热，不自动 validate");
  const record = JSON.parse(readFileSync(out1.record_path, "utf8"));
  assert.equal(record.schema_version, "validation-warmup-record/v1");
  assert.equal(record.registration_digest, out1.warmup_registration_digest);
  assert.equal(record.classification, "PASS");
  assert.match(readFileSync(out1.log_path, "utf8"), /warmed/);
  assert.match(readFileSync(out1.log_path, "utf8"), /rondo online dependency warmup attempt/);
  assert.equal(first.stdout.includes("warmed"), false, "子进程 stdout 不污染 Rondo stdout");

  const second = f.runCli(f.baseArgs);
  assert.equal(second.status, 0);
  const out2 = parseJson(second);
  assert.equal(out2.execution, "executed");
  assert.notEqual(out2.record_path, out1.record_path);
  assert.equal(readFileSync(f.counter, "utf8"), "xx", "warmup PASS 不得复用或跳过");
  const warmupDir = join(realpathSync.native(f.runDir), "output", "rondo", "validation", "MULT-1", "app", "build", "warmup");
  assert.equal(readdirSync(warmupDir).length, 2);
});

test("dev warmup FAIL → dependency_unavailable exit 2，单次执行不自动重试/不切换模式", (t) => {
  const f = fixture(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stderr.write("dependency download failed\\n");
process.exit(1);
`);
  const r = f.runCli(f.baseArgs);
  assert.equal(r.status, 2, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = parseJson(r);
  assert.equal(out.result, "FAIL");
  assert.equal(out.code, "dependency_unavailable");
  assert.equal(out.exit_code, 1);
  assert.equal(out.execution, "executed");
  assert.equal(out.reuse.eligible, false);
  assert.match(out.reasons.join(" "), /不自动重试/);
  assert.match(out.reasons.join(" "), /-o\/-llr\/Profile/);
  assert.equal(out.next_step.mode, "stop");
  assert.equal(out.next_step.action, "manual_diagnosis");
  assert.equal(out.next_step.auto_executed, false);
  assert.equal(out.next_step.command, undefined);
  assert.equal(readFileSync(f.counter, "utf8"), "x", "FAIL 只执行一次");
  assert.match(readFileSync(out.log_path, "utf8"), /dependency download failed/);
});

test("dev warmup 超时 → UNKNOWN exit 3，清理有界且下一步停止", (t) => {
  const f = fixture(t, "process.stdout.write('noop');\n");
  const cfg = JSON.parse(readFileSync(f.config, "utf8"));
  cfg.registry.app.validation.build.online_warmup.argv = [process.execPath, f.hangScript, f.counter];
  writeFileSync(f.config, JSON.stringify(cfg), "utf8");
  const started = Date.now();
  const r = f.runCli(f.baseArgs);
  assert.equal(r.status, 3, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = parseJson(r);
  assert.equal(out.result, "UNKNOWN");
  assert.equal(out.code, "command_timeout");
  assert.equal(out.timed_out, true);
  assert.notEqual(out.cleanup.status, "unconfirmed", `cleanup=${JSON.stringify(out.cleanup)}`);
  assert.equal(out.next_step.mode, "stop");
  assert.equal(out.next_step.auto_executed, false);
  assert.equal(readFileSync(f.counter, "utf8"), "x", "超时不自动重试");
  assert.ok(Date.now() - started < 20_000, "超时清理不得悬挂");
});

test("dev warmup --root-repo 本地显式范围：临时诊断目录、不复用、不写 Run 输出", (t) => {
  const f = fixture(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stdout.write("local-warmed\\n");
`);
  const run = () => f.runCli([
    ...f.baseArgs, "--root-repo", f.spec,
  ], f.dir);
  const first = run();
  assert.equal(first.status, 0, `stderr=${first.stderr}\nstdout=${first.stdout}`);
  const out1 = parseJson(first);
  assert.equal(out1.result, "PASS");
  assert.equal(out1.execution, "executed");
  assert.equal(out1.persistence, "temporary");
  assert.equal(out1.reuse.eligible, false);
  assert.equal(out1.reuse.reason, "online_warmup_not_reusable");
  assert.equal(existsSync(join(f.runDir, "output")), false, "本地范围不得写 Run 输出目录");
  const second = run();
  assert.equal(second.status, 0);
  const out2 = parseJson(second);
  assert.equal(out2.execution, "executed");
  assert.equal(out2.persistence, "temporary");
  assert.notEqual(out2.record_path, out1.record_path);
  assert.equal(readFileSync(f.counter, "utf8"), "xx");
  rmSync(dirname(out1.record_path), { recursive: true, force: true });
  rmSync(dirname(out2.record_path), { recursive: true, force: true });
});

test("dev schema 包含 dev warmup 契约", (t) => {
  const f = fixture(t, "process.stdout.write('noop');\n");
  const r = f.runCli(["dev", "schema", "--json"]);
  assert.equal(r.status, 0);
  const schema = parseJson(r);
  assert.ok(schema.commands["dev warmup"]);
  assert.match(schema.commands["dev warmup"].side_effects, /不接入完成门禁默认路径/);
  assert.equal(schema.commands["dev warmup"].read_only, undefined);
});
