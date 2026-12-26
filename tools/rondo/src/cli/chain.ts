/**
 * cli/chain.ts — 复合命令的叶子编排层（D21–D24）。
 *
 * 设计取舍（轮次优化重构方案 §6）：复合命令不重写各叶子判定逻辑，而是以子进程方式
 * 编排既有叶子命令，捕获其 stdout JSON 与退出码后聚合。理由：
 *   - 语义逐字节等价（同一参数解析、同一守卫、同一退出码）；
 *   - 叶子命令的进程内 main 以 process.exit / stdout 为契约，不适合直接函数调用；
 *   - 单步开销 ~50–100ms，相对平台轮次可忽略。
 *
 * 退出码聚合（与方案 §5.2 一致）：任一 FAIL → 2；无 FAIL 但任一 UNKNOWN → 3；否则 0。
 * 用法错误（本命令参数）由各复合命令自身返回 64，不进入本层。
 *
 * 递归防护：子进程环境注入 RONDO_CHAIN_DEPTH，深度超限直接 UNKNOWN（防误把复合命令
 * 自身当作叶子编排）。
 */

import { realpathSync } from "node:fs";
import { execaSync } from "execa";
import { isSea } from "node:sea";
import { UnknownError } from "./errors.js";
import { countTransientRetries } from "../clients/spawn.js";

export type StepStatus = "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED";

export interface LeafResult {
  args: string[];
  exit: number;
  status: StepStatus;
  /** 解析后的 stdout JSON；空/非法时为 undefined。 */
  data?: unknown;
  stdout: string;
  stderr: string;
  detail?: string;
  /** 叶子执行耗时（毫秒，BE-3 可观测性）。 */
  duration_ms: number;
  /** 叶子 stderr 中瞬态重试日志条数（BE-3 可观测性）。 */
  retries: number;
}

export interface StepResult {
  status: StepStatus;
  exit?: number;
  detail?: string;
  /** 步骤耗时（毫秒，BE-3 可观测性）。 */
  duration_ms?: number;
  /** 瞬态重试次数（从叶子 stderr 重试日志统计，BE-3 可观测性）。 */
  retries?: number;
  /** 非 verbose 输出也投影的数值字段（如 created/updated/released）。 */
  counts?: Record<string, number>;
  /** 仅 --verbose 或 FAIL/UNKNOWN 时附带原始叶子 JSON。 */
  data?: unknown;
}

export interface ChainStep {
  name: string;
  args: string[];
  /** 依赖的步骤名：依赖为 FAIL/UNKNOWN 时本步 SKIPPED（依赖 SKIPPED 不阻断）。 */
  dependsOn?: string[];
  /** dry-run 下不执行（写操作）；read-only 步骤照常执行。 */
  write?: boolean;
  /** dry-run 下追加的预览参数（如 --dry-run）。 */
  dryRunArgs?: string[];
  /** 投影进 counts 的数值字段名。 */
  counts?: string[];
  /** 非 verbose 也在 FAIL/UNKNOWN 时附带 data（如 Gate checks 明细）。 */
  exposeDataOnFail?: boolean;
  /** 非 verbose 也在 PASS 时附带 data（如 finalize complete 的 steps 残留汇总）。 */
  exposeDataOnPass?: boolean;
  /** 预先决定的跳过原因（如「该叶子不支持 dry-run，零写入跳过」）。 */
  skipReason?: string;
  timeoutMs?: number;
}

export interface ChainOptions {
  dryRun?: boolean;
  verbose?: boolean;
  /** 单步默认超时（毫秒）；默认 15 分钟，可用 RONDO_CHAIN_TIMEOUT_MS 覆盖。 */
  timeoutMs?: number;
}

export interface ChainOutcome {
  result: "PASS" | "FAIL" | "UNKNOWN";
  changed: boolean;
  steps: Record<string, StepResult>;
  failed: string[];
  unknown: string[];
  /** 复合命令总耗时（毫秒，BE-3 可观测性）。 */
  duration_ms?: number;
}

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_DEPTH = 4;

