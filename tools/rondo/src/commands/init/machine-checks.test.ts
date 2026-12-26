/**
 * init/machine-checks 单元测试（rondo-init装机收敛方案 §7.2）。
 * profiles/config 用临时目录 fixture；pnpm 探测全走注入 stub，不碰真机环境。
 */

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MachineSetupError,
  PINNED_PNPM_VERSION,
  applyPlan,
  buildPnpmPlan,
  buildPlan,
  buildRootPlan,
  checkRoot,
  daemonPid,
  defaultRoot,
  desiredStore,
  detectStaleDaemons,
  evaluateGaps,
  isProcessAlive,
  listProfiles,
  loadConfig,
  multicaCliCandidates,
  preflight,
  resolveMulticaCli,
  volumeOf,
  type MachinePlan,
  type MulticaProbe,
  type PnpmProbe,
} from "./machine-checks.js";

function fixture(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "rondo-init-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mkProfiles(home: string, defs: Record<string, Record<string, unknown> | null>): string {
  const dir = path.join(home, ".multica", "profiles");
  for (const [name, cfg] of Object.entries(defs)) {
    const pdir = path.join(dir, name);
    mkdirSync(pdir, { recursive: true });
    if (cfg !== null) writeFileSync(path.join(pdir, "config.json"), JSON.stringify(cfg), "utf-8");
  }
  return dir;
}

const okProbe = (version: string, store: string, storeDir?: string): PnpmProbe => async (args) => {
  if (args[0] === "--version") return { ok: true, status: 0, stdout: version + "\n", stderr: "" };
  if (args[0] === "store" && args[1] === "path") return { ok: true, status: 0, stdout: store + "\n", stderr: "" };
  if (args[0] === "config" && args[1] === "get" && args[2] === "store-dir")
    return { ok: true, status: 0, stdout: (storeDir ?? "undefined") + "\n", stderr: "" };
  if (args[0] === "config") return { ok: true, status: 0, stdout: "", stderr: "" };
  return { ok: false, status: 1, stdout: "", stderr: "unexpected" };
};

const WIN_ROOT = "D:\\multica_workspace";
const WIN_STORE = "D:\\.pnpm-store\\v11";

test("defaultRoot：win32 有 D 盘用 D，无 D 用 C；posix 用 home 下", () => {
  if (process.platform === "win32") {
    assert.match(defaultRoot("win32"), /^[DC]:\\multica_(workspace|ws)$/);
  }
  assert.match(defaultRoot("linux"), /multica_workspace$/);
});

test("checkRoot：超长/相对路径/不存在盘符均拒绝", () => {
  assert.throws(() => checkRoot("x".repeat(61), "linux"), MachineSetupError);
  assert.throws(() => checkRoot("relative\\path", "win32"), MachineSetupError);
  if (process.platform === "win32") {
    assert.throws(() => checkRoot("Z:\\multica_workspace", "win32"), /目标盘不存在/);
    checkRoot("C:\\multica_ws", "win32"); // 不抛
  }
  checkRoot("/data/multica_workspace", "linux");
});

test("listProfiles：目录缺失/指定不存在报错；only 过滤", (t) => {
  const home = fixture(t);
  assert.throws(() => listProfiles(path.join(home, ".multica", "profiles")), MachineSetupError);
  mkProfiles(home, { b: {}, a: {} });
  const dir = path.join(home, ".multica", "profiles");
  assert.deepEqual(listProfiles(dir).map((p) => p.name), ["a", "b"]);
  assert.deepEqual(listProfiles(dir, "b").map((p) => p.name), ["b"]);
  assert.throws(() => listProfiles(dir, "nope"), /profile 不存在：nope（现有：a, b）/);
});

test("loadConfig：非法 JSON / 顶层数组不碰", (t) => {
  const home = fixture(t);
  const bad = path.join(home, "bad.json");
  writeFileSync(bad, "{not json", "utf-8");
  assert.throws(() => loadConfig(bad), /不是合法 JSON/);
  const arr = path.join(home, "arr.json");
  writeFileSync(arr, "[]", "utf-8");
  assert.throws(() => loadConfig(arr), /顶层非对象/);
  assert.deepEqual(loadConfig(path.join(home, "missing.json")), {});
});

