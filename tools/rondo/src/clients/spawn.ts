/**
 * clients/spawn.ts — 外部进程统一执行层（multica / tfs-cli / git 等的唯一消费点）。
 *
 * execa 承担原各脚本自维护的 Windows 命令解析（where.exe）与 CRT 引号处理
 * （plan §4.2）；超时 300s、maxBuffer 64MB 与原 runCommand 对齐。
 *
 * argv 留痕（plan §8.3 等价性验证）：环境变量 SKILL_FLOW_TRACE=1 时 stderr 输出完整 argv。
 */

import { execaSync } from "execa";
import { UnknownError } from "../cli/errors.js";
import { logLine } from "../cli/output.js";
import { withGitIdentityEnv } from "./git-identity.js";

export interface CmdResult {
  status: number;
  stdout: string;
  stderr: string;
  /** 是否因超时终止（execa timedOut）；非超时为 undefined。 */
  timedOut?: boolean;
}

export interface RunCommandOptions {
  /** 单次进程超时毫秒；缺省 300_000（保持既有行为）。 */
  timeoutMs?: number;
  /** 在继承当前进程环境（含 Git 身份注入）后覆盖的变量；缺省不改变既有环境。 */
  envOverrides?: Readonly<Record<string, string>>;
}

/** 统计叶子 stderr 中瞬态重试日志条数（供复合命令输出 retries 观测字段，不改语义）。 */
export function countTransientRetries(stderr: string): number {
  if (!stderr) return 0;
  return (stderr.match(/\[rondo\] transient retry:/g) ?? []).length;
}

function trace(cmd: string[]): void {
  if (!process.env.SKILL_FLOW_TRACE) return;
  logLine(`[rondo:trace] argv: ${cmd.map((a) => JSON.stringify(a)).join(" ")}`);
}

/**
 * TLS ML-KEM 绕行兜底：某些网络路径上的中间设备丢弃分片的 ClientHello，
 * Go 1.24+ 默认启用的 ML-KEM 混合密钥交换恰好把 ClientHello 顶过单包大小，
 * 表现为 multica CLI 间歇性握手超时/空 stdout。
 * 这里给所有 spawn 出的子进程（multica CLI 即 Go 程序）补 GODEBUG=tlsmlkem=0，
 * 仅当外部未显式设置时注入——用户已有值（含其他 GODEBUG 调试项）不被覆盖。
 *
 * 另经 withGitIdentityEnv 做 git 推送身份注入（docs/plans/git推送身份注入方案.md）：
 * 进程 env 有 TFS_PAT 时追加按 TFS host 限定的 GIT_CONFIG_*（清凭据 helper +
 * Authorization 头），让 git 子进程以 TFS_PAT 属主身份认证而非机器凭据；
 * 对非 git 子进程为惰性环境变量，无 TFS_PAT 时逐字节零变化。
 */
function childEnv(envOverrides: Readonly<Record<string, string>> = {}): Record<string, string | undefined> {
  const env = { ...process.env };
  const cur = env.GODEBUG ?? "";
  if (!/(^|,)tlsmlkem=/.test(cur)) env.GODEBUG = cur ? `${cur.trimEnd().replace(/,$/, "")},tlsmlkem=0` : "tlsmlkem=0";
  return { ...withGitIdentityEnv(env), ...envOverrides };
}

/**
 * 同步执行外部命令，非零退出不抛异常（退出码是业务事实，由调用方判定）；
 * 仅当进程根本无法启动时抛 UnknownError（对齐原 runCommand 的 `命令无法执行`）。
 */
export function runCommand(cmd: string[], cwd?: string, opts?: RunCommandOptions): CmdResult {
  logLine(`$ ${cmd.join(" ")}`);
  trace(cmd);
  let r;
  try {
    r = execaSync(cmd[0], cmd.slice(1), {
      reject: false,
      timeout: opts?.timeoutMs ?? 300_000,
      maxBuffer: 64 * 1024 * 1024,
      cwd,
      env: childEnv(opts?.envOverrides),
    });
  } catch (e) {
    throw new UnknownError(`命令无法执行: ${cmd[0]}: ${(e as Error).message}`);
  }
  if (r.failed && r.exitCode === undefined) {
    if (r.timedOut) {
      throw new UnknownError(`命令超时（${opts?.timeoutMs ?? 300_000}ms）: ${cmd[0]}${r.stderr ? `: ${r.stderr.trim()}` : ""}`);
    }
    throw new UnknownError(`命令无法执行: ${cmd[0]}: ${r.message}`);
  }
  return { status: r.exitCode ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.timedOut ? { timedOut: true } : {}) };
}

/**
 * stdin 变体（M3.2 上提共享）：route-decision 的 issue comment add --content-stdin
 * 与 materialize 的 issue create --description-stdin 两处重复实现收敛于此（行为不变的去重）。
 * 语义对齐 runJson：非 0 即失败；JSON 解析失败抛 UnknownError。
 */
export function runJsonStdin(cmd: string[], what: string, stdin: string): unknown {
  logLine(`$ ${cmd.join(" ")}`);
  trace(cmd);
  let r;
  try {
    r = execaSync(cmd[0], cmd.slice(1), {
      reject: false,
      timeout: 300_000,
      maxBuffer: 64 * 1024 * 1024,
      input: stdin,
      env: childEnv(),
    });
  } catch (e) {
    throw new UnknownError(`命令无法执行: ${cmd[0]}: ${(e as Error).message}`);
  }
  if (r.failed && r.exitCode === undefined) {
    throw new UnknownError(`命令无法执行: ${cmd[0]}: ${r.message}`);
  }
  const status = r.exitCode ?? 1;
  const stdout = r.stdout ?? "";
  const stderr = r.stderr ?? "";
  if (status !== 0) throw new UnknownError(`${what} 命令失败 rc=${status}: ${stderr.trim() || stdout.trim()}`);
  try { return JSON.parse(stdout); }
  catch (exc) { throw new UnknownError(`${what} 输出不是合法 JSON: ${exc}`); }
}