/** 当前可执行入口：SEA 形态用 process.execPath，npm 形态用 node + 真实入口文件。 */
export function cliInvocation(): string[] {
  try {
    if (isSea()) return [process.execPath];
  } catch {
    /* 非 SEA 运行 */
  }
  const rawEntry = process.argv[1];
  if (rawEntry) {
    let entry = rawEntry;
    try {
      // npm 全局安装的 bin 可能是不带 .js 后缀的软链接（如 /usr/local/bin/rondo），
      // 复合命令需跟随软链接定位真实入口，否则无法识别并派生子命令。
      entry = realpathSync(rawEntry);
    } catch {
      /* 保留原路径，按扩展名判定 */
    }
    if (/\.(?:js|cjs|mjs)$/i.test(entry)) return [process.execPath, entry];
  }
  throw new UnknownError("无法定位 rondo 入口（复合命令需以 dist/index.js 或 SEA 形态运行）");
}

function chainDepth(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.RONDO_CHAIN_DEPTH ?? "0");
  return Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function statusOf(exit: number): StepStatus {
  if (exit === 0) return "PASS";
  if (exit === 2) return "FAIL";
  return "UNKNOWN";
}

function timeoutOf(opts?: ChainOptions, step?: ChainStep): number {
  const env = Number(process.env.RONDO_CHAIN_TIMEOUT_MS ?? "");
  if (Number.isFinite(env) && env > 0) return env;
  return step?.timeoutMs ?? opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
}

/**
 * 执行一个叶子命令并解析其 JSON 输出。
 * 进程无法启动 → UNKNOWN；exit 0 但 stdout 为空/非法 JSON → UNKNOWN（传输层不确定）。
 */
export function runLeaf(args: string[], opts: ChainOptions = {}): LeafResult {
  const startedAt = Date.now();
  if (chainDepth() >= MAX_DEPTH) {
    return {
      args,
      exit: -1,
      status: "UNKNOWN",
      stdout: "",
      stderr: "",
      detail: `复合命令嵌套深度超过 ${MAX_DEPTH}，疑似递归调用`,
      duration_ms: 0,
      retries: 0,
    };
  }
  const cmd = [...cliInvocation(), ...args];
  let r;
  try {
    r = execaSync(cmd[0], cmd.slice(1), {
      reject: false,
      timeout: timeoutOf(opts),
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, RONDO_CHAIN_DEPTH: String(chainDepth() + 1) },
    });
  } catch (exc) {
    return {
      args,
      exit: -1,
      status: "UNKNOWN",
      stdout: "",
      stderr: "",
      detail: `子命令无法执行: ${(exc as Error).message}`,
      duration_ms: Date.now() - startedAt,
      retries: 0,
    };
  }
  const exit = r.exitCode ?? -1;
  const stdout = r.stdout ?? "";
  const stderr = r.stderr ?? "";
  const duration_ms = Date.now() - startedAt;
  const retries = countTransientRetries(stderr);
  if (exit < 0) {
    return { args, exit, status: "UNKNOWN", stdout, stderr, detail: r.message || "子命令异常终止", duration_ms, retries };
  }
  let data: unknown;
  let detail: string | undefined;
  try {
    data = stdout.trim() === "" ? undefined : JSON.parse(stdout);
  } catch {
    detail = `stdout 不是合法 JSON（rc=${exit}, bytes=${Buffer.byteLength(stdout, "utf8")}）`;
  }
  let status = statusOf(exit);
  if (exit === 64) {
    status = "FAIL";
    detail = detail ?? "子命令用法错误（复合命令参数映射有误）";
  }
  if (status === "PASS" && data === undefined) {
    status = "UNKNOWN";
    detail = detail ?? "子命令 rc=0 但 stdout 为空，结果不可确认";
  }
  if (status !== "PASS" && detail === undefined) {
    const reason = (data as Record<string, unknown> | undefined)?.reason ?? (data as Record<string, unknown> | undefined)?.detail;
    detail = typeof reason === "string" && reason.trim() ? reason : (stderr.trim() || undefined);
  }
  return { args, exit, status, data, stdout, stderr, detail, duration_ms, retries };
}

