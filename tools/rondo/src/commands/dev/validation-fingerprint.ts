/**
 * commands/dev/validation-fingerprint.ts — M4 Run/worktree 身份与 `validation-fingerprint/v1`。
 *
 * 验证指纹只读：HEAD、tracked diff（含 staged/unstaged/删除/二进制）、全部非 ignored
 * untracked 内容、完整静态 argv/env、PATH 摘要、登记 fingerprint_env 的存在性/值摘要、
 * 每个 toolchain 探针的退出码与有界输出摘要；任一分量失败/超限一律 fail-closed UNKNOWN。
 * ignored 文件不纳入 MVP（依赖 ignored 输入的检查不得登记复用）。
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { execa } from "execa";
import { UnknownError } from "../../cli/errors.js";
import { TOOL_VERSION } from "../../cli/version.js";
import { resolveRuntimePaths, type RuntimePaths } from "../../clients/runtime-paths.js";
import type { BaseRegistryConfig } from "../../clients/config.js";
import {
  TOOLCHAIN_PROBE_TIMEOUT_MS,
  sha256Hex,
  stableJson,
  type ValidationRegistration,
} from "../../clients/validation-config.js";

export const FINGERPRINT_ALGORITHM = "validation-fingerprint/v1";

/** 固定指纹/执行安全预算（不开放每仓配置）。 */
export const FINGERPRINT_LIMITS = {
  maxUntrackedFiles: 2000,
  maxUntrackedFileBytes: 16 * 1024 * 1024,
  maxUntrackedTotalBytes: 512 * 1024 * 1024,
  maxLsFilesBytes: 4 * 1024 * 1024,
  maxTrackedDiffBytes: 64 * 1024 * 1024,
  maxProbeOutputBytes: 256 * 1024,
  maxPathLength: 4096,
  gitTimeoutMs: 30_000,
  probeTimeoutMs: TOOLCHAIN_PROBE_TIMEOUT_MS,
} as const;