/** 允许 exit 2（单项失败契约，stdout 仍有 JSON）；exit 3 → UNKNOWN 上抛 */
export interface RunJsonOptions {
  /**
   * 读类命令瞬态标记（analyst-run-efficiency-optimization-plan P0）：
   * exit 0/2 但 stdout 完全为空/全空白时，判定为传输层瞬态故障（如 multica CLI
   * 超时后以空 stdout 混出），重试 retries 次后再走 UNKNOWN。
   * 仅限幂等读命令使用；合法空 JSON（`[]`/`{}`）非空白，不会触发重试。
   *
   * M3.1（rll5-replay-remediation-plan）扩展：rc=3 或 rc≠0/2/3 且输出命中
   * TRANSIENT_NETWORK_PATTERNS 签名时同样重试；JSON 截断（"Unexpected end of
   * JSON input"）也按签名重试。重试耗尽/最终失败的消息尾加 ` [network]` 分类标记。
   */
  transient?: boolean;
  /** 瞬态重试次数，默认 3（M3.1 起；旧默认 1 仅存在于无签名时代）。 */
  retries?: number;
  /** 退避基数毫秒数，默认 3000；实际等待 = base*3^attempt + 0–20% jitter。 */
  retryDelayMs?: number;
  /** 单次子进程超时毫秒数；缺省 300_000（读命令可设更短上限）。 */
  timeoutMs?: number;
}

/** 传输层瞬态故障签名（大小写不敏感子串；均为传输层专有短语，业务 UNKNOWN 文案不会命中）。 */
export const TRANSIENT_NETWORK_PATTERNS = [
  "TLS handshake",
  "Could not reach",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPROTO",
  "socket hang up",
  "Unexpected end of JSON input",
] as const;

export function isTransientNetworkText(text: string): boolean {
  const lower = text.toLowerCase();
  return TRANSIENT_NETWORK_PATTERNS.some((p) => lower.includes(p.toLowerCase()));
}

/** 指数退避：base*3^attempt + 0–20% jitter（rand 可注入以便测试，默认 Math.random）。 */
export function transientBackoffMs(baseMs: number, attempt: number, rand: () => number = Math.random): number {
  return Math.round(baseMs * Math.pow(3, attempt) * (1 + rand() * 0.2));
}

/** 同步等待（runJson 为同步契约，无法用 setTimeout；Atomics.wait 阻塞当前线程即可）。
 * 导出供 dispatch-facts 的 CmdResult 形瞬态包装复用同一等待实现。 */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function runJson(cmd: string[], what: string, cwd?: string, opts?: RunJsonOptions): unknown {
  const transient = opts?.transient === true;
  const retries = transient ? (opts?.retries ?? 3) : 0;
  const baseMs = opts?.retryDelayMs ?? 3000;
  const retry = (attempt: number, reason: string): boolean => {
    if (!transient || attempt >= retries) return false;
    const delay = transientBackoffMs(baseMs, attempt);
    logLine(`[rondo] transient retry: ${what}（第 ${attempt + 1} 次尝试${reason}，${delay}ms 后重试）`);
    sleepSync(delay);
    return true;
  };
  for (let attempt = 0; ; attempt++) {
    const cp = runCommand(cmd, cwd, opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined);
    // 按本次响应判定；网络恢复后的业务失败不可沿用前一次分类继续重试。
    let sawNetwork = transient && isTransientNetworkText(`${cp.stdout}\n${cp.stderr}`);

    if (cp.status === 3) {
      if (sawNetwork && retry(attempt, ` rc=3 命中网络签名`)) continue;
      throw new UnknownError(`${what} UNKNOWN: ${cp.stdout.trim() || cp.stderr.trim()}${sawNetwork ? " [network]" : ""}`);
    }
    if (cp.status !== 0 && cp.status !== 2) {
      if (sawNetwork && retry(attempt, ` rc=${cp.status} 命中网络签名`)) continue;
      throw new UnknownError(`${what} 命令失败 rc=${cp.status}: ${cp.stderr.trim()}${sawNetwork ? " [network]" : ""}`);
    }
    if (cp.stdout.trim() === "" && transient && attempt < retries) {
      // 空 stdout 本身就是传输层故障形态（无签名可命中），直接计入分类
      sawNetwork = true;
      retry(attempt, " stdout 为空");
      continue;
    }
    try {
      return JSON.parse(cp.stdout);
    } catch (exc) {
      // 截断 JSON（"Unexpected end of JSON input"）同属传输层签名
      sawNetwork = sawNetwork || (transient && isTransientNetworkText(String(exc)));
      if (sawNetwork && retry(attempt, " JSON 截断")) continue;
      const retried = transient && retries > 0 && cp.stdout.trim() === "";
      throw new UnknownError(
        `${what} 输出不是合法 JSON（rc=${cp.status}, stdout_bytes=${Buffer.byteLength(cp.stdout, "utf8")}）: ${exc}` +
        `${cp.stderr.trim() ? `；stderr: ${cp.stderr.trim()}` : ""}` +
        `${retried ? `（已重试 ${retries} 次，stdout 仍为空，疑似传输层故障）` : ""}${sawNetwork ? " [network]" : ""}`,
      );
    }
  }
}