/** 汇总数值投影：数组字段按长度计，数值字段按值计。 */
export function projectCounts(data: unknown, keys: readonly string[]): Record<string, number> | undefined {
  if (!data || typeof data !== "object") return undefined;
  const out: Record<string, number> = {};
  for (const key of keys) {
    const record = data as Record<string, unknown>;
    const value = record[key];
    if (Array.isArray(value)) out[key] = value.length;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function stepChanged(data: unknown, counts?: Record<string, number>): boolean {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const changed = (data as Record<string, unknown>).changed;
    if (typeof changed === "boolean") return changed;
  }
  return counts !== undefined && Object.values(counts).some((n) => n > 0);
}

function leafToStep(name: string, leaf: LeafResult, step: ChainStep, verbose: boolean): StepResult {
  const counts = projectCounts(leaf.data, step.counts ?? []);
  const result: StepResult = {
    status: leaf.status,
    exit: leaf.exit,
    duration_ms: leaf.duration_ms,
    retries: leaf.retries,
  };
  if (counts) result.counts = counts;
  if (leaf.detail) result.detail = leaf.detail;
  if (verbose || (step.exposeDataOnFail && leaf.status !== "PASS") || (step.exposeDataOnPass && leaf.status === "PASS")) {
    if (leaf.data !== undefined) result.data = leaf.data;
  }
  return result;
}

/**
 * 顺序执行一组步骤，失败隔离：单步异常/失败不阻断后续（除依赖步骤外）。
 * 依赖为 FAIL/UNKNOWN → 下游 SKIPPED（不伪装成 FAIL）。
 */
export function runChain(steps: readonly ChainStep[], opts: ChainOptions = {}): ChainOutcome {
  const startedAt = Date.now();
  const results: Record<string, StepResult> = {};
  const failed: string[] = [];
  const unknown: string[] = [];
  let changed = false;

  for (const step of steps) {
    if (step.skipReason) {
      results[step.name] = { status: "SKIPPED", detail: step.skipReason, duration_ms: 0, retries: 0 };
      continue;
    }
    const blocked = (step.dependsOn ?? []).filter((dep) => {
      const depStatus = results[dep]?.status;
      return depStatus === "FAIL" || depStatus === "UNKNOWN" || depStatus === undefined;
    });
    if (blocked.length > 0) {
      results[step.name] = {
        status: "SKIPPED",
        detail: `依赖未 PASS: ${blocked.join(", ")}`,
        duration_ms: 0,
        retries: 0,
      };
      continue;
    }
    if (opts.dryRun && step.write) {
      results[step.name] = { status: "SKIPPED", detail: "dry-run：写操作跳过（零写入）", duration_ms: 0, retries: 0 };
      continue;
    }
    const args = opts.dryRun && step.dryRunArgs ? [...step.args, ...step.dryRunArgs] : step.args;
    let leaf: LeafResult;
    try {
      leaf = runLeaf(args, opts);
    } catch (exc) {
      const detail = exc instanceof Error ? exc.message : String(exc);
      results[step.name] = { status: "UNKNOWN", detail, duration_ms: 0, retries: 0 };
      unknown.push(step.name);
      continue;
    }
    const projected = leafToStep(step.name, leaf, step, opts.verbose === true);
    results[step.name] = projected;
    if (leaf.status === "FAIL") failed.push(step.name);
    else if (leaf.status === "UNKNOWN") unknown.push(step.name);
    if (!changed && stepChanged(leaf.data, projected.counts)) changed = true;
  }

  const result: ChainOutcome["result"] = failed.length > 0 ? "FAIL" : unknown.length > 0 ? "UNKNOWN" : "PASS";
  return { result, changed, steps: results, failed, unknown, duration_ms: Date.now() - startedAt };
}

export function exitOf(outcome: ChainOutcome): 0 | 2 | 3 {
  if (outcome.result === "FAIL") return 2;
  if (outcome.result === "UNKNOWN") return 3;
  return 0;
}

/** 手写 flag 解析（与既有叶子命令同款：--flag value / 布尔开关）。 */
export function parseFlags(argv: readonly string[]): { values: Record<string, string>; flags: Set<string> } {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values[key] = next;
      i++;
    } else {
      flags.add(key);
    }
  }
  return { values, flags };
}
