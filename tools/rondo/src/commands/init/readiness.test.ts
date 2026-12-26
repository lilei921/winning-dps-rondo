/**
 * init/readiness 单元测试（rondo-init全链引导方案 §10 Drop 1）。
 * 全探测注入 stub，不碰真机环境；profiles 用临时目录 fixture。
 * 覆盖：全 ok / node 缺失整支降级（支链独立）/ registry 四象限 / CLI 缺失连锁 /
 * 无 profile / pnpm 版本与 store / PAT / unknown 降级（红线 5：不计缺口、不连锁阻塞）。
 */

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { INTERNAL_NPM_REGISTRY } from "../doctor/expectations.js";
import type { PnpmProbe } from "./machine-checks.js";
import {
  buildReadiness,
  chainBinary,
  chainEnv,
  levelAchieved,
  nodeInstallCandidates,
  readinessGaps,
  resolveNodeInstall,
  withNodeInstall,
  type CmdProbe,
  type NodeInstall,
  type ReadinessOptions,
  type ReadinessProbes,
  type ReadyNode,
} from "./readiness.js";

const NEXUS = INTERNAL_NPM_REGISTRY; // http://172.16.9.57:8081/repository/npm-group/
const WIN_ROOT = "D:\\multica_workspace";
const WIN_STORE = "D:\\.pnpm-store\\v11";
const WIN_STORE_DIR = "D:\\.pnpm-store";

function fixture(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "rondo-readiness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mkProfiles(home: string, defs: Record<string, Record<string, unknown> | null>): void {
  for (const [name, cfg] of Object.entries(defs)) {
    const pdir = path.join(home, ".multica", "profiles", name);
    mkdirSync(pdir, { recursive: true });
    if (cfg !== null) writeFileSync(path.join(pdir, "config.json"), JSON.stringify(cfg), "utf-8");
  }
}

/** 通用命令探测 stub：key=`${cmd} ${args.join(" ")}`，"fail"=spawn 失败（工具缺失）。 */
function mkCmd(map: Record<string, string | "fail">): CmdProbe {
  return async (cmd, args) => {
    const hit = map[`${cmd} ${args.join(" ")}`];
    if (hit === undefined || hit === "fail") return { ok: false, status: null, stdout: "", stderr: "" };
    return { ok: true, status: 0, stdout: hit + "\n", stderr: "" };
  };
}

const ALL_TOOLS_OK: Record<string, string | "fail"> = {
  "node --version": "v24.14.1",
  "git --version": "git version 2.51.0",
  "npm config get registry": NEXUS,
  "corepack --version": "0.34.0",
};

const pnpmOkProbe: PnpmProbe = async (args) => {
  if (args[0] === "--version") return { ok: true, status: 0, stdout: "12.5.1\n", stderr: "" };
  if (args[0] === "store" && args[1] === "path") return { ok: true, status: 0, stdout: WIN_STORE + "\n", stderr: "" };
  if (args[0] === "config" && args[1] === "get" && args[2] === "store-dir")
    return { ok: true, status: 0, stdout: WIN_STORE_DIR + "\n", stderr: "" };
  return { ok: true, status: 0, stdout: "", stderr: "" };
};

const pnpmMissingProbe: PnpmProbe = async () => ({ ok: false, status: null, stdout: "", stderr: "" });

interface ProbeOver {
  cmd?: Record<string, string | "fail">;
  pnpm?: PnpmProbe;
  cliOnPath?: boolean;
  ping?: boolean;
  pat?: boolean;
}

function mkProbes(over: ProbeOver = {}): ReadinessProbes {
  const cliOnPath = over.cliOnPath ?? true;
  return {
    cli: async () => cliOnPath
      ? { ok: true, status: 0, stdout: "multica 0.10.0\n" }
      : { ok: false, status: null, stdout: "" },
    pnpm: over.pnpm ?? pnpmOkProbe,
    cmd: mkCmd(over.cmd ?? ALL_TOOLS_OK),
    ping: async () => over.ping ?? true,
    pat: () => over.pat ?? true,
  };
}

