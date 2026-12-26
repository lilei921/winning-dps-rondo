/**
 * clients/validation-config.ts — M4 验证 Runner 登记配置唯一 Owner。
 *
 * 单一规则 Owner：本模块负责 repo-registry 中 `validation` overlay 的窄类型、严格校验、
 * 规范化与摘要；Sync 投影、Brief 展示和 `dev validate` 执行共用同一份解析，不双写规则。
 * 只接受静态登记 argv 与预算；命令字符串/占位符/shell 包装/秘密参数一律拒绝。
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { UnknownError } from "../cli/errors.js";

export const VALIDATION_SCHEMA_VERSION = "validation-config/v1";
export const VALIDATION_CHECKS = ["lint", "build", "compile", "test"] as const;
export type ValidationCheckName = (typeof VALIDATION_CHECKS)[number];

export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 3_600_000;
/** EV-05：在线依赖预热默认 120s，硬上限 600s（单次、不自动重试）。 */
export const DEFAULT_ONLINE_WARMUP_TIMEOUT_MS = 120_000;
export const MAX_ONLINE_WARMUP_TIMEOUT_MS = 600_000;
export const ONLINE_WARMUP_DIGEST_SCHEMA = "validation-online-warmup/v1";
/** 工具链探针固定短超时（不开放每仓配置，防借探针拉长预算）。 */
export const TOOLCHAIN_PROBE_TIMEOUT_MS = 8_000;

const ALLOWED_CHECK_KEYS = new Set(["argv", "timeout_ms", "env", "toolchain", "fingerprint_env", "online_warmup"]);
const ALLOWED_WARMUP_KEYS = new Set(["argv", "timeout_ms", "env", "toolchain", "fingerprint_env"]);
const ALLOWED_PROBE_KEYS = new Set(["name", "argv"]);
const PROBE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ARG_LENGTH = 4_096;
const MAX_ARGV_LENGTH = 64;

const SHELL_NAMES = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "ash",
  "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
  "wsl", "wscript", "cscript", "cscript.exe", "wscript.exe",
]);
const SHELL_EXEC_FLAGS = new Set(["-c", "-lc", "/c", "/k", "-command", "-encodedcommand"]);

const SECRET_ENV_TOKENS = new Set([
  "TOKEN", "TOKENS", "SECRET", "SECRETS", "PASSWORD", "PASSWORDS", "PASSWD",
  "PAT", "AUTH", "AUTHORIZATION", "CREDENTIAL", "CREDENTIALS",
  "PRIVATE_KEY", "API_KEY", "APIKEY", "ACCESS_KEY", "COOKIE",
]);

