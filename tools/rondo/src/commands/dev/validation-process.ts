/**
 * commands/dev/validation-process.ts — 验证专用单次进程执行 + 进程树清理（M4）。
 *
 * 与 clients/spawn.ts 隔离（不改 Multica/TFS/Git 既有语义）：异步 execa、shell:false、
 * 输出按流回调给上层做脱敏/有界日志；超时先温和终止再强杀，并确认进程树消失。
 * POSIX 用独立进程组；Windows 用固定只读 CIM 快照（PID/ParentPID/CreationDate）+
 * taskkill /PID <pid> /T /F，按 PID+CreationDate 核对消失。普通退出后遗留后代同样清理并上报。
 */

import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { execa } from "execa";

export type CleanupStatus = "not_needed" | "confirmed" | "unconfirmed";

export interface CleanupResult {
  status: CleanupStatus;
  method: string;
  killed_pids: number[];
  detail?: string;
}

export interface ProcessRunResult {
  pid: number | null;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  spawn_failed: boolean;
  orphan_descendants: boolean;
  cleanup: CleanupResult;
  duration_ms: number;
  stdout_bytes: number;
  stderr_bytes: number;
  error?: string;
}

interface WindowsRow {
  pid: number;
  ppid: number;
  creation: string;
}

const WINDOWS_SNAPSHOT_SCRIPT =
  "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress";
const SNAPSHOT_TIMEOUT_MS = 15_000;
// 正常退出后的快照在构建/测试高负载下可能明显变慢；放宽但仍保持有界，避免把可确认清理误报 UNKNOWN。
const POST_EXIT_SNAPSHOT_TIMEOUT_MS = 45_000;

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function windowsExtensions(): string[] {
  const raw = Object.entries(process.env).find(([k]) => k.toUpperCase() === "PATHEXT")?.[1] ?? ".COM;.EXE;.BAT;.CMD";
  return raw.split(";").filter(Boolean).map((s) => s.toLowerCase());
}

function pathEnvValue(env: NodeJS.ProcessEnv): string {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === "PATH" && typeof value === "string") return value;
  }
  return "";
}

/**
 * 在 spawn 前确认 argv[0] 可解析为可执行文件。
 * 必要原因：execa 在 Windows 会把非 .exe 命令交给 cross-spawn/cmd 解析，缺失命令会得到 exit 1
 * 而不是 spawn ENOENT；没有这道检查会误判为普通 FAIL 而不是 UNKNOWN spawn_failed。
 */
function executableExists(command: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  const candidates: string[] = [];
  const addCandidate = (base: string): void => {
    candidates.push(base);
    if (process.platform === "win32" && !extname(base)) {
      for (const ext of windowsExtensions()) candidates.push(base + ext);
    }
  };
  if (isAbsolute(command) || /[\\/]/.test(command)) {
    addCandidate(resolve(cwd, command));
  } else {
    for (const rawDir of pathEnvValue(env).split(delimiter)) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
      if (dir) addCandidate(join(dir, command));
    }
  }
  for (const candidate of candidates) {
    if (!isFile(candidate)) continue;
    if (process.platform !== "win32") {
      try {
        accessSync(candidate, fsConstants.X_OK);
      } catch {
        continue;
      }
    }
    return true;
  }
  return false;
}

/** 解析 PowerShell CIM 快照（导出供单测；固定脚本输出，不接受外部输入）。 */
export function parseWindowsProcessSnapshot(raw: string): WindowsRow[] {
  const text = raw.trim();
  if (!text) return [];
  const parsed = JSON.parse(text) as unknown;
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const rows: WindowsRow[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const pid = Number(rec.ProcessId);
    const ppid = Number(rec.ParentProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({
      pid,
      ppid: Number.isInteger(ppid) && ppid > 0 ? ppid : 0,
      creation: String(rec.CreationDate ?? ""),
    });
  }
  return rows;
}

function descendantRows(rows: WindowsRow[], rootPid: number): WindowsRow[] {
  const byParent = new Map<number, WindowsRow[]>();
  for (const row of rows) {
    const list = byParent.get(row.ppid) ?? [];
    list.push(row);
    byParent.set(row.ppid, list);
  }
  const out: WindowsRow[] = [];
  const seen = new Set<number>([rootPid]);
  const stack = [rootPid];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const child of byParent.get(current) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      stack.push(child.pid);
    }
  }
  return out;
}

async function windowsSnapshot(timeoutMs: number = SNAPSHOT_TIMEOUT_MS): Promise<WindowsRow[]> {
  const res = await execa("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SNAPSHOT_SCRIPT], {
    reject: false,
    timeout: timeoutMs,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.failed || res.exitCode !== 0) {
    throw new Error(`CIM 进程快照失败 rc=${res.exitCode ?? "?"}: ${String(res.stderr ?? "").trim().slice(0, 200)}`);
  }
  return parseWindowsProcessSnapshot(String(res.stdout ?? ""));
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs: number, intervalMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await predicate()) return true;
    } catch {
      // 轮询期间的瞬时错误（如快照失败）按未确认继续等待，最终超时返回 false
    }
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

function posixGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (exc) {
    const code = (exc as { code?: string }).code;
    return code !== "ESRCH";
  }
}

async function terminatePosixGroup(pgid: number): Promise<CleanupResult> {
  if (!posixGroupAlive(pgid)) return { status: "not_needed", method: "posix_process_group", killed_pids: [] };
  try {
    process.kill(-pgid, "SIGTERM");
  } catch (exc) {
    if ((exc as { code?: string }).code === "ESRCH") {
      return { status: "not_needed", method: "posix_process_group", killed_pids: [] };
    }
    return { status: "unconfirmed", method: "posix_process_group", killed_pids: [pgid], detail: String(exc) };
  }
  if (await waitFor(() => !posixGroupAlive(pgid), 1_500)) {
    return { status: "confirmed", method: "posix_process_group_sigterm", killed_pids: [pgid] };
  }
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (exc) {
    if ((exc as { code?: string }).code !== "ESRCH") {
      return { status: "unconfirmed", method: "posix_process_group", killed_pids: [pgid], detail: String(exc) };
    }
  }
  if (await waitFor(() => !posixGroupAlive(pgid), 3_000)) {
    return { status: "confirmed", method: "posix_process_group_sigkill", killed_pids: [pgid] };
  }
  return { status: "unconfirmed", method: "posix_process_group", killed_pids: [pgid], detail: "SIGKILL 后进程组仍存活" };
}

async function taskkill(pid: number): Promise<void> {
  await execa("taskkill", ["/PID", String(pid), "/T", "/F"], { reject: false, timeout: 15_000, windowsHide: true }).catch(() => undefined);
}

async function terminateWindowsTree(rootPid: number, includeRoot: boolean): Promise<CleanupResult> {
  let before: WindowsRow[];
  try {
    before = await windowsSnapshot();
  } catch (exc) {
    return { status: "unconfirmed", method: "windows_cim_taskkill", killed_pids: [], detail: exc instanceof Error ? exc.message : String(exc) };
  }
  const root = before.find((r) => r.pid === rootPid);
  const descendants = descendantRows(before, rootPid);
  const targets: WindowsRow[] = [...(includeRoot && root ? [root] : []), ...descendants];
  if (targets.length === 0) return { status: "not_needed", method: "windows_cim_taskkill", killed_pids: [] };
  const pairs = targets.map((t) => ({ pid: t.pid, creation: t.creation }));
  for (const t of targets) await taskkill(t.pid);
  const gone = await waitFor(async () => {
    const now = await windowsSnapshot();
    return !pairs.some((p) => now.some((r) => r.pid === p.pid && r.creation === p.creation));
  }, 4_000, 150);
  return gone
    ? { status: "confirmed", method: "windows_cim_taskkill", killed_pids: pairs.map((p) => p.pid) }
    : { status: "unconfirmed", method: "windows_cim_taskkill", killed_pids: pairs.map((p) => p.pid), detail: "taskkill 后目标进程仍在" };
}

async function afterExitCleanup(rootPid: number | null): Promise<{ cleanup: CleanupResult; orphan: boolean }> {
  if (rootPid === null) return { cleanup: { status: "not_needed", method: "none", killed_pids: [] }, orphan: false };
  try {
    if (process.platform === "win32") {
      const rows = await windowsSnapshot(POST_EXIT_SNAPSHOT_TIMEOUT_MS);
      const descendants = descendantRows(rows, rootPid);
      if (descendants.length === 0) {
        return { cleanup: { status: "not_needed", method: "windows_cim_taskkill", killed_pids: [] }, orphan: false };
      }
      const cleanup = await terminateWindowsTree(rootPid, false);
      return { cleanup, orphan: true };
    }
    if (!posixGroupAlive(rootPid)) {
      return { cleanup: { status: "not_needed", method: "posix_process_group", killed_pids: [] }, orphan: false };
    }
    const cleanup = await terminatePosixGroup(rootPid);
    return { cleanup, orphan: true };
  } catch (exc) {
    return {
      cleanup: { status: "unconfirmed", method: process.platform === "win32" ? "windows_cim_taskkill" : "posix_process_group", killed_pids: [], detail: exc instanceof Error ? exc.message : String(exc) },
      orphan: true,
    };
  }
}

/**
 * 单次执行 argv（无重试）。流回调收到原始字节；pid 非空后由本模块负责超时/孤儿清理确认。
 */