function mkOpts(t: TestContext, over: Partial<ReadinessOptions> = {}): { opts: ReadinessOptions; home: string } {
  const home = fixture(t);
  mkProfiles(home, { beta: { workspaces_root: WIN_ROOT } });
  return { opts: { home, root: WIN_ROOT, localAppData: home, ...over }, home };
}

const node = (nodes: ReadyNode[], id: string): ReadyNode => {
  const n = nodes.find((x) => x.id === id);
  assert.ok(n, `缺节点 ${id}`);
  return n!;
};

test("全 ok：10 节点全绿，达成 L2，可代办 0", async (t) => {
  const { opts } = mkOpts(t);
  const { report } = await buildReadiness(opts, mkProbes());
  assert.equal(report.nodes.length, 10);
  assert.ok(report.nodes.every((n) => n.status === "ok"), JSON.stringify(report.nodes.map((n) => [n.id, n.status])));
  assert.equal(report.level_achieved, "L2");
  assert.equal(report.actionable_count, 0);
  assert.deepEqual(readinessGaps(report), []);
});

test("node 缺失：node/pnpm 链整支降级 blocked，multica 链与 git 不受影响（支链独立），达成 L0", async (t) => {
  const { opts } = mkOpts(t);
  const probes = mkProbes({
    cmd: { ...ALL_TOOLS_OK, "node --version": "fail", "npm config get registry": "fail", "corepack --version": "fail" },
    pnpm: pnpmMissingProbe, // node 缺失的现实 stub
  });
  const { report } = await buildReadiness(opts, probes);
  assert.equal(node(report.nodes, "node").status, "manual");
  assert.equal(node(report.nodes, "npm_registry").status, "blocked");
  assert.deepEqual(node(report.nodes, "npm_registry").blocked_by, ["node"]);
  assert.equal(node(report.nodes, "corepack").status, "blocked");
  assert.equal(node(report.nodes, "pnpm").status, "blocked");
  assert.equal(node(report.nodes, "pnpm_store").status, "blocked");
  // 支链独立：multica 链 + git 全 ok
  for (const id of ["multica_cli", "profile", "workspaces_root", "git"]) {
    assert.equal(node(report.nodes, id).status, "ok", id);
  }
  assert.equal(report.level_achieved, "L0");
});

test("registry 四象限 a：已配 Nexus 且可达 → ok", async (t) => {
  const { opts } = mkOpts(t);
  const { report } = await buildReadiness(opts, mkProbes());
  const n = node(report.nodes, "npm_registry");
  assert.equal(n.status, "ok");
  assert.match(n.detail, /可达/);
});

test("registry 四象限 b：已配 Nexus 但不可达 → manual，文案指网络/VPN，绝不误导改配置", async (t) => {
  const { opts } = mkOpts(t);
  const { report } = await buildReadiness(opts, mkProbes({ ping: false }));
  const n = node(report.nodes, "npm_registry");
  assert.equal(n.status, "manual");
  assert.match(n.detail, /不可达/);
  assert.match(n.fix.join(" "), /网络\/VPN/);
  assert.doesNotMatch(n.fix.join(" "), /npm config set/);
});

test("registry 四象限 c：其他镜像可达 → actionable（2026-11-22 裁决：必须 Nexus，否则内部依赖装不上）", async (t) => {
  const { opts } = mkOpts(t);
  const probes = mkProbes({ cmd: { ...ALL_TOOLS_OK, "npm config get registry": "https://registry.npmmirror.com/" } });
  const { report } = await buildReadiness(opts, probes);
  const n = node(report.nodes, "npm_registry");
  assert.equal(n.status, "actionable");
  assert.match(n.detail, /非约定 Nexus/);
  assert.match(n.detail, /可达/);
  assert.match(n.fix.join(" "), /npm config set registry/);
});

