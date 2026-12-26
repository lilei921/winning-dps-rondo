/**
 * dev validate CLI 集成测试（M4 验证 Runner MVP）：
 * 仅使用临时目录、临时本地 Git 仓与 process.execPath 静态 fixture；
 * 不调用真实业务依赖、真实 Multica/TFS、不发布 workspace sync、不写 Evidence。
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

function setupRepo(path, branch, files = { "README.md": "# init\n" }) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-b", branch);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(path, name), content, "utf8");
  git(path, "add", ".");
  git(path, "commit", "-m", "init");
}

function validationEntry(argv, extra = {}) {
  return {
    argv,
    timeout_ms: 30_000,
    env: {},
    toolchain: [{ name: "node", argv: [process.execPath, "--version"] }],
    fingerprint_env: [],
    ...extra,
  };
}

/** Run 布局：<dir>/run/workdir/{spec,app,.multica/project/resources.json} */
function runFixture(t, scriptBody, validateExtra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rondo-dev-validate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runDir = join(dir, "run");
  const workdir = join(runDir, "workdir");
  const spec = join(workdir, "spec");
  const app = join(workdir, "app");
  setupRepo(spec, "master", { "README.md": "# root\n" });
  setupRepo(app, "dev", { "app.txt": "init\n" });
  mkdirSync(join(workdir, ".multica", "project"), { recursive: true });
  writeFileSync(
    join(workdir, ".multica", "project", "resources.json"),
    JSON.stringify({
      project_id: "project-1",
      resources: [{ id: "r1", resource_type: "github_repo", resource_ref: { url: "https://example.test/spec.git" } }],
    }),
  );
  const script = join(dir, "check.mjs");
  writeFileSync(script, scriptBody, "utf8");
  const counter = join(dir, "counter.txt");
  const config = join(dir, "repo-registry.json");
  writeFileSync(
    config,
    JSON.stringify({
      spec_root_repo: "spec",
      runtime: { multica_cli: process.execPath, workspace_id: "ws-test" },
      registry: {
        app: {
          repo_path: "app",
          validation: {
            build: validationEntry([process.execPath, script, counter], validateExtra),
          },
        },
        missing: {
          repo_path: "does-not-exist",
          validation: {
            build: validationEntry([process.execPath, script, counter]),
          },
        },
      },
    }),
  );
  const runCli = (args, cwd = workdir) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd, timeout: 60000 });
    assert.equal(r.error, undefined, r.error?.message);
    return r;
  };
  const baseArgs = ["dev", "validate", "--config", config, "--issue", "MULT-1", "--repo", "app", "--check", "build"];
  return { dir, runDir, workdir, spec, app, script, counter, config, runCli, baseArgs };
}

