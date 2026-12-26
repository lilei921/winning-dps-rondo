import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execaSync } from "execa";
import {
  validationRegistrationDigest,
  type ValidationRegistration,
} from "../../clients/validation-config.js";
import {
  FINGERPRINT_LIMITS,
  canonicalPath,
  computeValidationFingerprint,
  discoverRunManifestPath,
  fingerprintComponentsEqual,
  resolveValidationScope,
  verifyWorktreeIdentity,
} from "./validation-fingerprint.js";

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

function makeRepo(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "rondo-fp-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-b", "dev");
  writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
  writeFileSync(join(dir, "binary.bin"), Buffer.from([0, 1, 2, 3]));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "init");
  return dir;
}

function registration(): ValidationRegistration {
  return {
    argv: [process.execPath, "scripts/check.mjs"],
    timeout_ms: 30_000,
    env: { NODE_OPTIONS: "--max-old-space-size=512" },
    toolchain: [{ name: "node", argv: [process.execPath, "--version"] }],
    fingerprint_env: ["RONDO_FP_TEST"],
  };
}

async function fp(
  repo: string,
  opts: { reg?: ValidationRegistration; env?: NodeJS.ProcessEnv } = {},
) {
  const reg = opts.reg ?? registration();
  return computeValidationFingerprint({
    checkout: repo,
    repo: "app",
    check: "build",
    registration: reg,
    registrationDigest: validationRegistrationDigest("app", "build", reg),
    env: opts.env ?? { ...process.env, RONDO_FP_TEST: "alpha" },
  });
}

test("fingerprint：稳定可复算，忽略 ignored 文件", async (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n", "utf8");
  const a = await fp(repo);
  const b = await fp(repo);
  assert.equal(a.digest, b.digest);
  assert.equal(fingerprintComponentsEqual(a, b), true);
  writeFileSync(join(repo, "ignored.log"), "noise\n", "utf8");
  const c = await fp(repo);
  assert.equal(c.digest, a.digest, "ignored 文件不纳入 MVP 指纹");
});

test("fingerprint：HEAD 变化失效", async (t) => {
  const repo = makeRepo(t);
  const a = await fp(repo);
  writeFileSync(join(repo, "new.txt"), "x\n", "utf8");
  git(repo, "add", "new.txt");
  git(repo, "commit", "-m", "next");
  const b = await fp(repo);
  assert.notEqual(a.head, b.head);
  assert.notEqual(a.digest, b.digest);
});

test("fingerprint：staged/unstaged/删除/二进制变化均失效", async (t) => {
  const repo = makeRepo(t);
  const base = await fp(repo);

  writeFileSync(join(repo, "a.txt"), "two\n", "utf8");
  const unstaged = await fp(repo);
  assert.notEqual(unstaged.digest, base.digest);
  assert.notEqual(unstaged.tracked_diff_digest, base.tracked_diff_digest);

  git(repo, "add", "a.txt");
  const staged = await fp(repo);
  assert.notEqual(staged.digest, base.digest, "staged 改动（vs HEAD）失效");
  assert.equal(staged.tracked_diff_digest, unstaged.tracked_diff_digest, "仅暂存状态不改变工作树内容指纹");
  git(repo, "commit", "-m", "change a");
  const committed = await fp(repo);
  assert.notEqual(committed.digest, staged.digest, "提交后 HEAD 变化失效");

  writeFileSync(join(repo, "binary.bin"), Buffer.from([0, 1, 9, 3]), "utf8");
  const binary = await fp(repo);
  assert.notEqual(binary.digest, committed.digest);
});

test("fingerprint：untracked 内容/路径变化失效，删除恢复", async (t) => {
  const repo = makeRepo(t);
  const base = await fp(repo);
  writeFileSync(join(repo, "draft.txt"), "v1\n", "utf8");
  const v1 = await fp(repo);
  assert.notEqual(v1.digest, base.digest);
  assert.equal(v1.untracked_files, 1);
  writeFileSync(join(repo, "draft.txt"), "v2\n", "utf8");
  const v2 = await fp(repo);
  assert.notEqual(v2.digest, v1.digest);
  rmSync(join(repo, "draft.txt"));
  assert.equal((await fp(repo)).digest, base.digest);
});

test("fingerprint：argv/env/fingerprint_env/PATH 变化失效；摘要不含 env 明文", async (t) => {
  const repo = makeRepo(t);
  const base = await fp(repo);
  const envChanged = await fp(repo, { env: { ...process.env, RONDO_FP_TEST: "beta" } });
  assert.notEqual(envChanged.digest, base.digest);
  assert.equal(JSON.stringify(envChanged).includes("alpha"), false);
  assert.equal(JSON.stringify(envChanged).includes("beta"), false);
  const regChanged = registration();
  regChanged.argv = [process.execPath, "scripts/other.mjs"];
  const argvChanged = await fp(repo, { reg: regChanged });
  assert.notEqual(argvChanged.digest, base.digest);
  const pathChanged = await fp(repo, { env: { ...process.env, RONDO_FP_TEST: "alpha", PATH: "/nonexistent" } });
  assert.notEqual(pathChanged.digest, base.digest);
});

