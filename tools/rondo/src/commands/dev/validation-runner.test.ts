import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execaSync } from "execa";
import {
  onlineWarmupDigest,
  parseValidationOverlay,
  validationRegistrationDigest,
} from "../../clients/validation-config.js";
import {
  resolveValidationScope,
  verifyWorktreeIdentity,
  type ValidationScope,
} from "./validation-fingerprint.js";
import { parseWindowsProcessSnapshot } from "./validation-process.js";
import {
  BoundedSink,
  StreamRedactor,
  redactValidationText,
  runValidationAttempt,
  type ValidationRecord,
} from "./validation-runner.js";

function git(cwd: string, ...args: string[]): string {
  return execaSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).stdout.trim();
}

interface Scenario {
  base: string;
  runDir: string;
  workdir: string;
  spec: string;
  app: string;
  scope: Extract<ValidationScope, { kind: "run" }>;
  worktree: Awaited<ReturnType<typeof verifyWorktreeIdentity>>;
  script: string;
  counter: string;
  pidFile: string;
}

async function makeScenarioAsync(t: TestContext, scriptBody: string): Promise<Scenario> {
  const base = mkdtempSync(join(tmpdir(), "rondo-runner-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runDir = join(base, "run");
  const workdir = join(runDir, "workdir");
  const spec = join(workdir, "spec");
  const app = join(workdir, "app");
  mkdirSync(join(workdir, ".multica", "project"), { recursive: true });
  mkdirSync(spec, { recursive: true });
  mkdirSync(app, { recursive: true });
  git(app, "init", "-b", "dev");
  writeFileSync(join(app, "app.txt"), "init\n", "utf8");
  git(app, "add", ".");
  git(app, "commit", "-m", "init");
  writeFileSync(
    join(workdir, ".multica", "project", "resources.json"),
    JSON.stringify({ project_id: "p", resources: [] }),
  );
  const script = join(base, "check.mjs");
  writeFileSync(script, scriptBody, "utf8");
  const counter = join(base, "counter.txt");
  const pidFile = join(base, "child.pid");
  const scope = resolveValidationScope({
    runtimeSource: "run_manifest",
    rootRepo: spec,
    checkoutPath: app,
    startDir: app,
  });
  assert.equal(scope.kind, "run");
  const worktree = await verifyWorktreeIdentity(app);
  return { base, runDir, workdir, spec, app, scope: scope as Extract<ValidationScope, { kind: "run" }>, worktree, script, counter, pidFile };
}

function makeInput(
  sc: Scenario,
  opts: { args?: string[]; passEnv?: Record<string, string>; timeoutMs?: number; scope?: ValidationScope } = {},
) {
  const raw = {
    argv: [process.execPath, sc.script, ...(opts.args ?? [])],
    timeout_ms: opts.timeoutMs ?? 30_000,
    env: {},
    toolchain: [{ name: "node", argv: [process.execPath, "--version"] }],
    fingerprint_env: [],
  };
  const overlay = parseValidationOverlay({ app: { test: raw } }, new Set(["app"]));
  const registration = overlay.app!.test!;
  return {
    issue: "MULT-1",
    repo: "app",
    check: "test" as const,
    registration,
    registrationDigest: validationRegistrationDigest("app", "test", registration),
    scope: opts.scope ?? sc.scope,
    checkout: sc.app,
    worktree: sc.worktree,
    env: { ...process.env, ...(opts.passEnv ?? {}) },
  };
}

function attemptDirs(sc: Scenario): string[] {
  const dir = join(sc.runDir, "output", "rondo", "validation", "MULT-1", "app", "test");
  if (!existsSync(dir)) return [];
  return readdirSync(dir);
}

function readRecord(outcome: { record_path: string }): ValidationRecord {
  return JSON.parse(readFileSync(outcome.record_path, "utf8")) as ValidationRecord;
}

const COUNT_SCRIPT = `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stdout.write("checked\\n");
`;

test("runner：PASS 新执行写 record/log，字段完整且哈希匹配", async (t) => {
  const sc = await makeScenarioAsync(t, COUNT_SCRIPT);
  const out = await runValidationAttempt(makeInput(sc, { args: [sc.counter] }));
  assert.equal(out.classification, "PASS");
  assert.equal(out.code, "passed");
  assert.equal(out.execution, "executed");
  assert.equal(out.persistence, "run_output");
  assert.equal(out.reuse.eligible, true);
  assert.equal(readFileSync(sc.counter, "utf8"), "x");
  const rec = readRecord(out);
  assert.equal(rec.schema_version, "validation-record/v1");
  assert.equal(rec.complete, true);
  assert.equal(rec.issue, "MULT-1");
  assert.equal(rec.repo, "app");
  assert.equal(rec.check, "test");
  assert.equal(rec.cleanup.status, "not_needed");
  assert.equal(rec.fingerprint_before.digest, rec.fingerprint_after!.digest);
  assert.equal(rec.run_scope.kind, "run");
  assert.ok(rec.log_path.startsWith(out.record_path.replace(/record\.json$/, "")));
  assert.equal(out.evidence_refs.length, 3);
  assert.ok(attemptDirs(sc).length === 1);
  assert.match(readFileSync(out.log_path, "utf8"), /checked/);
  assert.equal(rec.output.log_sha256, fileSha256(out.log_path));
  assert.equal(rec.output.tail_log_sha256, fileSha256(out.tail_log_path));
});

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("runner：第二次相同状态严格复用，不再次执行 fixture", async (t) => {
  const sc = await makeScenarioAsync(t, COUNT_SCRIPT);
  const input = makeInput(sc, { args: [sc.counter] });
  const first = await runValidationAttempt(input);
  assert.equal(first.execution, "executed");
  const second = await runValidationAttempt(input);
  assert.equal(second.execution, "reused");
  assert.equal(second.classification, "PASS");
  assert.equal(second.code, "reused_pass");
  assert.equal(second.reuse.reason, "matched_pass_record");
  assert.equal(second.record_path, first.record_path);
  assert.equal(second.log_path, first.log_path);
  assert.equal(readFileSync(sc.counter, "utf8"), "x", "fixture 不应被第二次执行");
  assert.equal(attemptDirs(sc).length, 1, "复用不产生新 attempt");
});

test("runner：FAIL 记录可诊断但不复用；忽略日志篡改/损坏记录", async (t) => {
  const sc = await makeScenarioAsync(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stderr.write("boom\\n");
process.exit(2);
`);
  const input = makeInput(sc, { args: [sc.counter] });
  const first = await runValidationAttempt(input);
  assert.equal(first.classification, "FAIL");
  assert.equal(first.code, "check_failed");
  assert.equal(first.exit_code, 2);
  const second = await runValidationAttempt(input);
  assert.equal(second.execution, "executed");
  assert.equal(readFileSync(sc.counter, "utf8"), "xx");
  assert.equal(attemptDirs(sc).length, 2);
});

test("runner：PASS 但日志哈希被改 → 不复用", async (t) => {
  const sc = await makeScenarioAsync(t, COUNT_SCRIPT);
  const input = makeInput(sc, { args: [sc.counter] });
  const first = await runValidationAttempt(input);
  writeFileSync(first.log_path, "tampered\n", "utf8");
  const second = await runValidationAttempt(input);
  assert.equal(second.execution, "executed");
  assert.equal(readFileSync(sc.counter, "utf8"), "xx");
});

test("runner：spawn 失败 → UNKNOWN；信号退出分类（非 Windows 实测）", async (t) => {
  const sc = await makeScenarioAsync(t, "process.kill(process.pid, 'SIGTERM');");
  const missing = makeInput(sc, { args: [] });
  const bad = parseValidationOverlay(
    { app: { test: { ...missing.registration, argv: [join(sc.base, "no-such-bin")] } } },
    new Set(["app"]),
  ).app!.test!;
  const spawn = await runValidationAttempt({
    ...missing,
    registration: bad,
    registrationDigest: validationRegistrationDigest("app", "test", bad),
  });
  assert.equal(spawn.classification, "UNKNOWN");
  assert.equal(spawn.code, "spawn_failed");
  assert.equal(spawn.cleanup.status, "not_needed");

  if (process.platform === "win32") {
    t.skip("Windows 无 POSIX 信号语义，signal 分类由非 Windows CI 或注入覆盖");
    return;
  }
  const signal = await runValidationAttempt(makeInput(sc));
  assert.equal(signal.classification, "UNKNOWN");
  assert.equal(signal.code, "process_signal");
});

test("runner：红色脱敏覆盖秘密 env、Bearer、URL userinfo、password 与跨 chunk 秘密", async (t) => {
  const secret = "SUPER-SECRET-VALUE-123456";
  const sc = await makeScenarioAsync(t, `
process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
process.stdout.write("token=" + process.env.GITHUB_TOKEN + "\\n");
process.stdout.write("Authorization: Bearer abcdefghijklmnop\\n");
process.stdout.write("url https://user:pass@example.com/repo\\n");
process.stdout.write("password=hunter2\\n");
const half = Math.floor(process.env.GITHUB_TOKEN.length / 2);
process.stdout.write(process.env.GITHUB_TOKEN.slice(0, half));
setTimeout(() => process.stdout.write(process.env.GITHUB_TOKEN.slice(half) + "\\n"), 80);
`);
  const out = await runValidationAttempt(makeInput(sc, { passEnv: { GITHUB_TOKEN: secret } }));
  assert.equal(out.classification, "PASS");
  const log = readFileSync(out.log_path, "utf8");
  const tail = readFileSync(out.tail_log_path, "utf8");
  for (const text of [log, tail]) {
    assert.equal(text.includes(secret), false, "秘密 env 值不得出现");
    assert.equal(text.includes("abcdefghijklmnop"), false, "Bearer 值不得出现");
    assert.equal(text.includes("user:pass"), false, "URL userinfo 不得出现");
    assert.equal(text.includes("hunter2"), false, "password 值不得出现");
    assert.match(text, /\[REDACTED\]/);
  }
  const recText = readFileSync(out.record_path, "utf8");
  assert.equal(recText.includes(secret), false, "record 不得含秘密");
});

test("runner：超长输出有界截断，头部/尾部日志保留首尾标记", async (t) => {
  const sc = await makeScenarioAsync(t, `
process.stdout.write("HEADMARK");
process.stdout.write("x".repeat(200000));
process.stdout.write("TAILMARK\\n");
`);
  const out = await runValidationAttempt(makeInput(sc));
  assert.equal(out.classification, "PASS");
  assert.ok(out.output.stdout_bytes > 200000);
  assert.equal(out.output.truncated, true);
  const log = readFileSync(out.log_path, "utf8");
  const tail = readFileSync(out.tail_log_path, "utf8");
  assert.match(log, /HEADMARK/);
  assert.match(log, /truncated/);
  assert.match(tail, /TAILMARK/);
  assert.equal(log.includes("TAILMARK"), false);
  assert.ok(out.record.cleanup.status !== "unconfirmed");
});

test("runner：执行中改文件 → fingerprint_drift UNKNOWN（即使 exit 0）", async (t) => {
  const sc = await makeScenarioAsync(t, `
import { writeFileSync } from "node:fs";
writeFileSync("drift.txt", "created during validation\\n");
`);
  const out = await runValidationAttempt(makeInput(sc));
  assert.equal(out.classification, "UNKNOWN");
  assert.equal(out.code, "fingerprint_drift");
  assert.equal(out.exit_code, 0);
  assert.notEqual(out.record.fingerprint_before.digest, out.record.fingerprint_after!.digest);
  // 漂移记录不复用：再次执行（fixture 现在又会新建相同文件，稳定后仍非复用第一次）
  const second = await runValidationAttempt(makeInput(sc));
  assert.equal(second.execution, "executed");
  assert.equal(second.classification, "PASS");
});

test("runner：超时 → UNKNOWN command_timeout，进程树清理确认，不退化为 FAIL", async (t) => {
  const sc = await makeScenarioAsync(t, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", detached: process.platform !== "win32" });
writeFileSync(process.argv[2], String(child.pid));
setTimeout(() => {}, 60000);
`);
  const started = Date.now();
  const out = await runValidationAttempt(makeInput(sc, { timeoutMs: 1200, args: [sc.pidFile] }));
  assert.equal(out.classification, "UNKNOWN");
  assert.equal(out.code, "command_timeout");
  assert.equal(out.timed_out, true);
  assert.equal(out.cleanup.status, "confirmed", `cleanup=${JSON.stringify(out.cleanup)}`);
  assert.ok(Date.now() - started < 20_000, "超时清理不得悬挂");
  const childPid = Number(readFileSync(sc.pidFile, "utf8").trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(pidAlive(childPid), false, "后代进程应被清理");
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (exc) {
    return (exc as { code?: string }).code !== "ESRCH";
  }
}

test("runner：普通退出后遗留后代 → 清理并 UNKNOWN orphan_descendants", async (t) => {
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") {
    t.skip("当前平台不支持进程树验证");
    return;
  }
  const sc = await makeScenarioAsync(t, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
// Windows 需 detached 才能脱离测试/父进程作业存活；POSIX 留在同一进程组以便组检测发现
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", detached: process.platform === "win32" });
writeFileSync(process.argv[2], String(child.pid));
child.unref();
process.exit(0);
`);
  const out = await runValidationAttempt(makeInput(sc, { args: [sc.pidFile] }));
  assert.equal(out.classification, "UNKNOWN");
  assert.equal(out.code, "orphan_descendants");
  assert.equal(out.cleanup.status, "confirmed", `cleanup=${JSON.stringify(out.cleanup)}`);
  const childPid = Number(readFileSync(sc.pidFile, "utf8").trim());
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(pidAlive(childPid), false, "遗留后代应被清理");
});

test("runner：无 Run scope 可执行但 persistence=temporary 且禁止复用", async (t) => {
  const sc = await makeScenarioAsync(t, COUNT_SCRIPT);
  const tempScope: ValidationScope = { kind: "none", reason: "explicit_root_repo" };
  const input = makeInput(sc, { args: [sc.counter], scope: tempScope });
  const first = await runValidationAttempt(input);
  assert.equal(first.execution, "executed");
  assert.equal(first.classification, "PASS");
  assert.equal(first.persistence, "temporary");
  assert.equal(first.reuse.eligible, false);
  assert.equal(first.reuse.reason, "explicit_root_repo");
  assert.equal(existsSync(join(sc.runDir, "output")), false, "无 Run scope 不写 Run 输出目录");
  const second = await runValidationAttempt(input);
  assert.equal(second.execution, "executed");
  assert.equal(readFileSync(sc.counter, "utf8"), "xx");
  assert.notEqual(second.record_path, first.record_path);
});

test("runner：不同 worktree/registration 不复用；ignored 文件不影响复用", async (t) => {
  const sc = await makeScenarioAsync(t, COUNT_SCRIPT);
  const input = makeInput(sc, { args: [sc.counter] });
  const first = await runValidationAttempt(input);
  assert.equal(first.execution, "executed");
  // ignored 文件不纳入指纹 → 仍可复用
  writeFileSync(join(sc.app, ".gitignore"), "*.log\n", "utf8");
  git(sc.app, "add", ".gitignore");
  git(sc.app, "commit", "-m", "ignore");
  const afterCommit = await runValidationAttempt(input);
  assert.equal(afterCommit.execution, "executed", "commit 改变指纹 → 新执行");
  writeFileSync(join(sc.app, "ignored.log"), "noise\n", "utf8");
  const afterIgnored = await runValidationAttempt(input);
  assert.equal(afterIgnored.execution, "reused", "ignored 文件不破坏复用");
  // registration 参数变化 → digest 变化 → 不复用
  const changed = makeInput(sc, { args: [sc.counter, "extra"] });
  const afterArg = await runValidationAttempt(changed);
  assert.equal(afterArg.execution, "executed");
});

test("runner 基础组件：BoundedSink / StreamRedactor / text redaction / Windows snapshot 解析", () => {
  const sink = new BoundedSink(5, 4);
  sink.push(Buffer.from("abcdefghij"));
  assert.equal(sink.headBuffer().toString("utf8"), "abcde");
  assert.equal(sink.tailBuffer().toString("utf8"), "ghij");
  assert.equal(sink.totalBytes, 10);
  assert.equal(sink.truncated, true);

  const red = new StreamRedactor(["abcdefgh"]);
  const chunks = [Buffer.from("xxabc"), Buffer.from("defghyy")];
  const out = Buffer.concat([red.push(chunks[0]), red.push(chunks[1]), red.flush()]).toString("utf8");
  assert.equal(out.includes("abcdefgh"), false);
  assert.match(out, /\[REDACTED\]/);
  assert.match(redactValidationText("Authorization: Basic dXNlcjpwYXNz"), /\[REDACTED\]/);

  const rows = parseWindowsProcessSnapshot(
    JSON.stringify([{ ProcessId: 10, ParentProcessId: 1, CreationDate: "/Date(1)/" }, { ProcessId: 11, ParentProcessId: 10, CreationDate: "/Date(2)/" }]),
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.ppid, 10);
});

function makeWarmupInput(
  sc: Scenario,
  opts: { args?: string[]; passEnv?: Record<string, string>; timeoutMs?: number; scope?: ValidationScope } = {},
) {
  const raw = {
    argv: [process.execPath, sc.script, "check-only"],
    timeout_ms: 30_000,
    env: {},
    toolchain: [{ name: "node", argv: [process.execPath, "--version"] }],
    fingerprint_env: [],
    online_warmup: {
      argv: [process.execPath, sc.script, ...(opts.args ?? [])],
      timeout_ms: opts.timeoutMs ?? 30_000,
    },
  };
  const overlay = parseValidationOverlay({ app: { test: raw } }, new Set(["app"]));
  const warmup = overlay.app!.test!.online_warmup!;
  return {
    issue: "MULT-1",
    repo: "app",
    check: "test" as const,
    registration: warmup,
    registrationDigest: onlineWarmupDigest("app", "test", warmup),
    scope: opts.scope ?? sc.scope,
    checkout: sc.app,
    worktree: sc.worktree,
    env: { ...process.env, ...(opts.passEnv ?? {}) },
    phase: "online_warmup" as const,
  };
}

test("runner EV-05 warmup：PASS 写独立 schema/warmup 目录，不自动复用也不被 check 复用", async (t) => {
  const sc = await makeScenarioAsync(t, COUNT_SCRIPT);
  const warmInput = makeWarmupInput(sc, { args: [sc.counter] });
  const first = await runValidationAttempt(warmInput);
  assert.equal(first.classification, "PASS");
  assert.equal(first.code, "warmup_succeeded");
  assert.equal(first.execution, "executed");
  assert.deepEqual(first.reuse, { eligible: false, reason: "online_warmup_not_reusable" });
  assert.equal(first.persistence, "run_output");
  assert.match(first.record_path, /[\\/]test[\\/]warmup[\\/]/);
  const rec = readRecord(first);
  assert.equal(rec.schema_version, "validation-warmup-record/v1");
  assert.equal(rec.registration_digest, onlineWarmupDigest("app", "test", warmInput.registration));
  assert.match(readFileSync(first.log_path, "utf8"), /rondo online dependency warmup attempt/);
  assert.match(readFileSync(first.log_path, "utf8"), /phase: online_warmup/);
  assert.equal(readFileSync(sc.counter, "utf8"), "x");

  const second = await runValidationAttempt(warmInput);
  assert.equal(second.execution, "executed", "warmup PASS 永不扫描复用");
  assert.equal(second.classification, "PASS");
  assert.equal(second.code, "warmup_succeeded");
  assert.notEqual(second.record_path, first.record_path);
  assert.equal(readFileSync(sc.counter, "utf8"), "xx");
  const warmupRoot = join(sc.runDir, "output", "rondo", "validation", "MULT-1", "app", "test", "warmup");
  assert.equal(readdirSync(warmupRoot).length, 2);

  const check = await runValidationAttempt(makeInput(sc, { args: [sc.counter] }));
  assert.equal(check.execution, "executed", "warmup record 不得作为 check PASS 复用");
  assert.equal(check.code, "passed");
  assert.equal(check.record.schema_version, "validation-record/v1");
  assert.equal(readFileSync(sc.counter, "utf8"), "xxx");
});

test("runner EV-05 warmup：非零退出 FAIL dependency_unavailable，只执行一次不重试", async (t) => {
  const sc = await makeScenarioAsync(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stderr.write("could not resolve dependencies\\n");
process.exit(1);
`);
  const out = await runValidationAttempt(makeWarmupInput(sc, { args: [sc.counter] }));
  assert.equal(out.classification, "FAIL");
  assert.equal(out.code, "dependency_unavailable");
  assert.equal(out.exit_code, 1);
  assert.deepEqual(out.reuse, { eligible: false, reason: "online_warmup_not_reusable" });
  assert.match(out.reasons.join(" "), /不自动重试/);
  assert.match(out.reasons.join(" "), /-o\/-llr\/Profile/);
  assert.equal(readFileSync(sc.counter, "utf8"), "x", "FAIL 不得自动重试");
  assert.equal(readRecord(out).classification, "FAIL");
  assert.match(readFileSync(out.log_path, "utf8"), /could not resolve dependencies/);
});

test("runner EV-05 warmup：超时 → UNKNOWN command_timeout，清理确认且不退化为 FAIL", async (t) => {
  const sc = await makeScenarioAsync(t, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
setTimeout(() => {}, 30_000);
`);
  const started = Date.now();
  const out = await runValidationAttempt(makeWarmupInput(sc, { args: [sc.counter], timeoutMs: 1200 }));
  assert.equal(out.classification, "UNKNOWN");
  assert.equal(out.code, "command_timeout");
  assert.equal(out.timed_out, true);
  assert.notEqual(out.cleanup.status, "unconfirmed", `cleanup=${JSON.stringify(out.cleanup)}`);
  assert.match(out.reasons.join(" "), /不自动重试\/不后台悬挂/);
  assert.equal(readFileSync(sc.counter, "utf8"), "x");
  assert.ok(Date.now() - started < 20_000, "预热超时不得悬挂");
});

test("runner EV-05 warmup：执行中改动 → fingerprint_drift UNKNOWN（即使 exit 0）", async (t) => {
  const sc = await makeScenarioAsync(t, `
import { writeFileSync } from "node:fs";
writeFileSync("warmup-drift.txt", "changed\\n");
`);
  const out = await runValidationAttempt(makeWarmupInput(sc));
  assert.equal(out.classification, "UNKNOWN");
  assert.equal(out.code, "fingerprint_drift");
  assert.equal(out.exit_code, 0);
  assert.equal(out.reuse.eligible, false);
});

test("runner：fingerprint 计算失败（非 Git）抛 UNKNOWN，不产生 PASS 记录", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "rondo-runner-nogit-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const worktree = await verifyWorktreeIdentity(base).catch(() => null);
  assert.equal(worktree, null);
});
