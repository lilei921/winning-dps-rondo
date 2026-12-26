/**
 * init/machine-checks.ts — 装机配置收敛的纯逻辑层（rondo-init装机收敛方案 §4）。
 *
 * 与 ensure_machine_setup.py 同源平移（该脚本随本命令上线留壳退场）：
 *   1. workspaces_root：写 ~/.multica/profiles/<p>/config.json（JSON 往返保留其余键）；
 *      统一约定——有 D 盘 D:\multica_workspace，无 D 盘 C:\multica_ws（MAX_PATH 260 预算）。
 *   2. pnpm store 同卷：跨卷硬链接静默失效，收益归零；不一致时 pnpm config set store-dir。
 *   3. pnpm 钉版：只检测不代跑（corepack prepare 走 Nexus 必 400），不符打修复命令。
 *
 * 本层不碰 commander / process.exit，便于 doctor machine 段与测试复用（方案 §7.3 同源）。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { runProbe } from "../doctor/probe.js";

/** pnpm 钉版（与 multica_pro templates/package-manager.txt 单一事实源保持一致；
 *  rondo 以 npm 包/exe 分发时读不到仓内文件，故内嵌——machine-checks.test.ts 会回读仓文件防漂移）。 */
export const PINNED_PNPM_VERSION = "12.5.1";

/** workspaces_root 统一约定（全员铺开裁决 2026-11-20）。 */
export const DEFAULT_ROOT_WIN = "D:\\multica_workspace";
export const FALLBACK_ROOT_WIN = "C:\\multica_ws";

/** MAX_PATH 预算：worktree gitdir 全路径 ≈ len(root)+150；root 超预算直接拒绝（Phase 0 Q3 实证 260 阈值）。 */
export const ROOT_LEN_BUDGET = 60;

/** corepack 修复命令（联网；只打印不代跑——12.22.0 原生二进制走 Nexus 未编码 scoped URL 必 400）。 */
export function corepackFixCommands(pinned: string = PINNED_PNPM_VERSION): string[] {
  return ["corepack enable", `corepack prepare pnpm@${pinned} --activate`];
}

/** 计划/校验失败的统一错误（CLI 层归一化为 exit 3；doctor 层降级为检查项结果）。 */
export class MachineSetupError extends Error {}

export interface ProfileRow {
  profile: string;
  config: string;
  current: string | null;
  action: "already" | "set" | "create";
}

export interface PnpmPlan {
  available: boolean;
  version?: string;
  pinned: string;
  version_ok?: boolean;
  store_path?: string;
  store_volume?: string;
  root_volume?: string;
  same_volume?: boolean;
  /** store-dir 是否显式配置（pnpm config get store-dir）。未显式配置时缺省 store 随 cwd
   *  所在盘漂移（pnpm ≥8 行为），即使当前碰巧同卷也算缺口——收敛动作=钉死 desired_store。 */
  store_dir_explicit?: boolean;
  action?: "already" | "migrate";
  desired_store?: string;
  note?: string;
  fix_commands?: string[];
}

export interface MachinePlan {
  target_root: string;
  profiles: ProfileRow[];
  pnpm: PnpmPlan;
  /** 在跑但配置未生效的 daemon（配置在其启动后变更）。只读警告，不计缺口、不改退出码。 */
  daemon_stale: DaemonStaleRow[];
}

export interface PreflightGap {
  kind: "multica_missing" | "no_profile";
  detail: string;
  fix: string[];
}

/** 解析到的可用 multica CLI：cmd 可直接 spawn（PATH 名或绝对路径）。 */
export interface MulticaCli {
  cmd: string;
  /** path=PATH 上；user_bin=~/.multica/bin 独立安装位（用户自维护，版本常新）；
   *  client_bundled=Desktop 客户端内嵌位（保底，版本随客户端）。 */
  source: "path" | "user_bin" | "client_bundled";
  version: string;
}

/** CLI 兜底候选（顺序即优先级）：独立安装位 → 客户端内嵌位（Electron asar.unpacked 固定布局）。
 *  真机实证（2026-11-21）：独立位 0.10.0 / 内嵌位 0.9.0 可并存，故独立位优先。 */