test("buildRootPlan：already/set/create 三态 + current 回读", (t) => {
  const home = fixture(t);
  const dir = mkProfiles(home, {
    keep: { workspaces_root: WIN_ROOT },
    change: { workspaces_root: "C:\\old", other_key: 1 },
    fresh: null,
  });
  const rows = buildRootPlan(listProfiles(dir), WIN_ROOT);
  const byName = new Map(rows.map((r) => [r.profile, r]));
  assert.equal(byName.get("keep")!.action, "already");
  assert.equal(byName.get("change")!.action, "set");
  assert.equal(byName.get("change")!.current, "C:\\old");
  assert.equal(byName.get("fresh")!.action, "create");
  assert.equal(byName.get("fresh")!.current, null);
});

test("buildPnpmPlan：版本/store 各形态", async () => {
  // 钉版一致 + 显式 store-dir 同卷 → already
  let plan = await buildPnpmPlan(WIN_ROOT, okProbe(PINNED_PNPM_VERSION, WIN_STORE, "D:\\.pnpm-store"));
  assert.deepEqual(
    { available: plan.available, version_ok: plan.version_ok, same_volume: plan.same_volume, action: plan.action, store_dir_explicit: plan.store_dir_explicit },
    { available: true, version_ok: true, same_volume: true, action: "already", store_dir_explicit: true },
  );
  assert.equal(plan.desired_store, undefined);
  assert.equal(plan.fix_commands, undefined);

  // 版本不符 → fix_commands；显式跨卷 → migrate + desired_store
  plan = await buildPnpmPlan(WIN_ROOT, okProbe("9.15.0", "C:\\Users\\x\\AppData\\Local\\pnpm-store", "C:\\custom-store"));
  assert.equal(plan.version_ok, false);
  assert.equal(plan.same_volume, false);
  assert.equal(plan.store_dir_explicit, true);
  assert.equal(plan.action, "migrate");
  assert.equal(plan.desired_store, desiredStore(WIN_ROOT, "win32"));
  assert.deepEqual(plan.fix_commands, ["corepack enable", `corepack prepare pnpm@${PINNED_PNPM_VERSION} --activate`]);

  // store-dir 未显式配置（"undefined"）→ 即使当前 cwd 下碰巧同卷也算缺口（钉死）
  plan = await buildPnpmPlan(WIN_ROOT, okProbe(PINNED_PNPM_VERSION, WIN_STORE));
  assert.equal(plan.store_dir_explicit, false);
  assert.equal(plan.same_volume, true); // 碰巧同卷，但不可依赖
  assert.equal(plan.action, "migrate");
  assert.equal(plan.desired_store, desiredStore(WIN_ROOT, "win32"));

  // pnpm 不可用
  plan = await buildPnpmPlan(WIN_ROOT, async () => ({ ok: false, status: null, stdout: "", stderr: "spawn fail" }));
  assert.equal(plan.available, false);
  assert.ok(plan.fix_commands);

  // store path 查询失败
  plan = await buildPnpmPlan(WIN_ROOT, async (args) =>
    args[0] === "--version"
      ? { ok: true, status: 0, stdout: PINNED_PNPM_VERSION, stderr: "" }
      : { ok: true, status: 1, stdout: "", stderr: "boom" });
  assert.equal(plan.available, true);
  assert.match(plan.note ?? "", /store path 查询失败/);
});

test("buildPnpmPlan：三探测并发执行（冷启动 pnpm 是首屏最大延时源）", async () => {
  // 每个 stub 探测延时 60ms：串行需 ≥180ms，并发墙钟应 <150ms（留调度余量），
  // 且三探测同时在飞（maxConcurrent==3）。
  let concurrent = 0;
  let maxConcurrent = 0;
  const probe: PnpmProbe = async (args) => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise((r) => setTimeout(r, 60));
    concurrent -= 1;
    if (args[0] === "--version") return { ok: true, status: 0, stdout: PINNED_PNPM_VERSION + "\n", stderr: "" };
    if (args[0] === "store") return { ok: true, status: 0, stdout: "D:\\.pnpm-store\\v11\n", stderr: "" };
    return { ok: true, status: 0, stdout: "D:\\.pnpm-store\n", stderr: "" };
  };
  const t0 = Date.now();
  const plan = await buildPnpmPlan(WIN_ROOT, probe);
  const elapsed = Date.now() - t0;
  assert.equal(plan.action, "already");
  assert.equal(maxConcurrent, 3);
  assert.ok(elapsed < 150, `elapsed=${elapsed}ms 超过并发预期`);
});