export async function runValidationProcess(input: {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  onStdout: (chunk: Buffer) => void;
  onStderr: (chunk: Buffer) => void;
}): Promise<ProcessRunResult> {
  const startedAt = Date.now();
  if (!executableExists(input.argv[0], input.cwd, input.env)) {
    return {
      pid: null,
      exit_code: null,
      signal: null,
      timed_out: false,
      spawn_failed: true,
      orphan_descendants: false,
      cleanup: { status: "not_needed", method: "none", killed_pids: [] },
      duration_ms: Date.now() - startedAt,
      stdout_bytes: 0,
      stderr_bytes: 0,
      error: `验证命令不存在或不可执行: ${input.argv[0]}`,
    };
  }
  let child;
  try {
    child = execa(input.argv[0], input.argv.slice(1), {
      cwd: input.cwd,
      env: input.env,
      extendEnv: true,
      shell: false,
      reject: false,
      buffer: false,
      stdin: "ignore",
      detached: process.platform !== "win32",
      windowsHide: true,
    });
  } catch (exc) {
    return {
      pid: null,
      exit_code: null,
      signal: null,
      timed_out: false,
      spawn_failed: true,
      orphan_descendants: false,
      cleanup: { status: "not_needed", method: "none", killed_pids: [] },
      duration_ms: Date.now() - startedAt,
      stdout_bytes: 0,
      stderr_bytes: 0,
      error: exc instanceof Error ? exc.message : String(exc),
    };
  }
  const pid = typeof child.pid === "number" ? child.pid : null;
  let stdoutBytes = 0;
  let stderrBytes = 0;

  const waitExit = new Promise<{ exitCode: number | null; signal: string | null; error?: string }>((resolve) => {
    let settled = false;
    const done = (info: { exitCode: number | null; signal: string | null; error?: string }): void => {
      if (settled) return;
      settled = true;
      resolve(info);
    };
    child.on("error", (err: unknown) => done({ exitCode: null, signal: null, error: err instanceof Error ? err.message : String(err) }));
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => done({ exitCode: code ?? null, signal: signal ?? null }));
  });
  // execa promise 在 buffer:false 下可能等待管道关闭；用事件结果为准，防止悬挂/未处理拒绝
  Promise.resolve(child).catch(() => undefined);

  const out = child.stdout as NodeJS.ReadableStream | null | undefined;
  const errStream = child.stderr as NodeJS.ReadableStream | null | undefined;
  out?.on("data", (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stdoutBytes += buf.length;
    input.onStdout(buf);
  });
  errStream?.on("data", (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderrBytes += buf.length;
    input.onStderr(buf);
  });
  out?.on("error", () => undefined);
  errStream?.on("error", () => undefined);

  let timeoutResolve!: () => void;
  const timeoutPromise = new Promise<{ kind: "timeout" }>((resolve) => {
    timeoutResolve = () => resolve({ kind: "timeout" });
  });
  const timer = setTimeout(timeoutResolve, input.timeoutMs);
  const winner = await Promise.race([
    waitExit.then((info) => ({ kind: "exit" as const, info })),
    timeoutPromise,
  ]);
  clearTimeout(timer);

  let exitInfo: { exitCode: number | null; signal: string | null; error?: string };
  let timedOut = false;
  let cleanup: CleanupResult;
  let orphan = false;
  let spawnFailed = false;

  if (winner.kind === "timeout") {
    timedOut = true;
    if (process.platform === "win32") {
      cleanup = await terminateWindowsTree(pid ?? -1, true);
    } else if (pid !== null) {
      cleanup = await terminatePosixGroup(pid);
    } else {
      cleanup = { status: "unconfirmed", method: "posix_process_group", killed_pids: [], detail: "超时时未取得 pid" };
    }
    const after = await Promise.race([
      waitExit,
      sleep(5_000).then(() => ({ exitCode: null, signal: "SIGKILL", error: "timeout 清理后进程仍未退出" })),
    ]);
    exitInfo = after;
  } else {
    exitInfo = winner.info;
    if (exitInfo.error && pid === null) {
      spawnFailed = true;
      cleanup = { status: "not_needed", method: "none", killed_pids: [] };
    } else {
      const after = await afterExitCleanup(pid);
      cleanup = after.cleanup;
      orphan = after.orphan;
    }
  }

  // 给管道一个短暂排空窗口后强制关闭，避免后代持管导致悬挂
  await sleep(30);
  try {
    (out as { destroy?: () => void } | null | undefined)?.destroy?.();
    (errStream as { destroy?: () => void } | null | undefined)?.destroy?.();
  } catch {
    /* ignore */
  }

  if (winner.kind === "exit" && pid === null && exitInfo.exitCode === null && exitInfo.signal === null) {
    spawnFailed = true;
  }
  return {
    pid,
    exit_code: exitInfo.exitCode,
    signal: exitInfo.signal,
    timed_out: timedOut,
    spawn_failed: spawnFailed,
    orphan_descendants: orphan,
    cleanup,
    duration_ms: Date.now() - startedAt,
    stdout_bytes: stdoutBytes,
    stderr_bytes: stderrBytes,
    ...(exitInfo.error ? { error: exitInfo.error } : {}),
  };
}
