/**
 * init/readiness.ts — 就绪度 DAG（rondo-init全链引导方案 §2/§3/§5）。
 *
 * 与装机收敛（machine-checks）的关系：装机收敛管"已上平台机器的配置漂移"，
 * 就绪度管"初次用户裸装全链缺什么、按什么顺序补、补到哪一级能用到哪一步"。
 *
 * 拓扑事实（方案 §2）：
 *   [multica 链]   multica_cli → profile(login) → workspaces_root
 *   [node/pnpm 链] node → npm_registry(配 Nexus) → pnpm(钉 12.5.1，经 corepack) → pnpm_store(钉死)
 *                  node → corepack(enable) ──↗
 *   [外挂]         git（L0：daemon 检出/工作树硬前提）、tfs_pat（L2：回写）
 *   汇合点：pnpm_store 钉死依赖 pnpm 可执行 + workspaces_root **目标值已定**（非"已写入"）。
 *
 * 就绪级（方案 §3）：L0 能跑（CLI+login+root+git）/ L1 能构建（+node/pnpm/store/registry）/ L2 能回写（+PAT）。
 *
 * 探测纪律：全部注入式（测试 stub）；生产探测并发执行——探测项之间无依赖
 * （DAG 边只用于渲染与动作判定），最坏耗时收敛到最慢单项而非串行累加（方案 §5）。
 * 本层只做"探测 + 状态判定"，不挂动作——GuidedAction 由 guide.ts（Drop 2）按节点挂接。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { INTERNAL_NPM_REGISTRY } from "../doctor/expectations.js";
import { runProbe } from "../doctor/probe.js";
import {
  PINNED_PNPM_VERSION,
  buildPnpmPlan,
  corepackFixCommands,
  defaultMulticaProbe,
  defaultPnpmProbe,
  defaultRoot,
  listProfiles,
  loadConfig,
  profilesDir,
  resolveMulticaCli,
  type MulticaCli,
  type MulticaProbe,
  type PnpmProbe,
} from "./machine-checks.js";

export type ReadyStatus = "ok" | "actionable" | "blocked" | "manual" | "unknown";
export type ChainId = "multica" | "node_pnpm" | "external";
export type LevelId = "L0" | "L1" | "L2";

export interface ReadyNode {
  id: string;
  chain: ChainId;
  level: LevelId;
  status: ReadyStatus;
  /** 人类可读现状（不含任何 secret 值）。 */
  detail: string;
  /** manual/blocked/actionable 时的手动指引（可代办项在 Drop 2 另有确认后动作）。 */
  fix: string[];
  /** 拓扑边（渲染"等 X"与降级判定的依据）。 */
  depends_on: string[];
  /** status==="blocked" 时未满足的依赖节点 id（渲染 [等 X]）。 */
  blocked_by?: string[];
}

export interface ReadinessReport {
  nodes: ReadyNode[];
  level_achieved: LevelId | null;
  actionable_count: number;
}

/** 通用命令探测（node/npm/corepack/git 共用；测试注入 stub）。 */
export type CmdProbe = (cmd: string, args: string[]) => Promise<{ ok: boolean; status: number | null; stdout: string; stderr: string }>;

const defaultCmdProbe: CmdProbe = async (cmd, args) => {
  const r = await runProbe(cmd, args, { timeoutMs: 3000 });
  return { ok: r.ok, status: r.status, stdout: r.stdout, stderr: r.stderr };
};

/** registry 可达性探测（npm ping 选型，Nexus 可靠性见方案 §8.5；失败=不可达）。 */
export type PingProbe = (registry: string) => Promise<boolean>;

const defaultPingProbe: PingProbe = async (registry) => {
  const r = await runProbe("npm", ["ping", "--registry", registry], { timeoutMs: 5000 });
  return r.ok && r.status === 0;
};

/** TFS PAT 存在性探测：环境变量 TFS_PAT 或候选位 config/tfs.config.json 含非空 token。
 *  红线：只验存在，值永不打印、永不进 detail/JSON。候选链与 src/tfs/config.ts 对齐。 */
export type PatProbe = () => boolean;