test("applyPlan：写入保留其余键 + 幂等跳过 + store 迁移回读核对", async (t) => {
  const home = fixture(t);
  const dir = mkProfiles(home, {
    keep: { workspaces_root: WIN_ROOT },
    change: { workspaces_root: "C:\\old", other_key: { nested: true } },
  });
  const plan: MachinePlan = {
    target_root: WIN_ROOT,
    profiles: buildRootPlan(listProfiles(dir), WIN_ROOT),
    pnpm: {
      available: true, version: PINNED_PNPM_VERSION, pinned: PINNED_PNPM_VERSION,
      version_ok: true, store_path: "C:\\old-store", same_volume: false,
      action: "migrate", desired_store: "D:\\.pnpm-store",
    },
    daemon_stale: [],
  };
  const probe = okProbe(PINNED_PNPM_VERSION, "D:\\.pnpm-store\\v11");
  const applied = await applyPlan(plan, probe);
  assert.deepEqual(applied.changed_profiles, ["change"]);
  assert.deepEqual(applied.skipped_profiles, ["keep"]);
  assert.equal(applied.store_migrated, true);
  assert.deepEqual(applied.restart_daemon_hint, ["multica --profile change daemon restart"]);
  // 其余键保留
  const cfg = JSON.parse(readFileSync(path.join(dir, "change", "config.json"), "utf-8"));
  assert.deepEqual(cfg.other_key, { nested: true });
  assert.equal(cfg.workspaces_root, WIN_ROOT);

  // store 回读核对失败 → 抛错
  const badProbe: PnpmProbe = async (args) =>
    args[0] === "store" && args[1] === "path"
      ? { ok: true, status: 0, stdout: "C:\\still-old\n", stderr: "" }
      : { ok: true, status: 0, stdout: "", stderr: "" };
  await assert.rejects(() => applyPlan(plan, badProbe), /store-dir 回读核对失败/);
});

test("buildPlan 端到端（stub probe）+ evaluateGaps 缺口清单", async (t) => {
  const home = fixture(t);
  const effRoot = process.platform === "win32" ? WIN_ROOT : "/data/multica_workspace";
  mkProfiles(home, { a: { workspaces_root: "C:\\old" }, b: { workspaces_root: effRoot } });
  const plan = await buildPlan({ root: effRoot, home, probe: okProbe("9.0.0", "C:\\store") });
  assert.equal(plan.target_root, effRoot);
  assert.equal(plan.profiles.length, 2);
  const gaps = evaluateGaps(plan);
  assert.ok(gaps.some((g) => g.includes("profile a")), gaps.join());
  assert.ok(gaps.some((g) => g.includes("≠ 钉版")), gaps.join());
  if (process.platform === "win32") assert.ok(gaps.some((g) => g.includes("未显式配置")), gaps.join());
});

test("detectStaleDaemons：config 新于 daemon 启动才命中；死 pid/较新 pid 文件/无 pid 文件都不算", (t) => {
  const home = fixture(t);
  const dir = mkProfiles(home, {
    stale: { workspaces_root: WIN_ROOT },
    fresh: { workspaces_root: WIN_ROOT },
    dead: { workspaces_root: WIN_ROOT },
    nopid: { workspaces_root: WIN_ROOT },
  });
  const t0 = new Date("2026-11-21T21:39:00");
  const t1 = new Date("2026-11-21T21:44:00");
  const stamp = (p: string, at: Date) => utimesSync(p, at, at);
  // stale：活 pid（本进程），pid 文件早于 config（daemon 启动后配置被改）
  writeFileSync(path.join(dir, "stale", "daemon.pid"), String(process.pid), "utf-8");
  stamp(path.join(dir, "stale", "daemon.pid"), t0);
  stamp(path.join(dir, "stale", "config.json"), t1);
  // fresh：活 pid，pid 文件晚于 config（daemon 启动后配置未动）
  writeFileSync(path.join(dir, "fresh", "daemon.pid"), String(process.pid), "utf-8");
  stamp(path.join(dir, "fresh", "config.json"), t0);
  stamp(path.join(dir, "fresh", "daemon.pid"), t1);
  // dead：必不存活的 pid（远超常规上限，同 isProcessAlive 用例约定）
  writeFileSync(path.join(dir, "dead", "daemon.pid"), String(2 ** 22), "utf-8");
  stamp(path.join(dir, "dead", "daemon.pid"), t0);
  stamp(path.join(dir, "dead", "config.json"), t1);
  // nopid：无 daemon.pid

  const rows = detectStaleDaemons(listProfiles(dir));
  assert.deepEqual(rows.map((r) => r.profile), ["stale"]);
  assert.equal(rows[0]!.pid, process.pid);
  assert.equal(rows[0]!.daemon_started, t0.toISOString());
  assert.equal(rows[0]!.config_mtime, t1.toISOString());
});