test("registry 四象限 d：默认源不可达 → actionable，fix 是配 Nexus", async (t) => {
  const { opts } = mkOpts(t);
  const probes = mkProbes({
    cmd: { ...ALL_TOOLS_OK, "npm config get registry": "https://registry.npmjs.org/" },
    ping: false,
  });
  const { report } = await buildReadiness(opts, probes);
  const n = node(report.nodes, "npm_registry");
  assert.equal(n.status, "actionable");
  assert.match(n.detail, /未配 Nexus/);
  assert.match(n.fix.join(" "), new RegExp(`npm config set registry ${NEXUS.replace(/[/.:]/g, "\\$&")}`));
});

test("CLI 缺失：multica_cli manual → profile/workspaces_root 连锁 blocked，node 链独立 ok", async (t) => {
  const { opts } = mkOpts(t);
  const { report } = await buildReadiness(opts, mkProbes({ cliOnPath: false }));
  assert.equal(node(report.nodes, "multica_cli").status, "manual");
  assert.equal(node(report.nodes, "profile").status, "blocked");
  assert.deepEqual(node(report.nodes, "profile").blocked_by, ["multica_cli"]);
  assert.equal(node(report.nodes, "workspaces_root").status, "blocked");
  for (const id of ["node", "npm_registry", "corepack", "pnpm", "pnpm_store", "git"]) {
    assert.equal(node(report.nodes, id).status, "ok", id);
  }
  // L0 缺 multica_cli → 未达成
  assert.equal(report.level_achieved, null);
});

test("CLI 在但无 profile：profile actionable，workspaces_root blocked [profile]，level null", async (t) => {
  const home = fixture(t); // 空 home，无 profiles
  const { report } = await buildReadiness({ home, root: WIN_ROOT, localAppData: home }, mkProbes());
  assert.equal(node(report.nodes, "profile").status, "actionable");
  assert.match(node(report.nodes, "profile").fix.join(" "), /login/);
  assert.equal(node(report.nodes, "workspaces_root").status, "blocked");
  assert.deepEqual(node(report.nodes, "workspaces_root").blocked_by, ["profile"]);
  assert.equal(report.level_achieved, null);
});

test("workspaces_root 未统一：actionable；全统一：ok", async (t) => {
  const home = fixture(t);
  mkProfiles(home, { beta: {}, gamma: { workspaces_root: WIN_ROOT } });
  const { report } = await buildReadiness({ home, root: WIN_ROOT, localAppData: home }, mkProbes());
  const n = node(report.nodes, "workspaces_root");
  assert.equal(n.status, "actionable");
  assert.match(n.detail, /1\/2 个 profile 未统一/);
});

test("config.json 非法 JSON：workspaces_root 降级 unknown 不崩首屏（红线 5）", async (t) => {
  const home = fixture(t);
  const pdir = path.join(home, ".multica", "profiles", "beta");
  mkdirSync(pdir, { recursive: true });
  writeFileSync(path.join(pdir, "config.json"), "{not json", "utf-8");
  const { report } = await buildReadiness({ home, root: WIN_ROOT, localAppData: home }, mkProbes());
  assert.equal(node(report.nodes, "workspaces_root").status, "unknown");
});

test("pnpm 版本不符：actionable，fix 是 corepack 钉 12.5.1；store 已钉死不受影响", async (t) => {
  const { opts } = mkOpts(t);
  const wrongVersion: PnpmProbe = async (args) => {
    if (args[0] === "--version") return { ok: true, status: 0, stdout: "12.4.0\n", stderr: "" };
    return pnpmOkProbe(args);
  };
  const { report } = await buildReadiness(opts, mkProbes({ pnpm: wrongVersion }));
  const n = node(report.nodes, "pnpm");
  assert.equal(n.status, "actionable");
  assert.match(n.detail, /12\.4\.0 ≠ 钉版 12\.5\.1/);
  assert.match(n.fix.join(" "), /corepack prepare pnpm@12\.5\.1 --activate/);
  assert.equal(node(report.nodes, "pnpm_store").status, "ok");
});

