/**
 * commands/dev/validation-cli.ts — dev validate / dev warmup 共用的参数与目标范围解析。
 *
 * 只做 CLI 输入边界、repo-registry 配置/仓库项/checkout/Run scope/worktree 解析；
 * 验证/预热登记规则仍由 clients/validation-config.ts 唯一持有，执行仍由 Runner 负责。
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseFlags } from "../../cli/chain.js";
import { resolveRepoRegistryConfig } from "../../clients/config-discovery.js";
import type { BaseRegistryConfig } from "../../clients/config.js";
import {
  absInputPath,
  rootRepoErrorFields,
  RootRepoError,
  resolveRuntimePaths,
} from "../../clients/runtime-paths.js";
import { isValidationCheck, type ValidationCheckName } from "../../clients/validation-config.js";
import { devHelp, wantsHelp } from "./contract.js";
import {
  resolveValidationScope,
  ValidationOpError,
  verifyWorktreeIdentity,
  type ValidationScope,
  type WorktreeIdentity,
} from "./validation-fingerprint.js";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VALUE_OPTIONS = new Set(["issue", "repo", "check", "config", "root-repo"]);
const BOOLEAN_FLAGS = new Set(["help"]);

export interface RegistryRepoEntry {
  repo_path?: string;
  validation?: unknown;
}

export interface ValidationConfig extends BaseRegistryConfig {
  registry?: Record<string, RegistryRepoEntry>;
}

export interface ParsedValidationCli {
  issue: string;
  repo: string;
  check: ValidationCheckName;
  configArg?: string;
  rootRepoArg?: string;
}

export type ParseValidationCliResult =
  | { kind: "ok"; args: ParsedValidationCli }
  | { kind: "exit"; code: number; stdout?: string; stderr?: string };

function hasDisallowedArgv(argv: readonly string[], values: Record<string, string>, flags: Set<string>): boolean {
  for (const key of Object.keys(values)) {
    if (!VALUE_OPTIONS.has(key)) return true;
  }
  for (const key of flags) {
    if (!BOOLEAN_FLAGS.has(key)) return true;
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) return true;
    const key = arg.slice(2);
    if (VALUE_OPTIONS.has(key)) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) i++;
    }
  }
  return false;
}

/** 共用 CLI 参数边界：无 --command/追加参数/秘密/任意输出目录；非法输入 exit 64。 */
export function parseValidationCli(argv: string[], usage: string, helpKey: string): ParseValidationCliResult {
  if (wantsHelp(argv)) return { kind: "exit", code: 0, stdout: devHelp(helpKey) };
  const { values, flags } = parseFlags(argv);
  if (hasDisallowedArgv(argv, values, flags)) {
    return {
      kind: "exit",
      code: 64,
      stderr: "未知参数或额外位置参数（仅接受 --issue/--repo/--check/--config/--root-repo）\n" + usage,
    };
  }
  const issue = (values.issue ?? "").trim();
  const repo = (values.repo ?? "").trim();
  const check = (values.check ?? "").trim();
  if (!issue || !repo || !check) return { kind: "exit", code: 64, stderr: usage };
  if (!SAFE_SEGMENT_RE.test(issue) || !SAFE_SEGMENT_RE.test(repo)) {
    return { kind: "exit", code: 64, stderr: "--issue / --repo 只允许字母数字开头及 [A-Za-z0-9._-]\n" + usage };
  }
  if (!isValidationCheck(check)) {
    return { kind: "exit", code: 64, stderr: `--check 仅支持 lint|build|compile|test，实际: ${check}\n` + usage };
  }
  if (flags.has("config") || (values.config !== undefined && values.config.trim() === "")) {
    return { kind: "exit", code: 64, stderr: "--config 缺少路径值\n" + usage };
  }
  if (flags.has("root-repo") || (values["root-repo"] !== undefined && values["root-repo"].trim() === "")) {
    return { kind: "exit", code: 64, stderr: "--root-repo 缺少路径值\n" + usage };
  }
  return {
    kind: "ok",
    args: {
      issue,
      repo,
      check,
      ...(values.config !== undefined ? { configArg: values.config } : {}),
      ...(values["root-repo"] !== undefined ? { rootRepoArg: values["root-repo"] } : {}),
    },
  };
}

export interface ValidationCliFailure {
  result: "FAIL" | "UNKNOWN";
  exit_code: 2 | 3;
  code: string;
  reasons: string[];
  extra: Record<string, unknown>;
}

export interface ValidationBaseOk {
  ok: true;
  cfg: ValidationConfig;
  configPath: string;
  configSource: string;
  configFields: Record<string, unknown>;
  entry: RegistryRepoEntry;
}