test("buildPlan 挂载 daemon_stale：无 daemon.pid 时为空数组", async (t) => {
  const home = fixture(t);
  const effRoot = process.platform === "win32" ? WIN_ROOT : "/data/multica_workspace";
  mkProfiles(home, { a: { workspaces_root: effRoot } });
  const plan = await buildPlan({ root: effRoot, home, probe: okProbe(PINNED_PNPM_VERSION, WIN_STORE, WIN_STORE) });
  assert.deepEqual(plan.daemon_stale, []);
});

test("钉版常量与仓内 templates/package-manager.txt 一致（防漂移）", () => {
  // 编译后位置 dist/commands/init/ → 仓根 multica_pro 需上 6 级；不存在（npm 包/exe 形态）则跳过
  const candidates = [
    "../../../../../../templates/package-manager.txt",
    "../../../../../templates/package-manager.txt",
  ];
  const hit = candidates
    .map((rel) => fileURLToPath(new URL(rel, import.meta.url)))
    .find((p) => existsSync(p));
  if (!hit) {
    return; // 分发形态读不到仓文件，跳过
  }
  const pinned = readFileSync(hit, "utf-8").trim().replace(/^pnpm@/, "");
  assert.equal(PINNED_PNPM_VERSION, pinned, `钉版漂移：rondo 内嵌 ${PINNED_PNPM_VERSION} ≠ ${hit} 的 ${pinned}`);
});

test("volumeOf：win32 盘符大写化，posix 恒 /", () => {
  assert.equal(volumeOf("d:\\x", "win32"), "D:");
  assert.equal(volumeOf("C:\\y", "win32"), "C:");
  assert.equal(volumeOf("/any/path", "linux"), "/");
});

test("daemonPid / isProcessAlive：pid 文件解析与进程探活", (t) => {
  const home = fixture(t);
  assert.equal(daemonPid(home), null); // 无文件
  writeFileSync(path.join(home, "daemon.pid"), "not-a-number", "utf-8");
  assert.equal(daemonPid(home), null); // 非法内容
  writeFileSync(path.join(home, "daemon.pid"), `${process.pid}\n`, "utf-8");
  assert.equal(daemonPid(home), process.pid);
  assert.equal(isProcessAlive(process.pid), true); // 本进程恒活
  assert.equal(isProcessAlive(2 ** 22), false); // 远超常规 pid 上限，必不存活
});

/** multica 探测 stub：goodCmds 内的 cmd 才对 --version 返回成功（值为版本 stdout）。 */
const mcProbe = (goodCmds: Record<string, string>): MulticaProbe => async (cmd, args) =>
  args[0] === "--version" && cmd in goodCmds
    ? { ok: true, status: 0, stdout: goodCmds[cmd] + "\n" }
    : { ok: false, status: null, stdout: "" };

test("multicaCliCandidates：win32 独立位+内嵌位顺序，posix 仅独立位", () => {
  const win = multicaCliCandidates("C:\\Users\\x", "win32", "C:\\Users\\x\\AppData\\Local");
  assert.equal(win.length, 2);
  assert.equal(win[0]!.source, "user_bin");
  assert.equal(win[0]!.cmd, path.join("C:\\Users\\x", ".multica", "bin", "multica.exe"));
  assert.equal(win[1]!.source, "client_bundled");
  assert.match(win[1]!.cmd, /@multicadesktop[/\\]resources[/\\]app\.asar\.unpacked[/\\]resources[/\\]bin[/\\]multica\.exe$/);
  const posix = multicaCliCandidates("/home/x", "linux");
  assert.equal(posix.length, 1);
  assert.equal(posix[0]!.cmd, path.join("/home/x", ".multica", "bin", "multica"));
});

