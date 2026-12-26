/**
 * commands/dev/validation-runner.ts — M4 验证 Runner 单次执行、诊断记录与严格复用。
 *
 * 红线：一次调用最多执行一次检查（无自动重试）；不写 Evidence/Multica/TFS/远端；
 * 只产出可由既有 Evidence `local_validation.evidence_refs` 引用的诊断记录；
 * 不填 PASS 结论、不接入 Completion Gate。复用仅限同一 Run scope 且全部指纹/哈希严格一致。
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { UnknownError } from "../../cli/errors.js";
import { TOOL_VERSION } from "../../cli/version.js";
import {
  isSecretLikeEnvName,
  sha256Hex,
  stableJson,
  type ValidationCheckName,
  type ValidationRegistration,
} from "../../clients/validation-config.js";
import {
  ValidationOpError,
  computeValidationFingerprint,
  fingerprintsEqual,
  type ValidationFingerprint,
  type ValidationScope,
  type WorktreeIdentity,
} from "./validation-fingerprint.js";
import {
  runValidationProcess,
  type CleanupResult,
  type ProcessRunResult,
} from "./validation-process.js";

export const VALIDATION_RECORD_SCHEMA = "validation-record/v1";
/** EV-05：在线预热独立记录 schema，永不进入 PASS 复用扫描。 */
export const VALIDATION_WARMUP_RECORD_SCHEMA = "validation-warmup-record/v1";
export type ValidationPhase = "check" | "online_warmup";

export const RUNNER_LIMITS = {
  headBytesPerStream: 32 * 1024,
  tailBytesPerStream: 32 * 1024,
  maxAttemptScan: 200,
  maxRecordBytes: 1024 * 1024,
  maxLogFileBytes: 1024 * 1024,
  redactionCarryBytes: 8192,
} as const;

export type ValidationClassification = "PASS" | "FAIL" | "UNKNOWN";

export interface ValidationRecord {
  schema_version: typeof VALIDATION_RECORD_SCHEMA | typeof VALIDATION_WARMUP_RECORD_SCHEMA;
  complete: boolean;
  attempt_id: string;
  tool_version: string;
  issue: string;
  repo: string;
  check: ValidationCheckName;
  run_scope: {
    kind: "run" | "none";
    workdir: string | null;
    run_dir: string | null;
    manifest_path: string | null;
    manifest_digest: string | null;
    reason?: string;
  };
  worktree: { checkout: string; toplevel: string; git_dir: string };
  registration_digest: string;
  argv: string[];
  static_env: { keys: string[]; digest: string };
  fingerprint_before: ValidationFingerprint;
  fingerprint_after: ValidationFingerprint | null;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  timeout_ms: number;
  pid: number | null;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  spawn_failed: boolean;
  orphan_descendants: boolean;
  classification: ValidationClassification;
  code: string;
  reasons: string[];
  cleanup: CleanupResult;
  output: {
    stdout_bytes: number;
    stderr_bytes: number;
    truncated: boolean;
    log_bytes: number;
    tail_log_bytes: number;
    log_sha256: string;
    tail_log_sha256: string;
  };
  log_path: string;
  tail_log_path: string;
  record_path: string;
  persistence: "run_output" | "temporary";
}

export interface ValidationAttemptInput {
  issue: string;
  repo: string;
  check: ValidationCheckName;
  registration: ValidationRegistration;
  registrationDigest: string;
  scope: ValidationScope;
  checkout: string;
  worktree: WorktreeIdentity;
  env?: NodeJS.ProcessEnv;
  toolVersion?: string;
  /** 缺省 check；online_warmup 为显式单次预热，不扫描/不复用 PASS。 */
  phase?: ValidationPhase;
}