test("pnpm 不可用 + registry 未就绪：pnpm blocked 等 npm_registry（DAG 边：prepare 要下载）", async (t) => {
  const { opts } = mkOpts(t);
  const probes = mkProbes({
    cmd: { ...ALL_TOOLS_OK, "npm config get registry": "https://registry.npmjs.org/" },
    ping: false,
    pnpm: pnpmMissingProbe,
  });
  const { report } = await buildReadiness(opts, probes);
  assert.equal(node(report.nodes, "npm_registry").status, "actionable");
  const pnpm = node(report.nodes, "pnpm");
  assert.equal(pnpm.status, "blocked");
  assert.ok(pnpm.blocked_by!.includes("npm_registry"));
});

test("pnpm 不可用 + registry 就绪：pnpm actionable（corepack enable+prepare 一把办）", async (t) => {
  const { opts } = mkOpts(t);
  const { report } = await buildReadiness(opts, mkProbes({ pnpm: pnpmMissingProbe }));
  assert.equal(node(report.nodes, "pnpm").status, "actionable");
  assert.equal(node(report.nodes, "pnpm_store").status, "blocked");
});

test("store 未显式钉死：pnpm_store actionable，fix 是 config set store-dir", async (t) => {
  const { opts } = mkOpts(t);
  const unpinned: PnpmProbe = async (args) => {
    if (args[0] === "config" && args[1] === "get" && args[2] === "store-dir")
      return { ok: true, status: 0, stdout: "undefined\n", stderr: "" };
    return pnpmOkProbe(args);
  };
  const { report } = await buildReadiness(opts, mkProbes({ pnpm: unpinned }));
  const n = node(report.nodes, "pnpm_store");
  assert.equal(n.status, "actionable");
  assert.match(n.detail, /未钉死/);
  assert.match(n.fix.join(" "), /pnpm config set store-dir D:\\\.pnpm-store/);
});

test("PAT 缺失：tfs_pat manual，最高达成 L1", async (t) => {
  const { opts } = mkOpts(t);
  const { report } = await buildReadiness(opts, mkProbes({ pat: false }));
  assert.equal(node(report.nodes, "tfs_pat").status, "manual");
  assert.equal(report.level_achieved, "L1");
});

test("unknown 降级：npm config 探测失败 → npm_registry unknown，不计缺口、不连锁阻塞 pnpm", async (t) => {
  const { opts } = mkOpts(t);
  const probes = mkProbes({ cmd: { ...ALL_TOOLS_OK, "npm config get registry": "fail" } });
  const { report } = await buildReadiness(opts, probes);
  assert.equal(node(report.nodes, "npm_registry").status, "unknown");
  // unknown 不算未满足（红线 5）：readinessGaps 不含它；pnpm 已钉版故仍 ok
  assert.ok(!readinessGaps(report).some((g) => g.startsWith("npm_registry")));
  assert.equal(node(report.nodes, "pnpm").status, "ok");
  // 但 L1 要求全 ok → unknown 使 L1 不可宣称，落到 L0
  assert.equal(report.level_achieved, "L0");
});

test("readinessGaps：actionable/manual/blocked 全计入，unknown 不计", async (t) => {
  const home = fixture(t); // 无 profile → profile actionable + workspaces_root blocked
  const probes = mkProbes({
    cmd: { ...ALL_TOOLS_OK, "node --version": "fail", "npm config get registry": "fail", "corepack --version": "fail" },
    pnpm: pnpmMissingProbe, // node 缺失的现实 stub：pnpm 必不可用（pnpm 跑在 node 上）
    pat: false,
  });
  const { report } = await buildReadiness({ home, root: WIN_ROOT, localAppData: home }, probes);
  const gaps = readinessGaps(report);
  for (const id of ["profile", "workspaces_root", "node", "npm_registry", "corepack", "pnpm", "pnpm_store", "tfs_pat"]) {
    assert.ok(gaps.some((g) => g.startsWith(`${id}:`)), `缺口应含 ${id}`);
  }
  assert.equal(gaps.length, 8); // multica_cli/git ok 不在列
});