export function multicaCliCandidates(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  localAppData?: string,
): Array<{ cmd: string; source: "user_bin" | "client_bundled" }> {
  const exe = platform === "win32" ? "multica.exe" : "multica";
  const list: Array<{ cmd: string; source: "user_bin" | "client_bundled" }> = [
    { cmd: path.join(home, ".multica", "bin", exe), source: "user_bin" },
  ];
  if (platform === "win32") {
    const lad = localAppData ?? process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    list.push({
      cmd: path.join(lad, "Programs", "@multicadesktop", "resources", "app.asar.unpacked", "resources", "bin", "multica.exe"),
      source: "client_bundled",
    });
  }
  return list;
}

/** multica 探测函数类型（测试注入 stub；生产封装 runProbe）。 */
export type MulticaProbe = (cmd: string, args: string[]) => Promise<{ ok: boolean; status: number | null; stdout: string }>;

export const defaultMulticaProbe: MulticaProbe = async (cmd, args) => {
  const r = await runProbe(cmd, args, { timeoutMs: 3000 });
  return { ok: r.ok, status: r.status, stdout: r.stdout };
};

/** 解析可用 CLI：PATH → 兜底候选（先 existsSync 再 --version 验证，防坏文件占坑）。全落空 → null。 */
export async function resolveMulticaCli(
  home?: string,
  probe: MulticaProbe = defaultMulticaProbe,
  platform: NodeJS.Platform = process.platform,
  localAppData?: string,
): Promise<MulticaCli | null> {
  const versionOf = (stdout: string) => stdout.trim().split("\n")[0]!.trim();
  const onPath = await probe("multica", ["--version"]);
  if (onPath.ok && onPath.status === 0 && onPath.stdout.trim()) {
    return { cmd: "multica", source: "path", version: versionOf(onPath.stdout) };
  }
  for (const cand of multicaCliCandidates(home, platform, localAppData)) {
    if (!existsSync(cand.cmd)) continue;
    const r = await probe(cand.cmd, ["--version"]);
    if (r.ok && r.status === 0 && r.stdout.trim()) {
      return { cmd: cand.cmd, source: cand.source, version: versionOf(r.stdout) };
    }
  }
  return null;
}

export interface PreflightResult {
  gaps: PreflightGap[];
  /** 解析到的 CLI（gaps 含 multica_missing 时为 null）；后续 daemon restart / login 引导一律用它。 */
  cli: MulticaCli | null;
}

/** 默认 root 选择：Windows 有 D 盘用 D，无 D 用 C 兜底；posix 用 home 下同名目录。 */
export function defaultRoot(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return existsSync("D:\\") ? DEFAULT_ROOT_WIN : FALLBACK_ROOT_WIN;
  }
  return path.join(homedir(), "multica_workspace");
}

/** Windows 取盘符（大写），posix 统一 "/"。 */
export function volumeOf(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return "/";
  const m = /^([A-Za-z]):/.exec(p);
  return m ? `${m[1].toUpperCase()}:` : "";
}

export function profilesDir(home: string = homedir()): string {
  return path.join(home, ".multica", "profiles");
}

/** profile 目录清单；only 指定单个 profile。目录不存在/空/指定不存在 → MachineSetupError。 */
export function listProfiles(dir: string, only?: string): Array<{ name: string; dir: string }> {
  if (!existsSync(dir)) {
    throw new MachineSetupError(`未找到 ${dir}——本机还没用过 multica？（先安装 multica CLI 并 login）`);
  }
  const all = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, dir: path.join(dir, d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!only) return all;
  const hit = all.filter((d) => d.name === only);
  if (hit.length === 0) {
    throw new MachineSetupError(`profile 不存在：${only}（现有：${all.map((d) => d.name).join(", ")}）`);
  }
  return hit;
}

/** 读取 config.json；非法 JSON/顶层非对象不碰（人工修复后再跑）。 */
export function loadConfig(cfg: string): Record<string, unknown> {
  if (!existsSync(cfg)) return {};
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(cfg, "utf-8"));
  } catch (exc) {
    throw new MachineSetupError(`${cfg} 不是合法 JSON（${exc instanceof Error ? exc.message : String(exc)}），先人工修复再跑，init 不碰它`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new MachineSetupError(`${cfg} 顶层非对象，异常，init 不碰它`);
  }
  return data as Record<string, unknown>;
}