const SECRET_FLAG_RE = /^--?[a-z0-9_-]*(token|password|passwd|secret|pat|authorization|api[-_]?key|private[-_]?key)(=|$)/i;
const URL_USERINFO_RE = /:\/\/[^/\s:@]+:[^/\s@]+@/;
const AUTH_VALUE_RE = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i;
const PLACEHOLDER_RE = /\{\{|\$\{|\$\(|%\("/;

export interface ValidationToolchainProbe {
  name: string;
  argv: string[];
}

export interface ValidationRegistration {
  argv: string[];
  timeout_ms: number;
  env: Record<string, string>;
  toolchain: ValidationToolchainProbe[];
  fingerprint_env: string[];
  /** 可选 EV-05 在线依赖预热登记（仅显式 `dev warmup` 执行，不自动触发/不参与 PASS 复用）。 */
  online_warmup?: ValidationRegistration;
}

export type ValidationOverlay = Record<string, Partial<Record<ValidationCheckName, ValidationRegistration>>>;

export function isValidationCheck(value: string): value is ValidationCheckName {
  return (VALIDATION_CHECKS as readonly string[]).includes(value);
}

export function isSecretLikeEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  const tokens = upper.split(/[^A-Z0-9]+/).filter(Boolean);
  if (tokens.some((token) => SECRET_ENV_TOKENS.has(token))) return true;
  // 下划线拆开后仍属秘密的复合名（GITHUB_APIKEY 等；避免误伤 MONKEY 类普通词用后缀判定）
  const compact = upper.replace(/[^A-Z0-9]/g, "");
  return ["APIKEY", "ACCESSKEY", "PRIVATEKEY"].some((k) => compact.includes(k));
}

function controlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function argProblem(arg: unknown, label: string): string | null {
  if (typeof arg !== "string") return `${label} 必须是字符串`;
  if (arg.trim() === "") return `${label} 不能为空`;
  if (arg.length > MAX_ARG_LENGTH) return `${label} 过长`;
  if (controlChar(arg)) return `${label} 含控制字符`;
  if (PLACEHOLDER_RE.test(arg)) return `${label} 含动态占位符`;
  if (URL_USERINFO_RE.test(arg)) return `${label} 含 URL userinfo 凭据`;
  if (AUTH_VALUE_RE.test(arg)) return `${label} 含 Authorization 凭据值`;
  if (SECRET_FLAG_RE.test(arg)) return `${label} 含秘密类参数`;
  return null;
}

function validateArgv(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new UnknownError(`${what}.argv 必须是非空字符串数组`);
  if (value.length > MAX_ARGV_LENGTH) throw new UnknownError(`${what}.argv 元素过多`);
  for (let i = 0; i < value.length; i++) {
    const problem = argProblem(value[i], `${what}.argv[${i}]`);
    if (problem) throw new UnknownError(problem);
    if (i === 0) {
      const base = basename((value[0] as string).replace(/\\/g, "/")).toLowerCase();
      if (SHELL_NAMES.has(base)) throw new UnknownError(`${what}.argv[0] 禁止 shell 包装: ${base}`);
    } else if (SHELL_EXEC_FLAGS.has((value[i] as string).toLowerCase())) {
      throw new UnknownError(`${what}.argv 禁止 shell 执行参数: ${value[i]}`);
    }
  }
  return [...(value as string[])];
}

function validateEnv(value: unknown, what: string): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UnknownError(`${what}.env 必须是对象`);
  }
  const out: Record<string, string> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (!ENV_NAME_RE.test(key)) throw new UnknownError(`${what}.env 变量名非法: ${key}`);
    if (isSecretLikeEnvName(key)) throw new UnknownError(`${what}.env 禁止秘密类变量: ${key}`);
    if (typeof v !== "string" || controlChar(v)) throw new UnknownError(`${what}.env.${key} 必须是单行字符串`);
    out[key] = v;
  }
  return out;
}

function validateFingerprintEnv(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new UnknownError(`${what}.fingerprint_env 必须是字符串数组`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !ENV_NAME_RE.test(item)) {
      throw new UnknownError(`${what}.fingerprint_env 变量名非法: ${String(item)}`);
    }
    if (isSecretLikeEnvName(item)) throw new UnknownError(`${what}.fingerprint_env 禁止秘密类变量: ${item}`);
    if (out.includes(item)) throw new UnknownError(`${what}.fingerprint_env 重复: ${item}`);
    out.push(item);
  }
  return out;
}

function validateToolchain(value: unknown, what: string): ValidationToolchainProbe[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new UnknownError(`${what}.toolchain 必须至少登记一个只读版本探针`);
  }
  if (value.length > 16) throw new UnknownError(`${what}.toolchain 探针过多`);
  const names = new Set<string>();
  const out: ValidationToolchainProbe[] = [];
  for (let i = 0; i < value.length; i++) {
    const probe = value[i];
    if (typeof probe !== "object" || probe === null || Array.isArray(probe)) {
      throw new UnknownError(`${what}.toolchain[${i}] 必须是对象`);
    }
    const rec = probe as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!ALLOWED_PROBE_KEYS.has(key)) throw new UnknownError(`${what}.toolchain[${i}] 未知字段: ${key}`);
    }
    if (typeof rec.name !== "string" || !PROBE_NAME_RE.test(rec.name)) {
      throw new UnknownError(`${what}.toolchain[${i}].name 非法`);
    }
    if (names.has(rec.name)) throw new UnknownError(`${what}.toolchain 探针名重复: ${rec.name}`);
    names.add(rec.name);
    out.push({ name: rec.name, argv: validateArgv(rec.argv, `${what}.toolchain[${i}]`) });
  }
  return out;
}

function validateOnlineWarmup(
  value: unknown,
  what: string,
  defaults: Pick<ValidationRegistration, "env" | "toolchain" | "fingerprint_env">,
): ValidationRegistration {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UnknownError(`${what} 必须是对象`);
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_WARMUP_KEYS.has(key)) throw new UnknownError(`${what} 未知字段: ${key}`);
  }
  const argv = validateArgv(rec.argv, what);
  const timeout = rec.timeout_ms === undefined ? DEFAULT_ONLINE_WARMUP_TIMEOUT_MS : rec.timeout_ms;
  if (
    typeof timeout !== "number" || !Number.isInteger(timeout) ||
    timeout < MIN_TIMEOUT_MS || timeout > MAX_ONLINE_WARMUP_TIMEOUT_MS
  ) {
    throw new UnknownError(`${what}.timeout_ms 必须是 ${MIN_TIMEOUT_MS}..${MAX_ONLINE_WARMUP_TIMEOUT_MS} 的整数`);
  }
  return {
    argv,
    timeout_ms: timeout,
    env: rec.env === undefined ? { ...defaults.env } : validateEnv(rec.env, what),
    toolchain: rec.toolchain === undefined
      ? defaults.toolchain.map((p) => ({ ...p, argv: [...p.argv] }))
      : validateToolchain(rec.toolchain, what),
    fingerprint_env: rec.fingerprint_env === undefined
      ? [...defaults.fingerprint_env]
      : validateFingerprintEnv(rec.fingerprint_env, what),
  };
}