test("levelAchieved：累计制——L1 节点未全 ok 时最高 L0", () => {
  const mk = (id: string, level: "L0" | "L1" | "L2", status: ReadyNode["status"]): ReadyNode =>
    ({ id, chain: "multica", level, status, detail: "", fix: [], depends_on: [] });
  assert.equal(levelAchieved([mk("a", "L0", "ok"), mk("b", "L1", "ok"), mk("c", "L2", "ok")]), "L2");
  assert.equal(levelAchieved([mk("a", "L0", "ok"), mk("b", "L1", "ok"), mk("c", "L2", "manual")]), "L1");
  assert.equal(levelAchieved([mk("a", "L0", "ok"), mk("b", "L1", "blocked"), mk("c", "L2", "ok")]), "L0");
  assert.equal(levelAchieved([mk("a", "L0", "manual"), mk("b", "L1", "ok"), mk("c", "L2", "ok")]), null);
});

test("--registry 覆盖期望值：以覆盖值判定四象限", async (t) => {
  const { opts } = mkOpts(t, { registry: "https://registry.npmmirror.com/" });
  const probes = mkProbes({ cmd: { ...ALL_TOOLS_OK, "npm config get registry": "https://registry.npmmirror.com/" } });
  const { report, context } = await buildReadiness(opts, probes);
  assert.equal(node(report.nodes, "npm_registry").status, "ok");
  assert.equal(context.registry_expected, "https://registry.npmmirror.com/");
});

// ── node 固定布局候选链（方案 §4.2 等待原语复探测技术点，Drop 2）─────────

test("nodeInstallCandidates：win32 三候选（ProgramFiles MSI/nvm4w/fnm），posix 空表", () => {
  const win = nodeInstallCandidates("win32", { ProgramFiles: "D:\\PF", LOCALAPPDATA: "D:\\LAD" });
  assert.deepEqual(win, [
    path.join("D:\\PF", "nodejs", "node.exe"),
    "C:\\nvm4w\\nodejs\\node.exe",
    path.join("D:\\LAD", "fnm", "aliases", "default", "node.exe"),
  ]);
  // 无 LOCALAPPDATA 时 fnm 候选缺席但不崩
  assert.deepEqual(nodeInstallCandidates("win32", { ProgramFiles: "D:\\PF" }), [
    path.join("D:\\PF", "nodejs", "node.exe"),
    "C:\\nvm4w\\nodejs\\node.exe",
  ]);
  assert.deepEqual(nodeInstallCandidates("linux", {}), []);
});

test("resolveNodeInstall：PATH 优先；PATH 落空候选位逐位实测（existsSync+--version）", async (t) => {
  const home = fixture(t);
  const fakeNode = path.join(home, "nodejs", "node.exe");
  mkdirSync(path.dirname(fakeNode), { recursive: true });
  writeFileSync(fakeNode, "fake", "utf-8");
  const env = { ProgramFiles: home };
  const envNoCand = { ProgramFiles: path.join(home, "empty") };

  // PATH 命中 → 不碰候选位
  const onPath: CmdProbe = async (cmd) =>
    cmd === "node" ? { ok: true, status: 0, stdout: "v24.14.1\n", stderr: "" } : { ok: false, status: null, stdout: "", stderr: "" };
  const r1 = await resolveNodeInstall(onPath, "win32", envNoCand);
  assert.deepEqual(r1, { cmd: "node", dir: null, source: "path", version: "v24.14.1" });

  // PATH 落空 + 候选位文件存在且 --version 通过 → candidate，dir=安装根
  const candProbe: CmdProbe = async (cmd) =>
    cmd === fakeNode ? { ok: true, status: 0, stdout: "v22.13.0\n", stderr: "" } : { ok: false, status: null, stdout: "", stderr: "" };
  const r2 = await resolveNodeInstall(candProbe, "win32", env);
  assert.deepEqual(r2, { cmd: fakeNode, dir: path.dirname(fakeNode), source: "candidate", version: "v22.13.0" });

  // 候选位文件存在但 --version 失败（坏文件占坑）→ 全落空 null
  const broken: CmdProbe = async () => ({ ok: false, status: null, stdout: "", stderr: "" });
  assert.equal(await resolveNodeInstall(broken, "win32", env), null);

  // posix 无候选位：PATH 落空即 null
  assert.equal(await resolveNodeInstall(broken, "linux", {}), null);
});