/** root 合法性：长度预算 / 绝对路径 / 目标盘存在（Windows）。 */
export function checkRoot(root: string, platform: NodeJS.Platform = process.platform): void {
  if (root.length > ROOT_LEN_BUDGET) {
    throw new MachineSetupError(`root 过长（${root.length} > ${ROOT_LEN_BUDGET} 字符），MAX_PATH 预算不够：${root}`);
  }
  if (!path.isAbsolute(root)) {
    throw new MachineSetupError(`root 必须是绝对路径：${root}`);
  }
  if (platform === "win32") {
    const vol = volumeOf(root, platform);
    if (!vol || !existsSync(vol + "\\")) {
      throw new MachineSetupError(`目标盘不存在：${vol || root}（本机无此盘，换 --root，如 ${FALLBACK_ROOT_WIN}）`);
    }
  }
}

export function buildRootPlan(profiles: Array<{ name: string; dir: string }>, root: string): ProfileRow[] {
  return profiles.map(({ name, dir }) => {
    const cfg = path.join(dir, "config.json");
    const cur = loadConfig(cfg)["workspaces_root"];
    return {
      profile: name,
      config: cfg,
      current: typeof cur === "string" ? cur : null,
      action: cur === root ? "already" : existsSync(cfg) ? "set" : "create",
    };
  });
}