export interface ValidationAttemptOutcome {
  execution: "executed" | "reused";
  classification: ValidationClassification;
  code: string;
  reasons: string[];
  attempt_id: string;
  record: ValidationRecord;
  record_path: string;
  log_path: string;
  tail_log_path: string;
  fingerprint: ValidationFingerprint;
  duration_ms: number;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  cleanup: CleanupResult;
  output: ValidationRecord["output"];
  persistence: "run_output" | "temporary";
  reuse: { eligible: boolean; reason: string };
  evidence_refs: string[];
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function requireSafeSegment(value: string, what: string): void {
  if (!SAFE_SEGMENT_RE.test(value)) {
    throw new ValidationOpError("invalid_path_segment", `${what} 含非法路径字符: ${value}`);
  }
}

function collectSecrets(env: NodeJS.ProcessEnv): string[] {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!isSecretLikeEnvName(name)) continue;
    if (typeof value === "string" && value.length >= 4) secrets.add(value);
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

/** 文本脱敏（导出口径供单测）：已知秘密 env 值、Bearer/Basic/JWT、URL userinfo、常见凭据参数。 */
export function redactValidationText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]");
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED_JWT]");
  out = out.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g, "$1[REDACTED]@");
  out = out.replace(
    /(\b(?:token|password|passwd|secret|pat|authorization|api[_-]?key|private[_-]?key)\b\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /(--?(?:token|password|passwd|secret|pat|authorization|api[-_]?key|private[-_]?key)\s+)(\S+)/gi,
    "$1[REDACTED]",
  );
  return out;
}

/** 跨 chunk 流式脱敏：保留足够尾部 carry，避免秘密值/模式被 chunk 边界切断。 */
export class StreamRedactor {
  private carry: Buffer = Buffer.alloc(0);
  private readonly carryBytes: number;
  constructor(private readonly secrets: readonly string[]) {
    const longest = secrets.reduce((m, s) => Math.max(m, Buffer.byteLength(s, "utf8")), 0);
    this.carryBytes = Math.min(65_536, Math.max(RUNNER_LIMITS.redactionCarryBytes, longest + 256));
  }
  push(chunk: Buffer): Buffer {
    if (chunk.length === 0) return Buffer.alloc(0);
    const buf = Buffer.concat([this.carry, chunk]);
    if (buf.length <= this.carryBytes) {
      this.carry = buf;
      return Buffer.alloc(0);
    }
    let cut = buf.length - this.carryBytes;
    while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
    const emit = buf.subarray(0, cut);
    this.carry = buf.subarray(cut);
    return Buffer.from(redactValidationText(emit.toString("utf8"), this.secrets), "utf8");
  }
  flush(): Buffer {
    const buf = this.carry;
    this.carry = Buffer.alloc(0);
    if (buf.length === 0) return Buffer.alloc(0);
    return Buffer.from(redactValidationText(buf.toString("utf8"), this.secrets), "utf8");
  }
}

/** 有界头部 + 尾部缓冲；只占 O(limit) 内存，记录截断标志。 */
export class BoundedSink {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer = Buffer.alloc(0);
  totalBytes = 0;
  truncated = false;
  constructor(
    private readonly headLimit: number,
    private readonly tailLimit: number,
  ) {}
  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    if (this.headBytes < this.headLimit) {
      const take = Math.min(this.headLimit - this.headBytes, chunk.length);
      this.head.push(chunk.subarray(0, take));
      this.headBytes += take;
    }
    if (chunk.length >= this.tailLimit) {
      this.tail = chunk.subarray(chunk.length - this.tailLimit);
    } else {
      const combined = Buffer.concat([this.tail, chunk]);
      this.tail = combined.length > this.tailLimit ? combined.subarray(combined.length - this.tailLimit) : combined;
    }
    if (this.totalBytes > this.headLimit) this.truncated = true;
  }
  headBuffer(): Buffer {
    return Buffer.concat(this.head);
  }
  tailBuffer(): Buffer {
    return this.tail;
  }
}