function validateRegistration(repo: string, check: ValidationCheckName, value: unknown): ValidationRegistration {
  const what = `validation.${repo}.${check}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UnknownError(`${what} 必须是对象`);
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_CHECK_KEYS.has(key)) throw new UnknownError(`${what} 未知字段: ${key}`);
  }
  const argv = validateArgv(rec.argv, what);
  const timeout = rec.timeout_ms;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < MIN_TIMEOUT_MS || timeout > MAX_TIMEOUT_MS) {
    throw new UnknownError(`${what}.timeout_ms 必须是 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 的整数`);
  }
  const registration: ValidationRegistration = {
    argv,
    timeout_ms: timeout,
    env: validateEnv(rec.env, what),
    toolchain: validateToolchain(rec.toolchain, what),
    fingerprint_env: validateFingerprintEnv(rec.fingerprint_env, what),
  };
  if (rec.online_warmup !== undefined) {
    registration.online_warmup = validateOnlineWarmup(rec.online_warmup, `${what}.online_warmup`, registration);
  }
  return registration;
}

/** 校验并规范化 base `validation` overlay；缺省（undefined）返回空表，遇到任何非法项立即抛错。 */
export function parseValidationOverlay(value: unknown, knownRepoKeys: ReadonlySet<string>): ValidationOverlay {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UnknownError("validation overlay 必须是对象");
  }
  const out: ValidationOverlay = {};
  for (const repo of Object.keys(value as Record<string, unknown>).sort()) {
    if (!repo.trim()) throw new UnknownError("validation overlay 仓库键不能为空");
    if (!knownRepoKeys.has(repo)) throw new UnknownError(`validation overlay 未知仓库: ${repo}`);
    const checks = (value as Record<string, unknown>)[repo];
    if (typeof checks !== "object" || checks === null || Array.isArray(checks)) {
      throw new UnknownError(`validation.${repo} 必须是检查映射对象`);
    }
    const checkKeys = Object.keys(checks as Record<string, unknown>);
    if (checkKeys.length === 0) throw new UnknownError(`validation.${repo} 至少登记一个检查`);
    const entry: Partial<Record<ValidationCheckName, ValidationRegistration>> = {};
    for (const check of checkKeys.sort()) {
      if (!isValidationCheck(check)) throw new UnknownError(`validation.${repo} 未知检查类型: ${check}`);
      entry[check] = validateRegistration(repo, check, (checks as Record<string, unknown>)[check]);
    }
    out[repo] = entry;
  }
  return out;
}

export function validationRegistrationDigest(
  repo: string,
  check: ValidationCheckName,
  registration: ValidationRegistration,
): string {
  const canonical: Record<string, unknown> = {
    schema: VALIDATION_SCHEMA_VERSION,
    repo,
    check,
    argv: registration.argv,
    timeout_ms: registration.timeout_ms,
    env: registration.env,
    toolchain: registration.toolchain,
    fingerprint_env: registration.fingerprint_env,
  };
  if (registration.online_warmup) canonical.online_warmup = registration.online_warmup;
  return sha256Hex(stableJson(canonical));
}

export function onlineWarmupDigest(
  repo: string,
  check: ValidationCheckName,
  warmup: ValidationRegistration,
): string {
  return sha256Hex(stableJson({
    schema: ONLINE_WARMUP_DIGEST_SCHEMA,
    repo,
    check,
    argv: warmup.argv,
    timeout_ms: warmup.timeout_ms,
    env: warmup.env,
    toolchain: warmup.toolchain,
    fingerprint_env: warmup.fingerprint_env,
  }));
}

export type ResolvedOnlineWarmup =
  | { ok: true; registration: ValidationRegistration; digest: string }
  | { ok: false; code: "validation_not_registered" | "online_warmup_not_registered" | "validation_config_invalid"; reason: string };

/** 解析某检查显式登记的 `online_warmup`；缺登记/缺检查/配置非法分别报告，不回退自动执行。 */
export function resolveOnlineWarmupRegistration(
  entry: unknown,
  repo: string,
  check: string,
): ResolvedOnlineWarmup {
  if (!isValidationCheck(check)) {
    return { ok: false, code: "validation_not_registered", reason: `未知检查类型: ${check}` };
  }
  if (typeof entry !== "object" || entry === null) {
    return { ok: false, code: "online_warmup_not_registered", reason: `仓库 ${repo} 未登记 ${check} 在线预热` };
  }
  const validation = (entry as Record<string, unknown>).validation;
  if (validation === undefined) {
    return { ok: false, code: "online_warmup_not_registered", reason: `仓库 ${repo} 未登记 ${check} 在线预热` };
  }
  try {
    const overlay = parseValidationOverlay({ [repo]: validation }, new Set([repo]));
    const warmup = overlay[repo]?.[check]?.online_warmup;
    if (!warmup) {
      return { ok: false, code: "online_warmup_not_registered", reason: `仓库 ${repo} 未登记 ${check}.online_warmup` };
    }
    return { ok: true, registration: warmup, digest: onlineWarmupDigest(repo, check, warmup) };
  } catch (exc) {
    return {
      ok: false,
      code: "validation_config_invalid",
      reason: exc instanceof Error ? exc.message : String(exc),
    };
  }
}

export type ResolvedValidation =
  | { ok: true; registration: ValidationRegistration; digest: string }
  | { ok: false; code: "validation_not_registered" | "validation_config_invalid"; reason: string };

/** 从 repo-registry 的 registry[repo].validation 解析登记项；缺登记与配置非法分开报告。 */
export function resolveValidationRegistration(
  entry: unknown,
  repo: string,
  check: string,
): ResolvedValidation {
  if (!isValidationCheck(check)) {
    return { ok: false, code: "validation_not_registered", reason: `未知检查类型: ${check}` };
  }
  if (typeof entry !== "object" || entry === null) {
    return { ok: false, code: "validation_not_registered", reason: `仓库 ${repo} 未登记验证命令` };
  }
  const validation = (entry as Record<string, unknown>).validation;
  if (validation === undefined) {
    return { ok: false, code: "validation_not_registered", reason: `仓库 ${repo} 未登记验证命令` };
  }
  try {
    const overlay = parseValidationOverlay({ [repo]: validation }, new Set([repo]));
    const registration = overlay[repo]?.[check];
    if (!registration) {
      return { ok: false, code: "validation_not_registered", reason: `仓库 ${repo} 未登记 ${check} 检查` };
    }
    return { ok: true, registration, digest: validationRegistrationDigest(repo, check, registration) };
  } catch (exc) {
    return {
      ok: false,
      code: "validation_config_invalid",
      reason: exc instanceof Error ? exc.message : String(exc),
    };
  }
}

export interface ValidationBriefProjection {
  status: "not_registered" | "registered" | "invalid";
  reference: string | null;
  registered_checks?: ValidationCheckName[];
  commands?: Record<string, string>;
  warmup_commands?: Record<string, string>;
  reason?: string;
}

/** Brief 只读投影：给出已登记检查与可执行命令，不执行检查、不读取历史 PASS。 */
export function validationBriefProjection(
  issue: string,
  repo: string,
  registryEntry: unknown,
  reference: string | null,
): ValidationBriefProjection {
  const validation = typeof registryEntry === "object" && registryEntry !== null
    ? (registryEntry as Record<string, unknown>).validation
    : undefined;
  if (validation === undefined) return { status: "not_registered", reference };
  try {
    const overlay = parseValidationOverlay({ [repo]: validation }, new Set([repo]));
    const checks = (Object.keys(overlay[repo] ?? {}) as ValidationCheckName[]).sort();
    if (checks.length === 0) return { status: "not_registered", reference };
    const commands: Record<string, string> = {};
    const warmupCommands: Record<string, string> = {};
    for (const check of checks) {
      commands[check] = `rondo dev validate --issue ${issue} --repo ${repo} --check ${check}`;
      if (overlay[repo]?.[check]?.online_warmup) {
        warmupCommands[check] = `rondo dev warmup --issue ${issue} --repo ${repo} --check ${check}`;
      }
    }
    return {
      status: "registered",
      reference,
      registered_checks: checks,
      commands,
      ...(Object.keys(warmupCommands).length > 0 ? { warmup_commands: warmupCommands } : {}),
    };
  } catch (exc) {
    return {
      status: "invalid",
      reference,
      registered_checks: [],
      commands: {},
      reason: exc instanceof Error ? exc.message : String(exc),
    };
  }
}