function parseJson(r) {
  assert.doesNotMatch(r.stdout, /^[^{]/s, `stdout 必须只含 JSON: ${r.stdout.slice(0, 120)}`);
  return JSON.parse(r.stdout);
}

test("dev validate 参数错误 exit 64（stdout 空），--help exit 0 且不产生输出", (t) => {
  const f = runFixture(t, "process.stdout.write('noop');\n");
  const cases = [
    ["dev", "validate", "--config", f.config],
    ["dev", "validate", "--config", f.config, "--issue", "MULT-1", "--repo", "app", "--check", "deploy"],
    ["dev", "validate", "--config", f.config, "--issue", "MULT-1", "--repo", "app", "--check", "build", "--command", "echo x"],
    ["dev", "validate", "--config", f.config, "--issue", "MULT-1", "--repo", "app", "--check", "build", "extra"],
    ["dev", "validate", "--config"],
    ["dev", "validate", "--config", f.config, "--issue", "MULT-1", "--repo", "app", "--check", "build", "--root-repo"],
  ];
  for (const args of cases) {
    const r = f.runCli(args);
    assert.equal(r.status, 64, `${args.join(" ")} rc=${r.status} stdout=${r.stdout.slice(0, 200)} stderr=${r.stderr.slice(0, 200)}`);
    assert.equal(r.stdout, "");
  }
  const help = f.runCli(["dev", "validate", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法: rondo dev validate/);
  assert.match(help.stdout, /--check <lint\|build\|compile\|test>/);
  assert.equal(existsSync(join(f.runDir, "output")), false);
  assert.equal(existsSync(f.counter), false);
});

test("dev validate 未登记/未知仓库/非法配置/缺配置/缺 checkout 均 FAIL 2", (t) => {
  const f = runFixture(t, "process.stdout.write('noop');\n");
  const cfg = JSON.parse(readFileSync(f.config, "utf8"));

  const noValidation = join(f.dir, "no-validation.json");
  writeFileSync(noValidation, JSON.stringify({ ...cfg, registry: { app: { repo_path: "app" } } }));
  let r = f.runCli(["dev", "validate", "--config", noValidation, "--issue", "MULT-1", "--repo", "app", "--check", "build"]);
  assert.equal(r.status, 2);
  let out = parseJson(r);
  assert.equal(out.schema_version, "dev-validate/v1");
  assert.equal(out.result, "FAIL");
  assert.equal(out.code, "validation_not_registered");
  assert.equal(out.execution, undefined);

  r = f.runCli([
    "dev", "validate", "--config", f.config, "--issue", "MULT-1", "--repo", "nope", "--check", "build",
  ]);
  assert.equal(r.status, 2);
  out = parseJson(r);
  assert.equal(out.code, "repo_key_not_in_registry");

  const bad = join(f.dir, "bad-validation.json");
  writeFileSync(bad, JSON.stringify({
    ...cfg,
    registry: {
      app: {
        repo_path: "app",
        validation: {
          build: validationEntry([process.execPath, f.script, f.counter], { env: { GITHUB_TOKEN: "x" } }),
        },
      },
    },
  }));
  r = f.runCli(["dev", "validate", "--config", bad, "--issue", "MULT-1", "--repo", "app", "--check", "build"]);
  assert.equal(r.status, 2);
  out = parseJson(r);
  assert.equal(out.code, "validation_config_invalid");
  assert.match(out.reasons.join(" "), /禁止秘密类变量/);

  r = f.runCli(["dev", "validate", "--config", join(f.dir, "missing.json"), "--issue", "MULT-1", "--repo", "app", "--check", "build"]);
  assert.equal(r.status, 2);
  out = parseJson(r);
  assert.equal(out.code, "config_missing");

  r = f.runCli(["dev", "validate", "--config", f.config, "--issue", "MULT-1", "--repo", "missing", "--check", "build"]);
  assert.equal(r.status, 2);
  out = parseJson(r);
  assert.equal(out.code, "checkout_missing");
  assert.match(out.reasons.join(" "), /checkout 不存在/);
  assert.equal(existsSync(f.counter), false);
});

test("dev validate Run scope：PASS → 同指纹严格复用；子进程输出不污染 stdout", (t) => {
  const f = runFixture(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stdout.write("CHILD-OUTPUT-MARKER\\n");
`);
  const first = f.runCli(f.baseArgs);
  assert.equal(first.status, 0, `stderr=${first.stderr}\nstdout=${first.stdout}`);
  const out1 = parseJson(first);
  assert.equal(out1.schema_version, "dev-validate/v1");
  assert.equal(out1.result, "PASS");
  assert.equal(out1.code, "passed");
  assert.equal(out1.execution, "executed");
  assert.equal(out1.persistence, "run_output");
  assert.equal(out1.reuse.eligible, true);
  assert.equal(out1.evidence_refs.length, 3);
  assert.equal(out1.record_path, out1.evidence_refs[0]);
  assert.ok(out1.record_path.startsWith(join(
    realpathSync.native(f.runDir), "output", "rondo", "validation", "MULT-1", "app", "build",
  )));
  assert.equal(existsSync(out1.record_path), true);
  assert.match(readFileSync(out1.log_path, "utf8"), /CHILD-OUTPUT-MARKER/);
  assert.match(readFileSync(out1.log_path, "utf8"), /rondo validation attempt/);
  assert.match(readFileSync(out1.log_path, "utf8"), /issue: MULT-1/);
  assert.equal(first.stdout.includes("CHILD-OUTPUT-MARKER"), false, "子进程 stdout 不得进入 Rondo stdout");
  assert.equal(readFileSync(f.counter, "utf8"), "x");
  const record = JSON.parse(readFileSync(out1.record_path, "utf8"));
  assert.equal(record.schema_version, "validation-record/v1");
  assert.equal(record.classification, "PASS");
  assert.equal(record.run_scope.workdir.length > 0, true);

  const second = f.runCli(f.baseArgs);
  assert.equal(second.status, 0, `stderr=${second.stderr}`);
  const out2 = parseJson(second);
  assert.equal(out2.result, "PASS");
  assert.equal(out2.code, "reused_pass");
  assert.equal(out2.execution, "reused");
  assert.equal(out2.record_path, out1.record_path);
  assert.equal(out2.log_path, out1.log_path);
  assert.equal(out2.reuse.reason, "matched_pass_record");
  assert.equal(readFileSync(f.counter, "utf8"), "x", "复用不得再次执行检查命令");
  const checkDir = join(realpathSync.native(f.runDir), "output", "rondo", "validation", "MULT-1", "app", "build");
  assert.equal(readdirSync(checkDir).length, 1, "复用不得产生新 attempt 目录");
  assert.equal(JSON.parse(readFileSync(out2.record_path, "utf8")).attempt_id, record.attempt_id);
});

test("dev validate FAIL 检查退出 2 → FAIL 2 可诊断但不复用", (t) => {
  const f = runFixture(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stderr.write("check failed details\\n");
process.exit(2);
`);
  const first = f.runCli(f.baseArgs);
  assert.equal(first.status, 2, `stderr=${first.stderr}\nstdout=${first.stdout}`);
  const out1 = parseJson(first);
  assert.equal(out1.result, "FAIL");
  assert.equal(out1.code, "check_failed");
  assert.equal(out1.exit_code, 2);
  assert.equal(out1.execution, "executed");
  assert.equal(out1.reuse.eligible, false);
  assert.equal(out1.reuse.reason, "not_pass:FAIL");
  assert.match(readFileSync(out1.log_path, "utf8"), /check failed details/);
  assert.equal(JSON.parse(readFileSync(out1.record_path, "utf8")).classification, "FAIL");

  const second = f.runCli(f.baseArgs);
  assert.equal(second.status, 2);
  const out2 = parseJson(second);
  assert.equal(out2.execution, "executed");
  assert.notEqual(out2.record_path, out1.record_path);
  assert.equal(readFileSync(f.counter, "utf8"), "xx");
});

test("dev validate 超时 → UNKNOWN 3（不判 FAIL/PASS，记录 timed_out）", (t) => {
  const f = runFixture(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
setTimeout(() => {}, 30_000);
`, { timeout_ms: 1_000 });
  const r = f.runCli(f.baseArgs);
  assert.equal(r.status, 3, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = parseJson(r);
  assert.equal(out.result, "UNKNOWN");
  assert.equal(out.code, "command_timeout");
  assert.equal(out.timed_out, true);
  assert.notEqual(out.cleanup.status, "unconfirmed", `cleanup=${JSON.stringify(out.cleanup)}`);
  assert.equal(out.reuse.eligible, false);
  assert.equal(out.reuse.reason, "not_pass:UNKNOWN");
  const record = JSON.parse(readFileSync(out.record_path, "utf8"));
  assert.equal(record.classification, "UNKNOWN");
  assert.equal(record.timed_out, true);
  assert.equal(readFileSync(f.counter, "utf8"), "x");
});

test("dev validate --root-repo 本地显式范围：执行但不复用、写临时诊断目录", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-dev-validate-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spec = join(dir, "spec");
  const app = join(dir, "app");
  setupRepo(spec, "master");
  setupRepo(app, "dev", { "app.txt": "init\n" });
  const script = join(dir, "check.mjs");
  writeFileSync(script, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stdout.write("local-ok\\n");
`, "utf8");
  const counter = join(dir, "counter.txt");
  const config = join(dir, "repo-registry.json");
  writeFileSync(config, JSON.stringify({
    runtime: { multica_cli: process.execPath },
    registry: {
      app: {
        repo_path: "app",
        validation: {
          build: validationEntry([process.execPath, script, counter]),
        },
      },
    },
  }));
  const run = () => {
    const r = spawnSync(process.execPath, [
      CLI, "dev", "validate", "--config", config, "--issue", "MULT-1", "--repo", "app", "--check", "build",
      "--root-repo", "spec",
    ], { encoding: "utf8", cwd: dir, timeout: 60000 });
    assert.equal(r.error, undefined, r.error?.message);
    return r;
  };
  const first = run();
  assert.equal(first.status, 0, `stderr=${first.stderr}\nstdout=${first.stdout}`);
  const out1 = parseJson(first);
  assert.equal(out1.result, "PASS");
  assert.equal(out1.execution, "executed");
  assert.equal(out1.persistence, "temporary");
  assert.equal(out1.reuse.eligible, false);
  assert.equal(out1.reuse.reason, "explicit_root_repo");
  assert.equal(existsSync(join(dir, "output")), false, "显式本地范围不得写 Run 输出目录");
  assert.equal(readFileSync(out1.log_path, "utf8").includes("local-ok"), true);
  const tmpRecordDir1 = dirname(out1.record_path);

  const second = run();
  assert.equal(second.status, 0);
  const out2 = parseJson(second);
  assert.equal(out2.execution, "executed", "无 Run scope 不允许复用");
  assert.equal(out2.persistence, "temporary");
  assert.notEqual(out2.record_path, out1.record_path);
  assert.equal(readFileSync(counter, "utf8"), "xx");
  assert.equal(existsSync(join(dir, "output")), false);

  rmSync(tmpRecordDir1, { recursive: true, force: true });
  rmSync(dirname(out2.record_path), { recursive: true, force: true });
});