function attemptIdNow(): string {
  const iso = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${iso}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function classificationOf(
  proc: ProcessRunResult,
  fpBefore: ValidationFingerprint,
  fpAfter: ValidationFingerprint | null,
  fpAfterError: string | null,
  phase: ValidationPhase,
): { classification: ValidationClassification; code: string; reasons: string[] } {
  const reasons: string[] = [];
  const warmup = phase === "online_warmup";
  const what = warmup ? "在线依赖预热命令" : "验证命令";
  if (proc.spawn_failed) {
    return { classification: "UNKNOWN", code: "spawn_failed", reasons: [proc.error ?? `${what}无法启动`] };
  }
  if (proc.timed_out) {
    return {
      classification: "UNKNOWN",
      code: "command_timeout",
      reasons: [`${what}超时（预算见 timeout_ms）；不自动重试${warmup ? "/不后台悬挂" : ""}`],
    };
  }
  if (proc.signal) {
    return { classification: "UNKNOWN", code: "process_signal", reasons: [`${what}被信号终止: ${proc.signal}`] };
  }
  if (proc.orphan_descendants) {
    return {
      classification: "UNKNOWN",
      code: "orphan_descendants",
      reasons: [`${what}退出后遗留后台后代进程（已尝试清理，不复用）`],
    };
  }
  if (proc.cleanup.status === "unconfirmed") {
    return {
      classification: "UNKNOWN",
      code: "cleanup_unconfirmed",
      reasons: [`进程清理无法确认: ${proc.cleanup.detail ?? proc.cleanup.method}`],
    };
  }
  if (!fpAfter) {
    return {
      classification: "UNKNOWN",
      code: "fingerprint_after_failed",
      reasons: [fpAfterError ?? "执行后指纹计算失败"],
    };
  }
  if (!fingerprintsEqual(fpBefore, fpAfter)) {
    return {
      classification: "UNKNOWN",
      code: "fingerprint_drift",
      reasons: [`${warmup ? "预热" : "执行"}期间指纹变化: before=${fpBefore.digest.slice(0, 16)} after=${fpAfter.digest.slice(0, 16)}`],
    };
  }
  if (proc.exit_code === 0) {
    return {
      classification: "PASS",
      code: warmup ? "warmup_succeeded" : "passed",
      reasons: [],
    };
  }
  if (proc.exit_code !== null) {
    if (warmup) {
      reasons.push(
        `在线依赖预热命令非零退出: exit_code=${proc.exit_code}；依赖仍不可得或在线失败；` +
          "不自动重试，不切换 -o/-llr/Profile",
      );
      return { classification: "FAIL", code: "dependency_unavailable", reasons };
    }
    reasons.push(`验证命令非零退出: exit_code=${proc.exit_code}`);
    return { classification: "FAIL", code: "check_failed", reasons };
  }
  return { classification: "UNKNOWN", code: "exit_unknown", reasons: [`${what}退出码不可确认`] };
}

function buildLogContent(
  header: string,
  sections: Array<{ name: string; body: Buffer; rawBytes: number; limit: number; truncated: boolean; kind: "head" | "tail" }>,
): Buffer {
  const parts: string[] = [header];
  for (const section of sections) {
    parts.push(`--- ${section.name} (${section.kind}, raw_bytes=${section.rawBytes}) ---\n`);
    parts.push(section.body.toString("utf8"));
    if (section.truncated) {
      parts.push(
        `\n[${section.name} ${section.kind} truncated: kept ${section.body.length} bytes of ${section.rawBytes}; limit=${section.limit}]\n`,
      );
    } else if (!section.body.toString("utf8").endsWith("\n")) {
      parts.push("\n");
    }
  }
  return Buffer.from(parts.join(""), "utf8");
}

function normalizeForCompare(p: string): string {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** 严格读取可复用 PASS 记录；任何字段/身份/日志哈希不匹配一律返回 null（不复用）。 */
function readReusableRecord(
  candidateDir: string,
  expected: {
    issue: string;
    repo: string;
    check: string;
    registrationDigest: string;
    scope: Extract<ValidationScope, { kind: "run" }>;
    worktree: WorktreeIdentity;
    currentFingerprint: ValidationFingerprint;
  },
): { record: ValidationRecord; recordPath: string; logPath: string; tailLogPath: string } | null {
  try {
    const dirStat = lstatSync(candidateDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
    const recordPath = join(candidateDir, "record.json");
    const recStat = lstatSync(recordPath);
    if (!recStat.isFile() || recStat.isSymbolicLink() || recStat.size <= 0 || recStat.size > RUNNER_LIMITS.maxRecordBytes) return null;
    const parsed = JSON.parse(readFileSync(recordPath, "utf8")) as unknown;
    if (!isObj(parsed)) return null;
    const rec = parsed as unknown as ValidationRecord;
    if (rec.schema_version !== VALIDATION_RECORD_SCHEMA || rec.complete !== true) return null;
    if (typeof rec.attempt_id !== "string" || rec.attempt_id !== basename(candidateDir)) return null;
    if (rec.issue !== expected.issue || rec.repo !== expected.repo || rec.check !== expected.check) return null;
    if (rec.registration_digest !== expected.registrationDigest) return null;
    if (!isObj(rec.run_scope) || !isObj(rec.worktree)) return null;
    if (rec.run_scope.kind !== "run") return null;
    if (rec.run_scope.workdir !== expected.scope.workdir) return null;
    if (rec.run_scope.run_dir !== expected.scope.run_dir) return null;
    if (rec.run_scope.manifest_path !== expected.scope.manifest_path) return null;
    if (rec.run_scope.manifest_digest !== expected.scope.manifest_digest) return null;
    if (rec.worktree.checkout !== expected.worktree.checkout) return null;
    if (rec.worktree.toplevel !== expected.worktree.toplevel) return null;
    if (rec.worktree.git_dir !== expected.worktree.git_dir) return null;
    if (rec.classification !== "PASS") return null;
    if (rec.exit_code !== 0 || rec.signal !== null) return null;
    if (rec.timed_out !== false || rec.spawn_failed !== false || rec.orphan_descendants !== false) return null;
    if (!isObj(rec.cleanup) || (rec.cleanup.status !== "not_needed" && rec.cleanup.status !== "confirmed")) return null;
    if (!isObj(rec.fingerprint_before) || !isObj(rec.fingerprint_after)) return null;
    const beforeJson = stableJson(rec.fingerprint_before);
    const afterJson = stableJson(rec.fingerprint_after);
    const currentJson = stableJson(expected.currentFingerprint);
    if (beforeJson !== afterJson || afterJson !== currentJson) return null;
    if (!isObj(rec.output)) return null;
    const out = rec.output;
    if (!isInt(out.log_bytes) || !isInt(out.tail_log_bytes)) return null;
    if (typeof out.log_sha256 !== "string" || typeof out.tail_log_sha256 !== "string") return null;
    if (typeof rec.log_path !== "string" || typeof rec.tail_log_path !== "string") return null;
    const expectedLog = join(candidateDir, "output.log");
    const expectedTail = join(candidateDir, "output.tail.log");
    if (normalizeForCompare(rec.log_path) !== normalizeForCompare(expectedLog)) return null;
    if (normalizeForCompare(rec.tail_log_path) !== normalizeForCompare(expectedTail)) return null;
    if (rec.persistence !== "run_output") return null;
    if (expected.scope.kind !== "run") return null;

    const verifyLog = (path: string, expectedBytes: number, expectedHash: string): boolean => {
      const st = lstatSync(path);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > RUNNER_LIMITS.maxLogFileBytes) return false;
      if (st.size !== expectedBytes) return false;
      const buf = readFileSync(path);
      return buf.length === expectedBytes && sha256Hex(buf) === expectedHash;
    };
    if (!verifyLog(expectedLog, out.log_bytes, out.log_sha256)) return null;
    if (!verifyLog(expectedTail, out.tail_log_bytes, out.tail_log_sha256)) return null;
    return { record: rec, recordPath, logPath: expectedLog, tailLogPath: expectedTail };
  } catch {
    return null;
  }
}

function scanReusable(
  input: ValidationAttemptInput,
  currentFingerprint: ValidationFingerprint,
): { record: ValidationRecord; recordPath: string; logPath: string; tailLogPath: string } | null {
  if (input.scope.kind !== "run") return null;
  const checkDir = join(
    input.scope.run_dir,
    "output",
    "rondo",
    "validation",
    input.issue,
    input.repo,
    input.check,
  );
  let entries: Array<{ name: string; isDir: boolean }>;
  try {
    entries = readdirSync(checkDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .map((e) => ({ name: e.name, isDir: true }))
      .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
      .slice(0, RUNNER_LIMITS.maxAttemptScan);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const hit = readReusableRecord(join(checkDir, entry.name), {
      issue: input.issue,
      repo: input.repo,
      check: input.check,
      registrationDigest: input.registrationDigest,
      scope: input.scope,
      worktree: input.worktree,
      currentFingerprint,
    });
    if (hit) return hit;
  }
  return null;
}

function runScopeField(scope: ValidationScope): ValidationRecord["run_scope"] {
  if (scope.kind === "run") {
    return {
      kind: "run",
      workdir: scope.workdir,
      run_dir: scope.run_dir,
      manifest_path: scope.manifest_path,
      manifest_digest: scope.manifest_digest,
    };
  }
  return {
    kind: "none",
    workdir: null,
    run_dir: null,
    manifest_path: null,
    manifest_digest: null,
    reason: scope.reason,
  };
}

function writeAtomicRecord(recordPath: string, record: ValidationRecord): void {
  if (existsSync(recordPath)) throw new ValidationOpError("record_exists", `记录已存在，不覆盖历史 attempt: ${recordPath}`);
  const tmp = join(resolve(recordPath, ".."), `.record.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(tmp, recordPath);
  } catch (exc) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup */
    }
    throw new ValidationOpError("record_write_failed", `记录写入失败: ${exc instanceof Error ? exc.message : String(exc)}`);
  }
}

/**
 * 执行一次验证（或严格复用同一 Run 内已通过记录）。
 * 调用前已通过 resolveValidationScope / verifyWorktreeIdentity 校验身份。
 */
export async function runValidationAttempt(input: ValidationAttemptInput): Promise<ValidationAttemptOutcome> {
  requireSafeSegment(input.issue, "issue");
  requireSafeSegment(input.repo, "repo");
  const phase = input.phase ?? "check";
  const warmup = phase === "online_warmup";
  const recordSchema = warmup ? VALIDATION_WARMUP_RECORD_SCHEMA : VALIDATION_RECORD_SCHEMA;
  const effectiveEnv: NodeJS.ProcessEnv = { ...(input.env ?? process.env), ...input.registration.env };
  const toolVersion = input.toolVersion ?? TOOL_VERSION;

  const fpBefore = await computeValidationFingerprint({
    checkout: input.checkout,
    repo: input.repo,
    check: input.check,
    registration: input.registration,
    registrationDigest: input.registrationDigest,
    env: effectiveEnv,
    toolVersion,
  });

  if (!warmup && input.scope.kind === "run") {
    const hit = scanReusable(input, fpBefore);
    if (hit) {
      return {
        execution: "reused",
        classification: hit.record.classification,
        code: "reused_pass",
        reasons: [],
        attempt_id: hit.record.attempt_id,
        record: hit.record,
        record_path: hit.recordPath,
        log_path: hit.logPath,
        tail_log_path: hit.tailLogPath,
        fingerprint: fpBefore,
        duration_ms: hit.record.duration_ms,
        exit_code: 0,
        signal: null,
        timed_out: false,
        cleanup: hit.record.cleanup,
        output: hit.record.output,
        persistence: "run_output",
        reuse: { eligible: true, reason: "matched_pass_record" },
        evidence_refs: [hit.recordPath, hit.logPath, hit.tailLogPath],
      };
    }
  }

  const attemptId = attemptIdNow();
  let attemptDir: string;
  let persistence: ValidationRecord["persistence"];
  if (input.scope.kind === "run") {
    attemptDir = join(
      input.scope.run_dir,
      "output",
      "rondo",
      "validation",
      input.issue,
      input.repo,
      input.check,
      ...(warmup ? ["warmup"] : []),
      attemptId,
    );
    try {
      mkdirSync(attemptDir, { recursive: true });
    } catch (exc) {
      throw new ValidationOpError("record_dir_failed", `诊断目录创建失败: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
    persistence = "run_output";
  } else {
    try {
      attemptDir = mkdtempSync(join(tmpdir(), warmup ? "rondo-warmup-" : "rondo-validation-"));
    } catch (exc) {
      throw new ValidationOpError("record_dir_failed", `临时诊断目录创建失败: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
    persistence = "temporary";
  }
  const recordPath = join(attemptDir, "record.json");
  const logPath = join(attemptDir, "output.log");
  const tailLogPath = join(attemptDir, "output.tail.log");
  if (existsSync(recordPath)) throw new ValidationOpError("record_exists", `记录已存在，不覆盖: ${recordPath}`);

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const secrets = collectSecrets(effectiveEnv);
  const stdoutRedactor = new StreamRedactor(secrets);
  const stderrRedactor = new StreamRedactor(secrets);
  const stdoutSink = new BoundedSink(RUNNER_LIMITS.headBytesPerStream, RUNNER_LIMITS.tailBytesPerStream);
  const stderrSink = new BoundedSink(RUNNER_LIMITS.headBytesPerStream, RUNNER_LIMITS.tailBytesPerStream);

  let proc: ProcessRunResult;
  try {
    proc = await runValidationProcess({
      argv: input.registration.argv,
      cwd: input.checkout,
      env: effectiveEnv,
      timeoutMs: input.registration.timeout_ms,
      onStdout: (chunk) => {
        const redacted = stdoutRedactor.push(chunk);
        if (redacted.length) stdoutSink.push(redacted);
      },
      onStderr: (chunk) => {
        const redacted = stderrRedactor.push(chunk);
        if (redacted.length) stderrSink.push(redacted);
      },
    });
    const tailOut = stdoutRedactor.flush();
    if (tailOut.length) stdoutSink.push(tailOut);
    const tailErr = stderrRedactor.flush();
    if (tailErr.length) stderrSink.push(tailErr);
  } catch (exc) {
    throw new ValidationOpError("process_runner_failed", `验证执行器异常: ${exc instanceof Error ? exc.message : String(exc)}`);
  }

  let fpAfter: ValidationFingerprint | null = null;
  let fpAfterError: string | null = null;
  try {
    fpAfter = await computeValidationFingerprint({
      checkout: input.checkout,
      repo: input.repo,
      check: input.check,
      registration: input.registration,
      registrationDigest: input.registrationDigest,
      env: effectiveEnv,
      toolVersion,
    });
  } catch (exc) {
    fpAfter = null;
    fpAfterError = exc instanceof Error ? `${(exc as { code?: string }).code ?? "fingerprint_after_failed"}: ${exc.message}` : String(exc);
  }

  const verdict = classificationOf(proc, fpBefore, fpAfter, fpAfterError, phase);
  const argvRedacted = input.registration.argv.map((arg) => redactValidationText(arg, secrets));
  const header = [
    warmup ? "rondo online dependency warmup attempt" : "rondo validation attempt",
    `schema: ${recordSchema}`,
    `phase: ${phase}`,
    `attempt_id: ${attemptId}`,
    `issue: ${input.issue}`,
    `repo: ${input.repo}`,
    `check: ${input.check}`,
    `started_at: ${startedAt}`,
    `timeout_ms: ${input.registration.timeout_ms}`,
    `argv_redacted: ${JSON.stringify(argvRedacted)}`,
    `persistence: ${persistence}`,
    `run_scope_kind: ${input.scope.kind}`,
    "",
  ].join("\n");

  const outputLog = buildLogContent(header, [
    {
      name: "stdout",
      kind: "head",
      body: stdoutSink.headBuffer(),
      rawBytes: proc.stdout_bytes,
      limit: RUNNER_LIMITS.headBytesPerStream,
      truncated: stdoutSink.truncated,
    },
    {
      name: "stderr",
      kind: "head",
      body: stderrSink.headBuffer(),
      rawBytes: proc.stderr_bytes,
      limit: RUNNER_LIMITS.headBytesPerStream,
      truncated: stderrSink.truncated,
    },
  ]);
  const tailLog = buildLogContent(header, [
    {
      name: "stdout",
      kind: "tail",
      body: stdoutSink.tailBuffer(),
      rawBytes: proc.stdout_bytes,
      limit: RUNNER_LIMITS.tailBytesPerStream,
      truncated: stdoutSink.truncated,
    },
    {
      name: "stderr",
      kind: "tail",
      body: stderrSink.tailBuffer(),
      rawBytes: proc.stderr_bytes,
      limit: RUNNER_LIMITS.tailBytesPerStream,
      truncated: stderrSink.truncated,
    },
  ]);

  try {
    if (outputLog.length > RUNNER_LIMITS.maxLogFileBytes || tailLog.length > RUNNER_LIMITS.maxLogFileBytes) {
      throw new UnknownError("日志超过安全限额");
    }
    writeFileSync(logPath, outputLog, { flag: "wx" });
    writeFileSync(tailLogPath, tailLog, { flag: "wx" });
  } catch (exc) {
    throw new ValidationOpError("log_write_failed", `诊断日志写入失败: ${exc instanceof Error ? exc.message : String(exc)}`);
  }

  const finishedMs = Date.now();
  const output: ValidationRecord["output"] = {
    stdout_bytes: proc.stdout_bytes,
    stderr_bytes: proc.stderr_bytes,
    truncated: stdoutSink.truncated || stderrSink.truncated,
    log_bytes: outputLog.length,
    tail_log_bytes: tailLog.length,
    log_sha256: sha256Hex(outputLog),
    tail_log_sha256: sha256Hex(tailLog),
  };

  const record: ValidationRecord = {
    schema_version: recordSchema,
    complete: true,
    attempt_id: attemptId,
    tool_version: toolVersion,
    issue: input.issue,
    repo: input.repo,
    check: input.check,
    run_scope: runScopeField(input.scope),
    worktree: {
      checkout: input.worktree.checkout,
      toplevel: input.worktree.toplevel,
      git_dir: input.worktree.git_dir,
    },
    registration_digest: input.registrationDigest,
    argv: argvRedacted,
    static_env: {
      keys: Object.keys(input.registration.env).sort(),
      digest: sha256Hex(stableJson(input.registration.env)),
    },
    fingerprint_before: fpBefore,
    fingerprint_after: fpAfter,
    started_at: startedAt,
    finished_at: new Date(finishedMs).toISOString(),
    duration_ms: finishedMs - startedMs,
    timeout_ms: input.registration.timeout_ms,
    pid: proc.pid,
    exit_code: proc.exit_code,
    signal: proc.signal,
    timed_out: proc.timed_out,
    spawn_failed: proc.spawn_failed,
    orphan_descendants: proc.orphan_descendants,
    classification: verdict.classification,
    code: verdict.code,
    reasons: verdict.reasons,
    cleanup: proc.cleanup,
    output,
    log_path: logPath,
    tail_log_path: tailLogPath,
    record_path: recordPath,
    persistence,
  };
  writeAtomicRecord(recordPath, record);

  const reuse = warmup
    ? { eligible: false, reason: "online_warmup_not_reusable" }
    : input.scope.kind === "run"
      ? {
          eligible: verdict.classification === "PASS",
          reason: verdict.classification === "PASS" ? "pass_record_available" : `not_pass:${verdict.classification}`,
        }
      : { eligible: false, reason: input.scope.reason || "run_context_unavailable" };

  return {
    execution: "executed",
    classification: verdict.classification,
    code: verdict.code,
    reasons: verdict.reasons,
    attempt_id: attemptId,
    record,
    record_path: recordPath,
    log_path: logPath,
    tail_log_path: tailLogPath,
    fingerprint: fpAfter ?? fpBefore,
    duration_ms: record.duration_ms,
    exit_code: proc.exit_code,
    signal: proc.signal,
    timed_out: proc.timed_out,
    cleanup: proc.cleanup,
    output,
    persistence,
    reuse,
    evidence_refs: [recordPath, logPath, tailLogPath],
  };
}