/** 解析配置与 registry 仓库项（登记规则由 validation-config 唯一 Owner 解析）。 */
export function resolveValidationBase(
  args: ParsedValidationCli,
  startedAt: number,
): ValidationBaseOk | ({ ok: false } & ValidationCliFailure) {
  const resolved = resolveRepoRegistryConfig(args.configArg);
  if (!resolved.ok || !resolved.cfg || !resolved.configPath) {
    const extra: Record<string, unknown> = { config_source: resolved.source };
    if (resolved.configPath) extra.config_path = resolved.configPath;
    if (resolved.probes) extra.probes = resolved.probes.slice(0, 8);
    extra.duration_ms = Date.now() - startedAt;
    return {
      ok: false,
      result: "FAIL",
      exit_code: 2,
      code: resolved.code ?? "config_missing",
      reasons: [resolved.reason ?? "配置不可用"],
      extra,
    };
  }
  const cfg = resolved.cfg as ValidationConfig;
  const configPath = resolved.configPath as string;
  const configFields = { config_path: configPath, config_source: resolved.source };
  const entry = (cfg.registry ?? {})[args.repo];
  if (!entry) {
    return {
      ok: false,
      result: "FAIL",
      exit_code: 2,
      code: "repo_key_not_in_registry",
      reasons: [`--repo ${args.repo} 不在 ${configPath} 的 registry 中`],
      extra: configFields,
    };
  }
  return {
    ok: true,
    cfg,
    configPath,
    configSource: resolved.source as string,
    configFields: { config_path: configPath, config_source: resolved.source as string },
    entry,
  };
}

export interface ValidationCheckoutOk {
  ok: true;
  runtimeRootRepo: string;
  checkout: string;
  scope: ValidationScope;
  worktree: WorktreeIdentity;
}

/** 解析运行根仓、目标 checkout、Run/worktree scope；身份不一致/不可读按 FAIL/UNKNOWN 返回。 */
export async function resolveValidationCheckout(
  base: ValidationBaseOk,
  args: ParsedValidationCli,
  startedAt: number,
): Promise<ValidationCheckoutOk | ({ ok: false } & ValidationCliFailure)> {
  const configFields = base.configFields;
  const repoPath = typeof base.entry.repo_path === "string" ? base.entry.repo_path.trim() : "";
  if (!repoPath) {
    return {
      ok: false,
      result: "FAIL",
      exit_code: 2,
      code: "repo_path_missing",
      reasons: [`registry.${args.repo} 缺少 repo_path`],
      extra: configFields,
    };
  }

  let runtime;
  try {
    runtime = resolveRuntimePaths(base.cfg, {
      rootRepoArg: args.rootRepoArg ? absInputPath(args.rootRepoArg) : undefined,
      need: [],
    });
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    if (exc instanceof RootRepoError) {
      return {
        ok: false,
        result: "FAIL",
        exit_code: 2,
        code: exc.code,
        reasons: [message],
        extra: { ...configFields, ...rootRepoErrorFields(exc), duration_ms: Date.now() - startedAt },
      };
    }
    return {
      ok: false,
      result: "UNKNOWN",
      exit_code: 3,
      code: "runtime_paths_unresolved",
      reasons: [message],
      extra: { ...configFields, duration_ms: Date.now() - startedAt },
    };
  }
  const workdir = dirname(runtime.rootRepo);
  const checkout = join(workdir, repoPath);
  if (!existsSync(checkout)) {
    return {
      ok: false,
      result: "FAIL",
      exit_code: 2,
      code: "checkout_missing",
      reasons: [`目标业务仓 checkout 不存在: ${checkout}`],
      extra: { ...configFields, root_repo: runtime.rootRepo, checkout, duration_ms: Date.now() - startedAt },
    };
  }

  let scope: ValidationScope;
  try {
    scope = resolveValidationScope({
      runtimeSource: runtime.source,
      rootRepo: runtime.rootRepo,
      checkoutPath: checkout,
      checkoutExists: true,
    });
  } catch (exc) {
    const code = exc instanceof ValidationOpError ? exc.code : "scope_unconfirmed";
    const message = exc instanceof Error ? exc.message : String(exc);
    if (code === "checkout_missing") {
      return {
        ok: false,
        result: "FAIL",
        exit_code: 2,
        code,
        reasons: [message],
        extra: { ...configFields, root_repo: runtime.rootRepo, checkout },
      };
    }
    return {
      ok: false,
      result: "UNKNOWN",
      exit_code: 3,
      code,
      reasons: [message],
      extra: { ...configFields, root_repo: runtime.rootRepo, checkout, duration_ms: Date.now() - startedAt },
    };
  }

  let worktree: WorktreeIdentity;
  try {
    worktree = await verifyWorktreeIdentity(checkout);
  } catch (exc) {
    const code = exc instanceof ValidationOpError ? exc.code : "worktree_unconfirmed";
    return {
      ok: false,
      result: "UNKNOWN",
      exit_code: 3,
      code,
      reasons: [exc instanceof Error ? exc.message : String(exc)],
      extra: { ...configFields, root_repo: runtime.rootRepo, checkout, duration_ms: Date.now() - startedAt },
    };
  }
  return { ok: true, runtimeRootRepo: runtime.rootRepo, checkout, scope, worktree };
}