export const defaultPatProbe: PatProbe = () => {
  if (typeof process.env.TFS_PAT === "string" && process.env.TFS_PAT.trim() !== "") return true;
  const candidates = [
    path.resolve(path.dirname(process.execPath), "..", "config", "tfs.config.json"),
    path.resolve(process.cwd(), "config", "tfs.config.json"),
  ];
  for (const c of candidates) {
    try {
      if (!existsSync(c)) continue;
      const data: unknown = JSON.parse(readFileSync(c, "utf-8"));
      if (typeof data === "object" && data !== null) {
        const token = (data as Record<string, unknown>)["token"];
        if (typeof token === "string" && token.trim() !== "") return true;
      }
    } catch {
      // 读不到/非法 JSON 按不存在计——存在性探测不得成为故障源
    }
  }
  return false;
};

export interface ReadinessProbes {
  cli: MulticaProbe;
  pnpm: PnpmProbe;
  cmd: CmdProbe;
  ping: PingProbe;
  pat: PatProbe;
}

export const defaultReadinessProbes: ReadinessProbes = {
  cli: defaultMulticaProbe,
  pnpm: defaultPnpmProbe,
  cmd: defaultCmdProbe,
  ping: defaultPingProbe,
  pat: defaultPatProbe,
};

export interface ReadinessOptions {
  home?: string;
  root?: string;
  /** registry 期望值覆盖（--registry；缺省内置 Nexus——地址已在 doctor expectations 随分发物发布，方案 §8.1 按既有先例收口）。 */
  registry?: string;
  localAppData?: string;
  pinned?: string;
  /** node 节点 ok 时的 detail 后缀（如候选位命中提示"新装未入 PATH——重开终端全效"）。 */
  node_note?: string;
}

/** buildReadiness 的副产品：探测到的原始事实，init.ts 复用避免重复探测。 */
export interface ReadinessContext {
  cli: MulticaCli | null;
  profiles: Array<{ name: string; dir: string }>;
  root: string;
  /** registry 期望值（比较基准，渲染 fix 命令用）。 */
  registry_expected: string;
  /** 实测配置值（探测失败为 undefined）。 */
  registry_url?: string;
  registry_reachable?: boolean;
  node_version?: string;
}

// ── node 固定布局候选链（方案 §4.2 等待原语的复探测技术点）─────────────

/** 解析到的 node 安装：cmd 可直接 spawn；dir 是安装根（npm/corepack/pnpm 随附同目录）。
 *  source=path 在 PATH；candidate=固定布局候选位命中（新装未入本进程 PATH——环境变量是进程启动快照）。 */
export interface NodeInstall {
  cmd: string;
  dir: string | null;
  source: "path" | "candidate";
  version: string;
}

/** node 候选位（顺序即优先级；逐位 existsSync + --version 实测，复用 multica CLI 三级兜底哲学）。
 *  首发 Windows（方案 §4.2：posix 候选位后续按需补）。 */
export function nodeInstallCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform !== "win32") return [];
  const list: string[] = [];
  const pf = env["ProgramFiles"] ?? "C:\\Program Files";
  list.push(path.join(pf, "nodejs", "node.exe")); // MSI 默认位 & nvm-windows 默认软链位
  list.push("C:\\nvm4w\\nodejs\\node.exe"); // nvm-windows 备选默认软链位
  if (env.LOCALAPPDATA) {
    list.push(path.join(env.LOCALAPPDATA, "fnm", "aliases", "default", "node.exe")); // fnm default 别名软链
  }
  return list;
}