/** pnpm 官方约定 store 名（与本机 D:\.pnpm-store 一致）。 */
export function desiredStore(root: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${volumeOf(root, platform)}\\.pnpm-store` : path.join(root, ".pnpm-store");
}

/** pnpm 探测函数类型（测试注入 stub；生产用 runProbe 封装）。 */
export type PnpmProbe = (args: string[]) => Promise<{ ok: boolean; status: number | null; stdout: string; stderr: string }>;

export const defaultPnpmProbe: PnpmProbe = async (args) => {
  const r = await runProbe("pnpm", args, { timeoutMs: 5000 });
  return { ok: r.ok, status: r.status, stdout: r.stdout, stderr: r.stderr };
};

export async function buildPnpmPlan(root: string, probe: PnpmProbe = defaultPnpmProbe, pinned: string = PINNED_PNPM_VERSION): Promise<PnpmPlan> {
  // 三探测并发：--version / config get store-dir / store path 互不依赖——
  // pnpm（corepack shim）冷启动约 1s/次，串行三次是 init 首屏最大单项延时来源。
  const [ver, sd, sp] = await Promise.all([
    probe(["--version"]),
    probe(["config", "get", "store-dir"]),
    probe(["store", "path"]),
  ]);
  if (!ver.ok || ver.status !== 0 || !ver.stdout.trim()) {
    return {
      available: false,
      pinned,
      note: "pnpm 不在 PATH（corepack 未启用？）——见 fix_commands",
      fix_commands: corepackFixCommands(pinned),
    };
  }
  const version = ver.stdout.trim().split("\n").pop()!.trim();
  // 未配置时 pnpm 原样输出 "undefined"（字符串）；显式值取其末行
  const sdRaw = sd.ok && sd.status === 0 ? (sd.stdout.trim().split("\n").pop() ?? "").trim() : "";
  const explicitStore = sdRaw && sdRaw !== "undefined" ? sdRaw : "";
  const store = sp.ok && sp.status === 0 ? (sp.stdout.trim().split("\n").pop() ?? "").trim() : "";
  if (!store) {
    return {
      available: true,
      version,
      pinned,
      version_ok: version === pinned,
      note: "pnpm store path 查询失败",
      fix_commands: corepackFixCommands(pinned),
    };
  }
  const desired = desiredStore(root);
  // 判定基准：显式值优先；未显式配置时 store 随 cwd 漂移 → 恒为缺口（钉死），
  // 否则即使当前 cwd 下碰巧同卷，换个目录运行就静默跨卷（2026-11-20 真机实证）。
  const basis = explicitStore || store;
  const same = volumeOf(basis).toUpperCase() === volumeOf(root).toUpperCase();
  const ok = explicitStore !== "" && same;
  return {
    available: true,
    version,
    pinned,
    version_ok: version === pinned,
    store_path: store,
    store_volume: volumeOf(store),
    root_volume: volumeOf(root),
    same_volume: same,
    store_dir_explicit: explicitStore !== "",
    action: ok ? "already" : "migrate",
    ...(ok ? {} : { desired_store: desired }),
    ...(version === pinned ? {} : { fix_commands: corepackFixCommands(pinned) }),
  };
}

export interface BuildPlanOptions {
  root?: string;
  profile?: string;
  home?: string;
  platform?: NodeJS.Platform;
  probe?: PnpmProbe;
  pinned?: string;
}

export async function buildPlan(opts: BuildPlanOptions = {}): Promise<MachinePlan> {
  const platform = opts.platform ?? process.platform;
  const root = opts.root ?? defaultRoot(platform);
  checkRoot(root, platform);
  const profiles = listProfiles(profilesDir(opts.home), opts.profile);
  return {
    target_root: root,
    profiles: buildRootPlan(profiles, root),
    pnpm: await buildPnpmPlan(root, opts.probe, opts.pinned),
    daemon_stale: detectStaleDaemons(profiles),
  };
}

/** 前置探测链（方案 §3）：multica CLI（PATH → 兜底位）、至少一个 profile。pnpm 缺失不算硬缺口（plan 内带 fix）。 */
export async function preflight(home?: string, probe: MulticaProbe = defaultMulticaProbe, localAppData?: string): Promise<PreflightResult> {
  const gaps: PreflightGap[] = [];
  const cli = await resolveMulticaCli(home, probe, process.platform, localAppData);
  if (!cli) {
    gaps.push({
      kind: "multica_missing",
      detail: "multica CLI 不在 PATH，且 ~/.multica/bin 独立安装位与 Desktop 客户端内嵌位均未找到",
      fix: ["安装 multica Desktop 客户端（平台分发，内嵌 CLI），或独立安装 CLI 并加入 PATH"],
    });
  }
  try {
    const profiles = listProfiles(profilesDir(home));
    if (profiles.length === 0) {
      gaps.push({
        kind: "no_profile",
        detail: "profiles 目录为空——尚未 login 任何环境",
        fix: ["multica setup", "multica --profile <name> login"],
      });
    }
  } catch {
    if (gaps.every((g) => g.kind !== "multica_missing")) {
      gaps.push({
        kind: "no_profile",
        detail: "未找到 ~/.multica/profiles——本机还没用过 multica",
        fix: ["multica setup", "multica --profile <name> login"],
      });
    }
  }
  return { gaps, cli };
}

export interface ApplyResult {
  changed_profiles: string[];
  skipped_profiles: string[];
  store_migrated: boolean;
  store_path?: string;
  restart_daemon_hint: string[];
}

/** daemon 探活：读 profile 目录 daemon.pid（不存在/非法 → null）。 */
export function daemonPid(profileDir: string): number | null {
  try {
    const raw = readFileSync(path.join(profileDir, "daemon.pid"), "utf-8").trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** 进程存活检测（signal 0，win/posix 通用；权限不足按存活计，避免误报 stopped）。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (exc) {
    return (exc as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 配置已新、daemon 未重启 的盲区行（2026-11-21 用户实测撞出：重启确认时取消后，后续 init 零改动不再提醒）。 */
export interface DaemonStaleRow {
  profile: string;
  pid: number;
  /** config.json 变更时刻（ISO）。 */
  config_mtime: string;
  /** daemon 启动时刻（ISO，daemon.pid mtime 代理——真机实证与进程 StartTime 秒级一致）。 */
  daemon_started: string;
}

/** staleness 检测：daemon.pid 在且进程存活，且 config.json mtime > daemon.pid mtime
 * （daemon 启动时一次性解析 config，启动后的任何 config 变更它都没吃到）。
 * 警告级只读检测：任何原因改写 config 都会命中（login 刷新等），陈述恒为真；读失败按不 stale 计，不阻塞主流程。 */
export function detectStaleDaemons(profiles: Array<{ name: string; dir: string }>): DaemonStaleRow[] {
  const rows: DaemonStaleRow[] = [];
  for (const { name, dir } of profiles) {
    try {
      const pidFile = path.join(dir, "daemon.pid");
      const cfg = path.join(dir, "config.json");
      if (!existsSync(pidFile) || !existsSync(cfg)) continue;
      const pid = daemonPid(dir);
      if (pid === null || !isProcessAlive(pid)) continue;
      const cfgM = statSync(cfg).mtime;
      const pidM = statSync(pidFile).mtime;
      if (cfgM.getTime() > pidM.getTime()) {
        rows.push({ profile: name, pid, config_mtime: cfgM.toISOString(), daemon_started: pidM.toISOString() });
      }
    } catch {
      // 警告级检测，读不到就当不 stale
    }
  }
  return rows;
}

/** apply 后逐 profile 的重启结果（渲染与复验依据）。 */
export interface RestartOutcome {
  profile: string;
  /** restarted=交互确认后已重启；not_running=未在运行（下次启动自动生效）；
   *  skipped_running=在跑但未重启（非 TTY 或用户拒绝）；failed=重启命令失败。 */
  state: "restarted" | "not_running" | "skipped_running" | "failed";
  detail?: string;
}

/** 执行 plan：写 workspaces_root（逐文件回读核对）+ pnpm store 迁移（回读核对）。 */
export async function applyPlan(plan: MachinePlan, probe: PnpmProbe = defaultPnpmProbe): Promise<ApplyResult> {
  mkdirSync(plan.target_root, { recursive: true });
  const changed: string[] = [];
  const skipped: string[] = [];
  for (const row of plan.profiles) {
    if (row.action === "already") {
      skipped.push(row.profile);
      continue;
    }
    const data = loadConfig(row.config);
    data["workspaces_root"] = plan.target_root;
    writeFileSync(row.config, JSON.stringify(data, null, 2) + "\n", "utf-8");
    // 回读核对：写坏当场发现，不留给 daemon 启动时炸
    if (loadConfig(row.config)["workspaces_root"] !== plan.target_root) {
      throw new MachineSetupError(`回读核对失败：${row.config}`);
    }
    changed.push(row.profile);
  }

  let storeMigrated = false;
  let storePath = plan.pnpm.store_path;
  if (plan.pnpm.action === "migrate" && plan.pnpm.desired_store) {
    const set = await probe(["config", "set", "store-dir", plan.pnpm.desired_store]);
    if (!set.ok || set.status !== 0) {
      throw new MachineSetupError(`pnpm config set store-dir 失败：${(set.stderr || set.stdout).slice(0, 300)}`);
    }
    const now = await probe(["store", "path"]);
    const nowPath = now.ok && now.status === 0 ? (now.stdout.trim().split("\n").pop() ?? "").trim() : "";
    if (!nowPath || volumeOf(nowPath).toUpperCase() !== volumeOf(plan.pnpm.desired_store).toUpperCase()) {
      throw new MachineSetupError(`store-dir 回读核对失败：${(now.stdout || now.stderr).slice(0, 300)}`);
    }
    storeMigrated = true;
    storePath = nowPath;
  }

  return {
    changed_profiles: changed,
    skipped_profiles: skipped,
    store_migrated: storeMigrated,
    ...(storePath ? { store_path: storePath } : {}),
    restart_daemon_hint: changed.map((name) => `multica --profile ${name} daemon restart`),
  };
}

/** --check 评估：有缺口返回缺口清单（调用方据此 exit 3）。 */
export function evaluateGaps(plan: MachinePlan): string[] {
  const gaps: string[] = [];
  for (const row of plan.profiles) {
    if (row.action !== "already") {
      gaps.push(`profile ${row.profile} workspaces_root=${row.current ?? "（未配置）"} ≠ ${plan.target_root}`);
    }
  }
  if (!plan.pnpm.available) {
    gaps.push("pnpm 不可用（corepack 未启用？）");
  } else {
    if (plan.pnpm.version_ok === false) gaps.push(`pnpm ${plan.pnpm.version} ≠ 钉版 ${plan.pnpm.pinned}`);
    if (plan.pnpm.action === "migrate") {
      gaps.push(
        plan.pnpm.store_dir_explicit === false
          ? `pnpm store-dir 未显式配置（缺省随 cwd 所在盘漂移，当前解析 ${plan.pnpm.store_path}），应钉死 ${plan.pnpm.desired_store}`
          : `pnpm store（${plan.pnpm.store_path}）与 workspaces_root（${plan.target_root}）不同卷`,
      );
    }
  }
  return gaps;
}