test("fingerprint：工具链探针失败 → UNKNOWN（ValidationOpError toolchain_probe_failed）", async (t) => {
  const repo = makeRepo(t);
  const bad = registration();
  bad.toolchain = [{ name: "bad", argv: [process.execPath, "-e", "process.exit(7)"] }];
  await assert.rejects(
    () => computeValidationFingerprint({
      checkout: repo,
      repo: "app",
      check: "build",
      registration: bad,
      registrationDigest: validationRegistrationDigest("app", "build", bad),
    }),
    (exc: unknown) => {
      const e = exc as { code?: string; message?: string };
      return /toolchain_probe_failed/.test(e.code ?? "") || /工具链探针/.test(e.message ?? "");
    },
  );
});

test("fingerprint：untracked 单文件超限 fail-closed（不跳过未知输入）", async (t) => {
  const repo = makeRepo(t);
  const big = Buffer.alloc(FINGERPRINT_LIMITS.maxUntrackedFileBytes + 1, 1);
  writeFileSync(join(repo, "big.bin"), big);
  await assert.rejects(
    () => fp(repo),
    (exc: unknown) => (exc as { code?: string }).code === "fingerprint_limit_exceeded",
  );
});

test("fingerprint：非 Git/非法 HEAD → UNKNOWN", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-fp-nogit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(() => fp(dir), /rev-parse|git|失败/);
  await assert.rejects(() => verifyWorktreeIdentity(dir), /git|失败|不是/);
});

test("verifyWorktreeIdentity：仓根合法；子目录不可冒充 checkout", async (t) => {
  const repo = makeRepo(t);
  const id = await verifyWorktreeIdentity(repo);
  assert.equal(id.toplevel, id.checkout);
  assert.ok(id.git_dir.length > 0);
  mkdirSync(join(repo, "sub"));
  await assert.rejects(() => verifyWorktreeIdentity(join(repo, "sub")), /worktree_mismatch|不是 Git 仓根/);
});

test("resolveValidationScope：合法 Run scope / 非直接子目录 / 非法 manifest / 显式本地 none", (t) => {
  const base = mkdtempSync(join(tmpdir(), "rondo-fp-scope-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runDir = join(base, "run1");
  const workdir = join(runDir, "workdir");
  const rootRepo = join(workdir, "spec");
  const checkout = join(workdir, "app");
  mkdirSync(join(workdir, ".multica", "project"), { recursive: true });
  mkdirSync(rootRepo, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(workdir, ".multica", "project", "resources.json"), JSON.stringify({ project_id: "p", resources: [] }));

  assert.deepEqual(discoverRunManifestPath(checkout), {
    manifestPath: join(workdir, ".multica", "project", "resources.json"),
    workdir,
  });
  const scope = resolveValidationScope({
    runtimeSource: "run_manifest",
    rootRepo,
    checkoutPath: checkout,
    startDir: checkout,
  });
  assert.equal(scope.kind, "run");
  if (scope.kind === "run") {
    assert.equal(scope.run_dir, canonicalPath(runDir, "r"));
    assert.equal(scope.workdir, canonicalPath(workdir, "w"));
    assert.ok(/^[0-9a-f]{64}$/.test(scope.manifest_digest));
  }

  // 非直接子目录（多套一层）
  const nested = join(workdir, "nested", "app");
  mkdirSync(nested, { recursive: true });
  assert.throws(
    () => resolveValidationScope({ runtimeSource: "run_manifest", rootRepo, checkoutPath: nested, startDir: checkout }),
    (exc: unknown) => (exc as { code?: string }).code === "run_scope_mismatch",
  );

  // 无 manifest 时显式/环境来源 → none（临时目录、不复用）
  assert.equal(
    resolveValidationScope({ runtimeSource: "explicit_arg", rootRepo, checkoutPath: checkout, startDir: tmpdir() }).kind,
    "none",
  );

  // 重叠但越界（workdir 内非直接子目录）→ UNKNOWN
  const nestedRoot = join(workdir, "nested", "root");
  mkdirSync(nestedRoot, { recursive: true });
  assert.throws(
    () => resolveValidationScope({ runtimeSource: "explicit_arg", rootRepo: nestedRoot, checkoutPath: checkout, startDir: checkout }),
    (exc: unknown) => (exc as { code?: string }).code === "run_scope_mismatch",
  );

  // 显式根仓在 workdir 外 → none（本地执行、临时目录、不复用）
  const outsideWorkdir = join(runDir, "other");
  mkdirSync(outsideWorkdir, { recursive: true });
  assert.equal(
    resolveValidationScope({ runtimeSource: "explicit_arg", rootRepo: outsideWorkdir, checkoutPath: checkout, startDir: checkout }).kind,
    "none",
  );

  // manifest 非法 JSON → UNKNOWN
  writeFileSync(join(workdir, ".multica", "project", "resources.json"), "{bad", "utf8");
  assert.throws(
    () => resolveValidationScope({ runtimeSource: "run_manifest", rootRepo, checkoutPath: checkout, startDir: checkout }),
    (exc: unknown) => (exc as { code?: string }).code === "run_manifest_invalid",
  );
});