/** 解析 node：PATH 优先；落空则候选位逐位实测。全落空 → null。 */
export async function resolveNodeInstall(
  probe: CmdProbe,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeInstall | null> {
  const onPath = await probe("node", ["--version"]);
  const pathVersion = versionOf(onPath);
  if (pathVersion) return { cmd: "node", dir: null, source: "path", version: pathVersion };
  for (const cand of nodeInstallCandidates(platform, env)) {
    if (!existsSync(cand)) continue;
    const r = await probe(cand, ["--version"]);
    const v = versionOf(r);
    if (v) return { cmd: cand, dir: path.dirname(cand), source: "candidate", version: v };
  }
  return null;
}

/** 支链工具二进制解析（工作前缀纪律，方案 §4.2）：候选位安装命中后，node/npm/corepack/pnpm
 *  一律走该安装根同目录随附品，不混用 PATH 上可能存在的其他版本（钉版错位防线）。 */
export function chainBinary(tool: "node" | "npm" | "corepack" | "pnpm", install: NodeInstall | null | undefined): string {
  if (install && install.source === "candidate" && install.dir) {
    const exe = process.platform === "win32" ? (tool === "node" ? "node.exe" : `${tool}.cmd`) : tool;
    const abs = path.join(install.dir, exe);
    if (existsSync(abs)) return abs;
  }
  return tool;
}

/** 候选位安装命中时的子进程环境：安装根前置 PATH（不混用旧版本）；PATH 命中则零改动。 */
export function chainEnv(install: NodeInstall | null | undefined): NodeJS.ProcessEnv | undefined {
  if (!install || install.source !== "candidate" || !install.dir) return undefined;
  return { PATH: `${install.dir}${path.delimiter}${process.env.PATH ?? ""}` };
}

/** 探测路由包装：候选位命中后，node/npm/corepack/pnpm 探测走安装根随附品（工作前缀）；
 *  PATH 命中或未命中候选位时透传 base。 */
export function withNodeInstall(base: ReadinessProbes, install: NodeInstall | null): ReadinessProbes {
  if (!install || install.source !== "candidate") return base;
  const routed: CmdProbe = async (cmd, args) => {
    if (cmd === "node" || cmd === "npm" || cmd === "corepack") {
      const abs = chainBinary(cmd, install);
      if (abs !== cmd) {
        const r = await runProbe(abs, args, { timeoutMs: 3000 });
        return { ok: r.ok, status: r.status, stdout: r.stdout, stderr: r.stderr };
      }
    }
    return base.cmd(cmd, args);
  };
  const pnpm: PnpmProbe = async (args) => {
    const abs = chainBinary("pnpm", install);
    if (abs !== "pnpm") {
      const r = await runProbe(abs, args, { timeoutMs: 5000 });
      return { ok: r.ok, status: r.status, stdout: r.stdout, stderr: r.stderr };
    }
    return base.pnpm(args);
  };
  const ping: PingProbe = async (registry) => {
    const npm = chainBinary("npm", install);
    const r = await runProbe(npm, ["ping", "--registry", registry], { timeoutMs: 5000 });
    return r.ok && r.status === 0;
  };
  return { ...base, cmd: routed, pnpm, ping };
}


const norm = (u: string) => u.trim().replace(/\/+$/, "");
const firstLine = (s: string) => s.trim().split("\n")[0]!.trim();

function versionOf(r: { ok: boolean; status: number | null; stdout: string }): string | null {
  return r.ok && r.status === 0 && r.stdout.trim() ? firstLine(r.stdout) : null;
}

/** 就绪级判定：各级节点全 ok 才达成（累计制：L1 含 L0，L2 含 L1）。 */
export function levelAchieved(nodes: ReadyNode[]): LevelId | null {
  const okOf = (level: LevelId) => nodes.filter((n) => n.level === level).every((n) => n.status === "ok");
  if (!okOf("L0")) return null;
  if (!okOf("L1")) return "L0";
  if (!okOf("L2")) return "L1";
  return "L2";
}

/** --check 缺口化（方案 §6 钉死）：actionable/manual/blocked 都算未满足；
 *  unknown（探测失败）不算——单项探测失败降级不阻塞全图（红线 5）。 */
export function readinessGaps(report: ReadinessReport): string[] {
  return report.nodes
    .filter((n) => n.status === "actionable" || n.status === "manual" || n.status === "blocked")
    .map((n) => `${n.id}: ${n.detail}`);
}

/** 全量只读探测 + DAG 状态判定。并发探测（Promise.all），仅 registry ping 依赖 URL 结果排第二波。 */
export async function buildReadiness(
  opts: ReadinessOptions = {},
  probes: ReadinessProbes = defaultReadinessProbes,
): Promise<{ report: ReadinessReport; context: ReadinessContext }> {
  const root = opts.root ?? defaultRoot();
  const expectedRegistry = opts.registry ?? INTERNAL_NPM_REGISTRY;
  const pinned = opts.pinned ?? PINNED_PNPM_VERSION;

  // 第一波：全部独立探测并发（CLI 三级解析 / node / git / npm config / corepack / pnpm 计划 / PAT / profiles）
  const profiles = (() => {
    try {
      return listProfiles(profilesDir(opts.home));
    } catch {
      return [] as Array<{ name: string; dir: string }>;
    }
  })();
  const [cli, nodeR, gitR, npmRegR, corepackR, pnpmPlan, patOk] = await Promise.all([
    resolveMulticaCli(opts.home, probes.cli, process.platform, opts.localAppData),
    probes.cmd("node", ["--version"]),
    probes.cmd("git", ["--version"]),
    probes.cmd("npm", ["config", "get", "registry"]),
    probes.cmd("corepack", ["--version"]),
    buildPnpmPlan(root, probes.pnpm, pinned),
    Promise.resolve().then(() => probes.pat()),
  ]);

  // 第二波：registry 可达性依赖第一波拿到的配置 URL
  const registryUrl = versionOf(npmRegR) ?? undefined;
  const registryReachable = registryUrl !== undefined ? await probes.ping(registryUrl) : undefined;

  const nodeVersion = versionOf(nodeR) ?? undefined;
  const gitVersion = versionOf(gitR) ?? undefined;
  const corepackVersion = versionOf(corepackR) ?? undefined;

  const nodes: ReadyNode[] = [];
  const byId = (id: string) => nodes.find((n) => n.id === id);
  const statusOf = (id: string): ReadyStatus => byId(id)?.status ?? "unknown";
  /** 依赖未满足（非 ok/unknown）→ blocked；unknown 依赖放行（探测失败不连锁阻塞，红线 5）。 */
  const unmetDeps = (ids: string[]) => ids.filter((d) => {
    const s = statusOf(d);
    return s !== "ok" && s !== "unknown";
  });
  const blocked = (ids: string[]) => unmetDeps(ids).length > 0;

  // ── multica 链 ──────────────────────────────────────────────
  if (cli) {
    const src = cli.source === "path" ? "PATH" : cli.source === "user_bin" ? "独立安装位" : "Desktop 客户端内嵌位";
    nodes.push({ id: "multica_cli", chain: "multica", level: "L0", status: "ok", detail: `${cli.version}（${src}）`, fix: [], depends_on: [] });
  } else {
    nodes.push({
      id: "multica_cli", chain: "multica", level: "L0", status: "manual",
      detail: "未安装（PATH/独立安装位/客户端内嵌位三级解析全落空）",
      fix: ["安装 multica Desktop 客户端（平台分发，内嵌 CLI），或独立安装 CLI 并加入 PATH"],
      depends_on: [],
    });
  }

  if (blocked(["multica_cli"])) {
    nodes.push({
      id: "profile", chain: "multica", level: "L0", status: "blocked",
      detail: "未探测（等 multica CLI）", fix: ["先装 multica CLI，再 setup + login"],
      depends_on: ["multica_cli"], blocked_by: unmetDeps(["multica_cli"]),
    });
  } else if (profiles.length > 0) {
    const names = profiles.map((p) => p.name);
    nodes.push({
      id: "profile", chain: "multica", level: "L0", status: "ok",
      detail: `已 login ${profiles.length} 个环境（${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}）`,
      fix: [], depends_on: ["multica_cli"],
    });
  } else {
    nodes.push({
      id: "profile", chain: "multica", level: "L0", status: "actionable",
      detail: "未 login 任何环境", fix: ["multica setup", "multica --profile <name> login"],
      depends_on: ["multica_cli"],
    });
  }

  if (blocked(["profile"])) {
    nodes.push({
      id: "workspaces_root", chain: "multica", level: "L0", status: "blocked",
      detail: `未探测（等 login）——目标 ${root}`, fix: ["先完成 login 产生 profile"],
      depends_on: ["profile"], blocked_by: unmetDeps(["profile"]),
    });
  } else if (profiles.length === 0) {
    nodes.push({
      id: "workspaces_root", chain: "multica", level: "L0", status: "blocked",
      detail: `无 profile 可写（等 login）——目标 ${root}`, fix: ["先完成 login 产生 profile"],
      depends_on: ["profile"], blocked_by: ["profile"],
    });
  } else {
    // loadConfig 遇非法 JSON 抛 MachineSetupError——就绪度是只读报告，降级 unknown 不崩首屏
    // （红线 5）；精确的"先人工修复"报错仍由后续 buildPlan 路径给出（rc=3）。
    let unset: Array<{ name: string; dir: string }> | null = null;
    try {
      unset = profiles.filter((p) => {
        const cur = loadConfig(path.join(p.dir, "config.json"))["workspaces_root"];
        return cur !== root;
      });
    } catch {
      unset = null;
    }
    if (unset === null) {
      nodes.push({
        id: "workspaces_root", chain: "multica", level: "L0", status: "unknown",
        detail: `config.json 异常（非合法 JSON/顶层非对象），需人工修复`, fix: ["人工修复后重跑 rondo init"],
        depends_on: ["profile"],
      });
    } else {
      nodes.push(unset.length === 0
        ? { id: "workspaces_root", chain: "multica", level: "L0", status: "ok", detail: `workspaces_root 已统一：${profiles.length} 个 profile 均为 ${root}`, fix: [], depends_on: ["profile"] }
        : {
            id: "workspaces_root", chain: "multica", level: "L0", status: "actionable",
            detail: `${unset.length}/${profiles.length} 个 profile 未统一 → ${root}`, fix: ["rondo init --yes（写入全部 profile）"],
            depends_on: ["profile"],
          });
    }
  }

  // ── node/pnpm 链 ────────────────────────────────────────────
  if (nodeVersion) {
    nodes.push({ id: "node", chain: "node_pnpm", level: "L1", status: "ok", detail: `node ${nodeVersion}${opts.node_note ?? ""}`, fix: [], depends_on: [] });
  } else {
    nodes.push({
      id: "node", chain: "node_pnpm", level: "L1", status: "manual",
      detail: "未安装（node --version 不可用）",
      fix: ["安装 node LTS（≥18.19，建议 22.13+；内网镜像或 nodejs.org），装完重跑 rondo init"],
      depends_on: [],
    });
  }

  if (blocked(["node"])) {
    nodes.push({
      id: "npm_registry", chain: "node_pnpm", level: "L1", status: "blocked",
      detail: "未探测（等 node）", fix: [`装 node 后：npm config set registry ${expectedRegistry}`],
      depends_on: ["node"], blocked_by: unmetDeps(["node"]),
    });
  } else if (registryUrl === undefined) {
    nodes.push({
      id: "npm_registry", chain: "node_pnpm", level: "L1", status: "unknown",
      detail: "npm config get registry 探测失败（npm 随 node 分发，安装不完整？）",
      fix: ["确认 node/npm 安装完整"], depends_on: ["node"],
    });
  } else {
    // 四象限（方案 §4）：URL 是否=期望 × 是否可达，文案各归其位——误指方向正是本方案要消灭的痛点
    const isExpected = norm(registryUrl) === norm(expectedRegistry);
    if (isExpected && registryReachable === true) {
      nodes.push({ id: "npm_registry", chain: "node_pnpm", level: "L1", status: "ok", detail: `${registryUrl}（可达）`, fix: [], depends_on: ["node"] });
    } else if (isExpected) {
      nodes.push({
        id: "npm_registry", chain: "node_pnpm", level: "L1", status: "manual",
        detail: `已配 Nexus（${registryUrl}）但不可达`,
        fix: ["检查网络/VPN——源配置正确，是连通性问题（不要改 registry）"], depends_on: ["node"],
      });
    } else if (registryReachable === true) {
      // 其他镜像可达（2026-11-22 用户裁决）：不符合要求，actionable 可代办——
      // 公司私包只在 Nexus，非 Nexus 源装不上内部依赖，不存在"有意的例外"。
      nodes.push({
        id: "npm_registry", chain: "node_pnpm", level: "L1", status: "actionable",
        detail: `非约定 Nexus（现为 ${registryUrl}，可达）——公司私包 @wi18n/w-vue-* 只在 Nexus，不切换内部依赖装不上`,
        fix: [`npm config set registry ${expectedRegistry}`], depends_on: ["node"],
      });
    } else {
      nodes.push({
        id: "npm_registry", chain: "node_pnpm", level: "L1", status: "actionable",
        detail: `未配 Nexus（现为 ${registryUrl}，不可达）`,
        fix: [`npm config set registry ${expectedRegistry}`], depends_on: ["node"],
      });
    }
  }

  if (blocked(["node"])) {
    nodes.push({
      id: "corepack", chain: "node_pnpm", level: "L1", status: "blocked",
      detail: "未探测（等 node）", fix: ["corepack 随 node 分发，装 node 后可用"],
      depends_on: ["node"], blocked_by: unmetDeps(["node"]),
    });
  } else if (corepackVersion) {
    nodes.push({ id: "corepack", chain: "node_pnpm", level: "L1", status: "ok", detail: `corepack ${corepackVersion}`, fix: [], depends_on: ["node"] });
  } else {
    nodes.push({
      id: "corepack", chain: "node_pnpm", level: "L1", status: "actionable",
      detail: "corepack 不可用（未 enable？）", fix: ["corepack enable"], depends_on: ["node"],
    });
  }

  // pnpm：corepack prepare 要从 registry 下载——registry 未就绪时 pnpm  blocked（方案 §2 DAG 边）
  const pnpmDeps = ["corepack", "npm_registry"];
  if (pnpmPlan.available && pnpmPlan.version_ok) {
    nodes.push({ id: "pnpm", chain: "node_pnpm", level: "L1", status: "ok", detail: `pnpm ${pnpmPlan.version} == 钉版`, fix: [], depends_on: pnpmDeps });
  } else if (blocked(pnpmDeps)) {
    const wait = unmetDeps(pnpmDeps);
    nodes.push({
      id: "pnpm", chain: "node_pnpm", level: "L1", status: "blocked",
      detail: pnpmPlan.available
        ? `pnpm ${pnpmPlan.version} ≠ 钉版 ${pinned}（等 ${wait.join("/")} 就绪后 corepack 钉版）`
        : `未就绪（等 ${wait.join("/")}）`,
      fix: corepackFixCommands(pinned), depends_on: pnpmDeps, blocked_by: wait,
    });
  } else {
    nodes.push({
      id: "pnpm", chain: "node_pnpm", level: "L1", status: "actionable",
      detail: pnpmPlan.available ? `pnpm ${pnpmPlan.version} ≠ 钉版 ${pinned}` : "未就绪（corepack 未启用或未 prepare）",
      fix: corepackFixCommands(pinned), depends_on: pnpmDeps,
    });
  }

  // store 钉死：依赖 pnpm **可执行**（版本不符也可钉——钉死只需要 config set）
  // + root 目标值已定（目标值恒可知——无 profile 时也能钉，方案 §2 汇合点）。
  // depends_on 仍记 ["pnpm"]：渲染"等 pnpm"与 Drop 2 代办排序（先钉版后钉 store）的依据。
  if (!pnpmPlan.available) {
    nodes.push({
      id: "pnpm_store", chain: "node_pnpm", level: "L1", status: "blocked",
      detail: "未探测（等 pnpm）", fix: ["先让 pnpm 就绪"],
      depends_on: ["pnpm"], blocked_by: ["pnpm"],
    });
  } else if (pnpmPlan.action === "already") {
    nodes.push({ id: "pnpm_store", chain: "node_pnpm", level: "L1", status: "ok", detail: `${pnpmPlan.store_path} 已钉死且与 workspaces_root（${pnpmPlan.root_volume}）同卷`, fix: [], depends_on: ["pnpm"] });
  } else {
    nodes.push({
      id: "pnpm_store", chain: "node_pnpm", level: "L1", status: "actionable",
      detail: pnpmPlan.store_dir_explicit === false
        ? `store-dir 未钉死（缺省随 cwd 所在盘漂移，当前解析 ${pnpmPlan.store_path}）`
        : `store ${pnpmPlan.store_path}（${pnpmPlan.store_volume}）与 workspaces_root（${pnpmPlan.root_volume}）跨卷`,
      fix: [`pnpm config set store-dir ${pnpmPlan.desired_store}`], depends_on: ["pnpm"],
    });
  }

  // ── 外挂 ────────────────────────────────────────────────────
  if (gitVersion) {
    nodes.push({ id: "git", chain: "external", level: "L0", status: "ok", detail: gitVersion, fix: [], depends_on: [] });
  } else {
    nodes.push({
      id: "git", chain: "external", level: "L0", status: "manual",
      detail: "未安装（git --version 不可用）",
      fix: ["安装 git（daemon 检出/工作树的硬前提），装完重跑 rondo init"], depends_on: [],
    });
  }

  nodes.push(patOk
    ? { id: "tfs_pat", chain: "external", level: "L2", status: "ok", detail: "已配置（值不显示）", fix: [], depends_on: [] }
    : {
        id: "tfs_pat", chain: "external", level: "L2", status: "manual",
        detail: "未配置（TFS 回写需要）",
        fix: ["TFS 申请 PAT 后设用户环境变量 TFS_PAT，或写入 config/tfs.config.json 的 token 字段（值不显示）"],
        depends_on: [],
      });

  const report: ReadinessReport = {
    nodes,
    level_achieved: levelAchieved(nodes),
    actionable_count: nodes.filter((n) => n.status === "actionable").length,
  };
  const context: ReadinessContext = {
    cli,
    profiles,
    root,
    registry_expected: expectedRegistry,
    ...(registryUrl !== undefined ? { registry_url: registryUrl } : {}),
    ...(registryReachable !== undefined ? { registry_reachable: registryReachable } : {}),
    ...(nodeVersion !== undefined ? { node_version: nodeVersion } : {}),
  };
  return { report, context };
}