/** 带机器分类 code 的验证诊断错误（UNKNOWN 语义不变）。 */
export class ValidationOpError extends UnknownError {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ToolchainProbeResult {
  name: string;
  argv: string[];
  exit_code: number;
  signal: string | null;
  timed_out: boolean;
  stdout_digest: string;
  stderr_digest: string;
  stdout_bytes: number;
  stderr_bytes: number;
}

export interface FingerprintEnvEntry {
  name: string;
  present: boolean;
  value_digest: string | null;
}

export interface ValidationFingerprint {
  schema: typeof FINGERPRINT_ALGORITHM;
  repo: string;
  check: string;
  registration_digest: string;
  tool_version: string;
  head: string;
  tracked_diff_digest: string;
  tracked_diff_bytes: number;
  untracked_digest: string;
  untracked_files: number;
  untracked_bytes: number;
  path_digest: string;
  fingerprint_env: FingerprintEnvEntry[];
  toolchain: ToolchainProbeResult[];
  digest: string;
}

export interface WorktreeIdentity {
  checkout: string;
  toplevel: string;
  git_dir: string;
}

export interface RunScope {
  kind: "run";
  workdir: string;
  run_dir: string;
  manifest_path: string;
  manifest_digest: string;
  root_repo: string;
  checkout: string;
}

export interface NoRunScope {
  kind: "none";
  reason: string;
}

export type ValidationScope = RunScope | NoRunScope;

export function canonicalPath(p: string, what: string): string {
  try {
    return realpathSync.native(p);
  } catch (exc) {
    throw new ValidationOpError("path_unresolved", `${what} 无法规范化: ${p}: ${exc instanceof Error ? exc.message : String(exc)}`);
  }
}

/** 从 startDir 向上探测 `<workdir>/.multica/project/resources.json`；无命中返回 null。 */
export function discoverRunManifestPath(startDir: string = process.cwd()): { manifestPath: string; workdir: string } | null {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, ".multica", "project", "resources.json");
    if (existsSync(candidate)) return { manifestPath: candidate, workdir: dir };
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isDirectChild(parent: string, child: string): boolean {
  return dirname(child) === parent;
}

function insideOrEqual(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(parent + "\\") || candidate.startsWith(parent + "/");
}

function realpathOrRaw(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function readRunManifest(manifestPath: string): { digest: string; workdir: string } {
  let data: unknown;
  let raw: Buffer;
  try {
    raw = readFileSync(manifestPath);
    data = JSON.parse(raw.toString("utf8"));
  } catch (exc) {
    throw new ValidationOpError("run_manifest_invalid", `Run 清单无法解析 ${manifestPath}: ${exc instanceof Error ? exc.message : String(exc)}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new ValidationOpError("run_manifest_invalid", `Run 清单顶层必须是对象: ${manifestPath}`);
  }
  const resources = (data as Record<string, unknown>).resources;
  if (!Array.isArray(resources)) {
    throw new ValidationOpError("run_manifest_invalid", `Run 清单缺少 resources 数组: ${manifestPath}`);
  }
  return { digest: sha256Hex(raw), workdir: dirname(dirname(dirname(manifestPath))) };
}

/**
 * 解析验证执行范围：
 * - Run 清单路径来源（runtimeSource=run_manifest）：要求 manifest 位于 `<runDir>/workdir/.multica/...`，
 *   根仓与目标 checkout 都是该 workdir 下预期直接子目录；不一致 → UNKNOWN。
 * - 显式 --root-repo / MULTICA_ROOT_REPO：允许本地执行，但范围 = none（临时目录、禁止复用）；
 *   若探测到 Run scope 且路径与其重叠但身份不一致 → UNKNOWN。
 */
export function resolveValidationScope(input: {
  runtimeSource: RuntimePaths["source"];
  rootRepo: string;
  checkoutPath: string;
  checkoutExists?: boolean;
  startDir?: string;
}): ValidationScope {
  const discovered = discoverRunManifestPath(input.startDir ?? process.cwd());
  const canonRootRaw = realpathOrRaw(input.rootRepo);
  const canonCheckoutRaw = realpathOrRaw(input.checkoutPath);
  if (!discovered) {
    if (input.runtimeSource === "run_manifest") {
      throw new ValidationOpError("run_manifest_missing", "Run 清单在解析后消失或不可探测");
    }
    return { kind: "none", reason: input.runtimeSource === "explicit_arg" ? "explicit_root_repo" : "env_root_repo" };
  }
  const manifest = readRunManifest(discovered.manifestPath);
  if (manifest.workdir !== resolve(discovered.workdir)) {
    throw new ValidationOpError("run_manifest_invalid", `Run 清单路径布局异常: ${discovered.manifestPath}`);
  }
  const canonWorkdir = canonicalPath(discovered.workdir, "Run workdir");
  if (resolve(canonWorkdir).split(/[\\/]/).pop()?.toLowerCase() !== "workdir") {
    throw new ValidationOpError(
      "run_scope_invalid",
      `Run 清单必须位于 <runDir>/workdir/.multica/project/resources.json（实际 workdir=${canonWorkdir}）`,
    );
  }
  const manifestPathCanon = canonicalPath(discovered.manifestPath, "Run 清单");
  const canonRoot = realpathOrRaw(input.rootRepo);
  const checkoutExists = input.checkoutExists ?? existsSync(input.checkoutPath);
  const canonCheckout = checkoutExists ? canonicalPath(input.checkoutPath, "目标业务仓 checkout") : canonCheckoutRaw;

  if (input.runtimeSource !== "run_manifest") {
    // 本地显式覆盖：若与探测到的 Run scope 重叠（位于 workdir 内或声明为同目录）但身份不符 → UNKNOWN
    const overlaps = existsSync(input.rootRepo) || existsSync(input.checkoutPath);
    if (overlaps) {
      if (insideOrEqual(canonWorkdir, canonRoot) && !isDirectChild(canonWorkdir, canonRoot)) {
        throw new ValidationOpError("run_scope_mismatch", `--root-repo 与探测到的 Run scope 重叠但非 workdir 直接子目录: ${canonRoot}`);
      }
      if (checkoutExists && insideOrEqual(canonWorkdir, canonCheckout) && !isDirectChild(canonWorkdir, canonCheckout)) {
        throw new ValidationOpError("run_scope_mismatch", `目标 checkout 与 Run scope 重叠但非 workdir 直接子目录: ${canonCheckout}`);
      }
    }
    return { kind: "none", reason: input.runtimeSource === "explicit_arg" ? "explicit_root_repo" : "env_root_repo" };
  }

  if (!isDirectChild(canonWorkdir, canonRoot)) {
    throw new ValidationOpError("run_scope_mismatch", `规格根仓不是 Run workdir 直接子目录（root=${canonRoot}, workdir=${canonWorkdir}）`);
  }
  if (!checkoutExists) {
    throw new ValidationOpError("checkout_missing", `目标业务仓 checkout 不存在: ${input.checkoutPath}`);
  }
  if (!isDirectChild(canonWorkdir, canonCheckout)) {
    throw new ValidationOpError("run_scope_mismatch", `目标业务仓 checkout 不是 Run workdir 直接子目录（checkout=${canonCheckout}, workdir=${canonWorkdir}）`);
  }
  return {
    kind: "run",
    workdir: canonWorkdir,
    run_dir: dirname(canonWorkdir),
    manifest_path: manifestPathCanon,
    manifest_digest: manifest.digest,
    root_repo: canonRoot,
    checkout: canonCheckout,
  };
}

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.from(String(value ?? ""), "utf8");
}

async function gitBytes(
  cwd: string,
  args: string[],
  what: string,
  code: string,
  maxBuffer: number,
): Promise<Buffer> {
  let result;
  try {
    result = await execa("git", args, {
      cwd,
      reject: false,
      timeout: FINGERPRINT_LIMITS.gitTimeoutMs,
      maxBuffer,
      encoding: "buffer",
      stripFinalNewline: false,
      extendEnv: true,
    });
  } catch (exc) {
    throw new ValidationOpError(code, `${what} 无法执行: ${exc instanceof Error ? exc.message : String(exc)}`);
  }
  if (result.timedOut) throw new ValidationOpError(code, `${what} 超时（${FINGERPRINT_LIMITS.gitTimeoutMs}ms）`);
  if ((result as { isMaxBuffer?: boolean }).isMaxBuffer) {
    throw new ValidationOpError("fingerprint_limit_exceeded", `${what} 输出超过限额 ${maxBuffer} bytes`);
  }
  if (result.failed || result.exitCode !== 0) {
    const stderr = toBuffer(result.stderr).toString("utf8").trim();
    throw new ValidationOpError(code, `${what} 失败 rc=${result.exitCode ?? "?"}: ${stderr.slice(0, 500)}`);
  }
  return toBuffer(result.stdout);
}

/** 校验 checkout 为 Git 工作树根，返回规范 checkout / toplevel / git-dir。 */
export async function verifyWorktreeIdentity(checkout: string): Promise<WorktreeIdentity> {
  if (!existsSync(checkout)) throw new ValidationOpError("checkout_missing", `业务仓 checkout 不存在: ${checkout}`);
  const canonCheckout = canonicalPath(checkout, "目标业务仓 checkout");
  const topRaw = (await gitBytes(canonCheckout, ["rev-parse", "--show-toplevel"], "git rev-parse --show-toplevel", "worktree_git_failed", 1024 * 1024))
    .toString("utf8")
    .trim();
  if (!topRaw) throw new ValidationOpError("worktree_git_failed", `git 未返回 toplevel: ${canonCheckout}`);
  const toplevel = canonicalPath(topRaw, "Git toplevel");
  if (toplevel !== canonCheckout) {
    throw new ValidationOpError("worktree_mismatch", `checkout 不是 Git 仓根目录（checkout=${canonCheckout}, toplevel=${toplevel}）`);
  }
  const gitDirRaw = (await gitBytes(canonCheckout, ["rev-parse", "--absolute-git-dir"], "git rev-parse --absolute-git-dir", "worktree_git_failed", 1024 * 1024))
    .toString("utf8")
    .trim();
  if (!gitDirRaw) throw new ValidationOpError("worktree_git_failed", `git 未返回 git-dir: ${canonCheckout}`);
  const gitDir = canonicalPath(gitDirRaw, "Git dir");
  return { checkout: canonCheckout, toplevel, git_dir: gitDir };
}

function safeUntrackedPath(p: string): boolean {
  if (!p || p.includes("\0")) return false;
  if (isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.startsWith("\\") || p.startsWith("/")) return false;
  const parts = p.split(/[\\/]/);
  return !parts.includes("..") && !parts.includes("");
}

/**
 * 计算验证指纹；任何 Git/文件/探针失败或超限都抛 ValidationOpError（UNKNOWN），不跳过未知输入。
 */
export async function computeValidationFingerprint(input: {
  checkout: string;
  repo: string;
  check: string;
  registration: ValidationRegistration;
  registrationDigest: string;
  env?: NodeJS.ProcessEnv;
  toolVersion?: string;
}): Promise<ValidationFingerprint> {
  const checkout = canonicalPath(input.checkout, "目标业务仓 checkout");
  const baseEnv: NodeJS.ProcessEnv = { ...(input.env ?? process.env), ...input.registration.env };

  const headBytes = await gitBytes(checkout, ["rev-parse", "--verify", "HEAD"], "git rev-parse --verify HEAD", "fingerprint_git_head", 1024 * 1024);
  const head = headBytes.toString("utf8").trim();
  if (!/^[0-9a-f]{40,64}$/i.test(head)) {
    throw new ValidationOpError("fingerprint_git_head", `HEAD 不是合法提交 SHA: ${head.slice(0, 80)}`);
  }

  const diff = await gitBytes(
    checkout,
    ["diff", "--binary", "--full-index", "--no-ext-diff", "HEAD", "--"],
    "git diff --binary --full-index --no-ext-diff HEAD --",
    "fingerprint_git_diff",
    FINGERPRINT_LIMITS.maxTrackedDiffBytes + 1,
  );
  if (diff.length > FINGERPRINT_LIMITS.maxTrackedDiffBytes) {
    throw new ValidationOpError("fingerprint_limit_exceeded", `tracked diff 超过限额 ${FINGERPRINT_LIMITS.maxTrackedDiffBytes} bytes`);
  }
  const trackedDiffDigest = sha256Hex(diff);

  const lsRaw = await gitBytes(
    checkout,
    ["ls-files", "--others", "--exclude-standard", "-z"],
    "git ls-files --others --exclude-standard -z",
    "fingerprint_git_untracked",
    FINGERPRINT_LIMITS.maxLsFilesBytes,
  );
  const paths = lsRaw
    .toString("utf8")
    .split("\0")
    .filter((p) => p !== "")
    .sort();
  if (paths.length > FINGERPRINT_LIMITS.maxUntrackedFiles) {
    throw new ValidationOpError(
      "fingerprint_limit_exceeded",
      `untracked 文件数 ${paths.length} 超过限额 ${FINGERPRINT_LIMITS.maxUntrackedFiles}`,
    );
  }
  const untrackedEntries: Array<{ path: string; type: "file" | "symlink"; size: number; sha256: string }> = [];
  let untrackedBytes = 0;
  for (const rel of paths) {
    if (!safeUntrackedPath(rel) || rel.length > FINGERPRINT_LIMITS.maxPathLength) {
      throw new ValidationOpError("fingerprint_untracked_invalid", `非法 untracked 路径: ${rel.slice(0, 200)}`);
    }
    const abs = join(checkout, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch (exc) {
      throw new ValidationOpError("fingerprint_untracked_read", `untracked 文件不可读 ${rel}: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try {
        target = readlinkSync(abs);
      } catch (exc) {
        throw new ValidationOpError("fingerprint_untracked_read", `symlink 不可读 ${rel}: ${exc instanceof Error ? exc.message : String(exc)}`);
      }
      const size = Buffer.byteLength(target, "utf8");
      untrackedBytes += size;
      if (untrackedBytes > FINGERPRINT_LIMITS.maxUntrackedTotalBytes) {
        throw new ValidationOpError("fingerprint_limit_exceeded", `untracked 总量超过限额 ${FINGERPRINT_LIMITS.maxUntrackedTotalBytes} bytes`);
      }
      untrackedEntries.push({ path: rel, type: "symlink", size, sha256: sha256Hex(target) });
      continue;
    }
    if (!st.isFile()) {
      throw new ValidationOpError("fingerprint_untracked_invalid", `untracked 非普通文件/符号链接: ${rel}`);
    }
    if (st.size > FINGERPRINT_LIMITS.maxUntrackedFileBytes) {
      throw new ValidationOpError(
        "fingerprint_limit_exceeded",
        `untracked 单文件 ${rel} 大小 ${st.size} 超过限额 ${FINGERPRINT_LIMITS.maxUntrackedFileBytes} bytes`,
      );
    }
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch (exc) {
      throw new ValidationOpError("fingerprint_untracked_read", `untracked 文件读取失败 ${rel}: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
    if (buf.length > FINGERPRINT_LIMITS.maxUntrackedFileBytes) {
      throw new ValidationOpError(
        "fingerprint_limit_exceeded",
        `untracked 单文件 ${rel} 超过限额 ${FINGERPRINT_LIMITS.maxUntrackedFileBytes} bytes`,
      );
    }
    untrackedBytes += buf.length;
    if (untrackedBytes > FINGERPRINT_LIMITS.maxUntrackedTotalBytes) {
      throw new ValidationOpError("fingerprint_limit_exceeded", `untracked 总量超过限额 ${FINGERPRINT_LIMITS.maxUntrackedTotalBytes} bytes`);
    }
    untrackedEntries.push({ path: rel, type: "file", size: buf.length, sha256: sha256Hex(buf) });
  }
  const untrackedDigest = sha256Hex(Buffer.from(stableJson(untrackedEntries), "utf8"));

  const pathDigest = sha256Hex(String(baseEnv.PATH ?? ""));
  const fingerprintEnv: FingerprintEnvEntry[] = [...input.registration.fingerprint_env].sort().map((name) => {
    const present = Object.prototype.hasOwnProperty.call(baseEnv, name) && baseEnv[name] !== undefined;
    const value = baseEnv[name];
    return { name, present, value_digest: present ? sha256Hex(String(value)) : null };
  });

  const toolchain: ToolchainProbeResult[] = [];
  for (const probe of input.registration.toolchain) {
    let result;
    try {
      result = await execa(probe.argv[0], probe.argv.slice(1), {
        cwd: checkout,
        reject: false,
        timeout: FINGERPRINT_LIMITS.probeTimeoutMs,
        maxBuffer: FINGERPRINT_LIMITS.maxProbeOutputBytes,
        encoding: "buffer",
        stripFinalNewline: false,
        env: baseEnv,
        extendEnv: true,
        shell: false,
      });
    } catch (exc) {
      throw new ValidationOpError("toolchain_probe_failed", `工具链探针 ${probe.name} 无法执行: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
    const stdout = toBuffer(result.stdout);
    const stderr = toBuffer(result.stderr);
    if (result.timedOut) {
      throw new ValidationOpError("toolchain_probe_failed", `工具链探针 ${probe.name} 超时（${FINGERPRINT_LIMITS.probeTimeoutMs}ms）`);
    }
    if ((result as { isMaxBuffer?: boolean }).isMaxBuffer) {
      throw new ValidationOpError("toolchain_probe_failed", `工具链探针 ${probe.name} 输出超过限额`);
    }
    if (result.exitCode !== 0 || result.signal !== undefined && result.signal !== null) {
      throw new ValidationOpError(
        "toolchain_probe_failed",
        `工具链探针 ${probe.name} 失败（rc=${result.exitCode ?? "?"}${result.signal ? `, signal=${result.signal}` : ""}）`,
      );
    }
    toolchain.push({
      name: probe.name,
      argv: [...probe.argv],
      exit_code: 0,
      signal: null,
      timed_out: false,
      stdout_digest: stdout.length ? sha256Hex(stdout) : sha256Hex(""),
      stderr_digest: stderr.length ? sha256Hex(stderr) : sha256Hex(""),
      stdout_bytes: stdout.length,
      stderr_bytes: stderr.length,
    });
  }
  const toolVersion = input.toolVersion ?? TOOL_VERSION;
  const canonical: Omit<ValidationFingerprint, "digest"> = {
    schema: FINGERPRINT_ALGORITHM,
    repo: input.repo,
    check: input.check,
    registration_digest: input.registrationDigest,
    tool_version: toolVersion,
    head,
    tracked_diff_digest: trackedDiffDigest,
    tracked_diff_bytes: diff.length,
    untracked_digest: untrackedDigest,
    untracked_files: untrackedEntries.length,
    untracked_bytes: untrackedBytes,
    path_digest: pathDigest,
    fingerprint_env: fingerprintEnv,
    toolchain,
  };
  return {
    ...canonical,
    digest: sha256Hex(stableJson(canonical)),
  };
}

export function fingerprintsEqual(a: ValidationFingerprint, b: ValidationFingerprint): boolean {
  return a.digest === b.digest && stableJson(a) === stableJson(b);
}

/** 复用判定用严格相等（忽略可能附加的动态字段后逐分量比较）。 */
export function fingerprintComponentsEqual(a: ValidationFingerprint, b: ValidationFingerprint): boolean {
  return a.digest === b.digest;
}

// re-export for validate CLI convenience
export { resolveRuntimePaths };
export type { BaseRegistryConfig };