test("resolveMulticaCli：PATH 命中直接用；版本取首行", async () => {
  const cli = await resolveMulticaCli("C:\\nohome", mcProbe({ multica: "multica 0.10.0 (commit: x)\ngo: go1.27" }), "win32", "C:\\nohome\\lad");
  assert.deepEqual(cli, { cmd: "multica", source: "path", version: "multica 0.10.0 (commit: x)" });
});

test("resolveMulticaCli：PATH 落空 → 独立安装位兜底（文件须存在且 --version 可执行）", async (t) => {
  const home = fixture(t);
  const userBin = path.join(home, ".multica", "bin", "multica.exe");
  // 文件不存在 → 不命中（即使 probe 会说它可用）
  let cli = await resolveMulticaCli(home, mcProbe({ [userBin]: "multica 0.10.0" }), "win32", path.join(home, "lad"));
  assert.equal(cli, null);
  // 文件存在 → 命中 user_bin
  mkdirSync(path.dirname(userBin), { recursive: true });
  writeFileSync(userBin, "fake", "utf-8");
  cli = await resolveMulticaCli(home, mcProbe({ [userBin]: "multica 0.10.0" }), "win32", path.join(home, "lad"));
  assert.deepEqual(cli, { cmd: userBin, source: "user_bin", version: "multica 0.10.0" });
});

test("resolveMulticaCli：独立位坏文件（--version 失败）→ 穿透到客户端内嵌位", async (t) => {
  const home = fixture(t);
  const lad = path.join(home, "lad");
  const userBin = path.join(home, ".multica", "bin", "multica.exe");
  const bundled = path.join(lad, "Programs", "@multicadesktop", "resources", "app.asar.unpacked", "resources", "bin", "multica.exe");
  mkdirSync(path.dirname(userBin), { recursive: true });
  writeFileSync(userBin, "broken", "utf-8"); // 存在但不可执行（probe 失败）
  mkdirSync(path.dirname(bundled), { recursive: true });
  writeFileSync(bundled, "fake", "utf-8");
  const cli = await resolveMulticaCli(home, mcProbe({ [bundled]: "multica 0.9.0" }), "win32", lad);
  assert.deepEqual(cli, { cmd: bundled, source: "client_bundled", version: "multica 0.9.0" });
});

test("preflight：CLI 全落空 + 无 profiles → 仅 multica_missing（去重守卫）+ Desktop 分发指引", async (t) => {
  const home = fixture(t);
  const { gaps, cli } = await preflight(home, mcProbe({}), path.join(home, "lad"));
  assert.equal(cli, null);
  assert.deepEqual(gaps.map((g) => g.kind), ["multica_missing"]);
  assert.match(gaps[0]!.fix.join(), /Desktop 客户端/);
});

test("preflight：兜底位命中 + 无 profiles → no_profile 缺口但 cli 保留（login 引导可用）", async (t) => {
  const home = fixture(t);
  const userBin = path.join(home, ".multica", "bin", "multica.exe");
  mkdirSync(path.dirname(userBin), { recursive: true });
  writeFileSync(userBin, "fake", "utf-8");
  mkdirSync(path.join(home, ".multica", "profiles"), { recursive: true }); // 空 profiles
  const { gaps, cli } = await preflight(home, mcProbe({ [userBin]: "multica 0.10.0" }), path.join(home, "lad"));
  assert.deepEqual(gaps.map((g) => g.kind), ["no_profile"]);
  assert.equal(cli?.source, "user_bin");
});

test("preflight：CLI 在 PATH + profile 存在 → 零缺口", async (t) => {
  const home = fixture(t);
  mkProfiles(home, { alpha: { workspaces_root: "D:\\x" } });
  const { gaps, cli } = await preflight(home, mcProbe({ multica: "multica 0.10.0" }), path.join(home, "lad"));
  assert.deepEqual(gaps, []);
  assert.equal(cli?.source, "path");
});