test("chainBinary：候选位命中走安装根随附品（.cmd shim），缺文件回落裸名；PATH 安装恒裸名", async (t) => {
  const home = fixture(t);
  const dir = path.join(home, "nodejs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "npm.cmd"), "@echo off\r\n", "utf-8");
  const cand: NodeInstall = { cmd: path.join(dir, "node.exe"), dir, source: "candidate", version: "v22.13.0" };
  // 随附 npm.cmd 存在 → 绝对路径
  assert.equal(chainBinary("npm", cand), path.join(dir, "npm.cmd"));
  // pnpm.cmd 不存在 → 回落裸名（corepack enable 后才出现）
  assert.equal(chainBinary("pnpm", cand), "pnpm");
  // PATH 安装不路由
  const onPath: NodeInstall = { cmd: "node", dir: null, source: "path", version: "v24.14.1" };
  assert.equal(chainBinary("npm", onPath), "npm");
  assert.equal(chainBinary("npm", null), "npm");
});

test("chainEnv：候选位命中前置安装根到 PATH；PATH 安装/空 → undefined（零改动透传）", () => {
  const cand: NodeInstall = { cmd: "D:\\nodejs\\node.exe", dir: "D:\\nodejs", source: "candidate", version: "v22.13.0" };
  const env = chainEnv(cand);
  assert.ok(env);
  assert.ok(env.PATH!.startsWith(`D:\\nodejs${path.delimiter}`));
  assert.equal(chainEnv({ cmd: "node", dir: null, source: "path", version: "v24.14.1" }), undefined);
  assert.equal(chainEnv(null), undefined);
});

test("withNodeInstall：PATH 命中透传 base；候选位命中路由 npm/corepack 探测离开 base.cmd", async (t) => {
  const base = mkProbes();
  const onPath: NodeInstall = { cmd: "node", dir: null, source: "path", version: "v24.14.1" };
  assert.equal(withNodeInstall(base, onPath), base);
  assert.equal(withNodeInstall(base, null), base);

  // 候选位：安装根放一个 npm.cmd 占位文件（exit 1）→ 路由到绝对路径（断言 base.cmd 不被调，
  // 且结果不是 base stub 会返回的 NEXUS——证明确实路由出去）
  const home = fixture(t);
  const dir = path.join(home, "nodejs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "npm.cmd"), "@echo off\r\nexit /b 1\r\n", "utf-8");
  const cand: NodeInstall = { cmd: path.join(dir, "node.exe"), dir, source: "candidate", version: "v22.13.0" };
  let baseCalled = 0;
  const spied: ReadinessProbes = {
    ...base,
    cmd: async (cmd, args) => {
      baseCalled++;
      return base.cmd(cmd, args);
    },
  };
  const routed = withNodeInstall(spied, cand);
  assert.notEqual(routed, spied);
  const r = await routed.cmd("npm", ["config", "get", "registry"]);
  assert.equal(baseCalled, 0); // 走了安装根绝对路径，而非 base
  assert.ok(!r.stdout.includes(NEXUS)); // base stub 会回 NEXUS；路由出去的占位 npm.cmd 不会
});
