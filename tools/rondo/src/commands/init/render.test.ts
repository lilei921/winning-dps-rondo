/**
 * init/render 单元测试：stderr 人类摘要的呈现契约（rondo-init装机收敛方案 §4 表现层）。
 * 纯函数断言关键行/计数/编号，不碰真机。
 */

import test from "node:test";
import assert from "node:assert/strict";
import type { ApplyResult, MachinePlan } from "./machine-checks.js";
import type { ReadinessReport, ReadyNode } from "./readiness.js";
import { countChanges, renderAllReady, renderApply, renderCheck, renderPlan, renderReadiness } from "./render.js";

const ROOT = "D:\\multica_workspace";

function mkPlan(over: Partial<MachinePlan> = {}): MachinePlan {
  return {
    target_root: ROOT,
    profiles: [
      { profile: "ok", config: "/x/ok/config.json", current: ROOT, action: "already" },
      { profile: "gap", config: "/x/gap/config.json", current: null, action: "create" },
    ],
    pnpm: {
      available: true,
      version: "12.5.1",
      pinned: "12.5.1",
      version_ok: true,
      store_path: "D:\\.pnpm-store\\v11",
      store_volume: "D:",
      root_volume: "D:",
      same_volume: true,
      store_dir_explicit: true,
      action: "already",
    },
    daemon_stale: [],
    ...over,
  };
}

test("countChanges：profile 待写 + store 待钉死各计 1；版本不符不计", () => {
  assert.equal(countChanges(mkPlan()), 1); // 仅 gap profile
  const p = mkPlan();
  p.pnpm = { ...p.pnpm, action: "migrate", desired_store: "D:\\.pnpm-store", store_dir_explicit: false };
  assert.equal(countChanges(p), 2);
  p.pnpm = { ...p.pnpm, version: "9.0.0", version_ok: false, fix_commands: ["corepack enable"] };
  assert.equal(countChanges(p), 2); // 版本不代跑，不加计数
});

test("renderPlan：变更清单含 旧值→新值、钉死命令、总数与下一步", () => {
  const p = mkPlan();
  p.pnpm = { ...p.pnpm, action: "migrate", desired_store: "D:\\.pnpm-store", store_dir_explicit: false, store_path: "C:\\Users\\x\\store\\v11" };
  const out = renderPlan(p);
  assert.match(out, /未做任何变更/);
  assert.match(out, /✓ ok\s+已就绪/);
  assert.match(out, /→ gap\s+（未配置）\s*→\s*D:\\multica_workspace/);
  assert.match(out, /store-dir 未钉死/);
  assert.match(out, /将执行：pnpm config set store-dir D:\\\.pnpm-store/);
  assert.match(out, /共 2 项变更。确认后执行：rondo init --yes/);
});

test("renderPlan：全就绪时无变更文案", () => {
  const p = mkPlan();
  p.profiles = p.profiles.map((r) => ({ ...r, current: ROOT, action: "already" as const }));
  const out = renderPlan(p);
  assert.match(out, /全部就绪，无需变更/);
  assert.doesNotMatch(out, /共 \d+ 项变更/);
});

test("renderApply：变更行含旧值→新值；手动步骤编号连续", () => {
  const p = mkPlan();
  p.pnpm = { ...p.pnpm, action: "migrate", desired_store: "D:\\.pnpm-store", version: "9.0.0", version_ok: false, fix_commands: ["corepack enable", "corepack prepare pnpm@12.5.1 --activate"] };
  const applied: ApplyResult = {
    changed_profiles: ["gap"],
    skipped_profiles: ["ok"],
    store_migrated: true,
    store_path: "D:\\.pnpm-store\\v11",
    restart_daemon_hint: ["multica --profile gap daemon restart"],
  };
  const out = renderApply(p, applied, [{ profile: "gap", state: "skipped_running" }]);
  assert.match(out, /执行完成/);
  assert.match(out, /✓ gap\s+workspaces_root: （未配置）\s*→\s*D:\\multica_workspace/);
  assert.match(out, /✓ pnpm store-dir → D:\\\.pnpm-store/);
  assert.match(out, /1\. 重启未生效的 daemon/);
  assert.match(out, /2\. ⚠ pnpm 9\.0\.0 ≠ 钉版 12\.5\.1/);
  assert.match(out, /3\. 复验：rondo init --check/);
});

test("renderApply：daemon 重启结果四态渲染", () => {
  const p = mkPlan();
  const applied: ApplyResult = { changed_profiles: ["gap"], skipped_profiles: ["ok"], store_migrated: false, restart_daemon_hint: ["multica --profile gap daemon restart"] };
  // restarted / not_running → 不再出现手动重启步骤
  let out = renderApply(p, applied, [{ profile: "gap", state: "restarted" }]);
  assert.match(out, /✓ gap 已重启生效/);
  assert.doesNotMatch(out, /重启未生效的 daemon/);
  out = renderApply(p, applied, [{ profile: "gap", state: "not_running" }]);
  assert.match(out, /✓ gap 未在运行，下次启动自动生效/);
  assert.doesNotMatch(out, /接下来请手动完成/);
  // skipped / failed → 手动步骤带命令
  out = renderApply(p, applied, [{ profile: "gap", state: "skipped_running" }]);
  assert.match(out, /→ gap 在运行未重启：multica --profile gap daemon restart/);
  out = renderApply(p, applied, [{ profile: "gap", state: "failed", detail: "boom" }]);
  assert.match(out, /✗ gap 重启失败：boom/);
  assert.match(out, /1\. 重启未生效的 daemon/);
});

test("renderApply：零变更 → 已就绪文案；无手动步骤时单行复验", () => {
  const p = mkPlan();
  const applied: ApplyResult = { changed_profiles: [], skipped_profiles: ["ok", "gap"], store_migrated: false, restart_daemon_hint: [] };
  assert.match(renderApply(p, applied), /全部已就绪，未做任何变更/);

  const onlyStore: ApplyResult = { ...applied, store_migrated: true, store_path: "D:\\.pnpm-store\\v11" };
  const p2 = mkPlan();
  p2.pnpm = { ...p2.pnpm, action: "migrate", desired_store: "D:\\.pnpm-store" };
  const out = renderApply(p2, onlyStore);
  assert.match(out, /复验：rondo init --check/);
  assert.doesNotMatch(out, /接下来请手动完成/);
});

test("renderPlan/renderCheck：staleness 忠告段（不计变更数与缺口）", () => {
  const p = mkPlan({
    daemon_stale: [
      {
        profile: "ok",
        pid: 20260,
        config_mtime: "2026-11-21T13:44:00.000Z",
        daemon_started: "2026-11-21T13:39:00.000Z",
      },
    ],
  });
  const planOut = renderPlan(p);
  assert.match(planOut, /⚠ daemon 在跑但配置未生效/);
  assert.match(planOut, /→ ok（PID 20260；daemon 启动 \d{2}-\d{2} \d{2}:\d{2}，配置变更 \d{2}-\d{2} \d{2}:\d{2}）/);
  assert.match(planOut, /重启生效：multica --profile ok daemon restart/);
  // 忠告不计入变更计数与缺口
  assert.match(planOut, /共 1 项变更。确认后执行：rondo init --yes/);
  const checkOut = renderCheck(p, []);
  assert.match(checkOut, /体检通过/);
  assert.match(checkOut, /⚠ daemon 在跑但配置未生效/);
});

test("renderCheck：PASS/FAIL 两态", () => {
  const p = mkPlan();
  assert.match(renderCheck(p, []), /体检通过：workspaces_root（2 个 profile）/);
  const out = renderCheck(p, ["profile gap workspaces_root=（未配置）≠ D:\\multica_workspace", "pnpm store-dir 未显式配置"]);
  assert.match(out, /体检发现 2 项缺口/);
  assert.match(out, /✗ profile gap/);
  assert.match(out, /✗ pnpm store-dir/);
  assert.match(out, /修复：rondo init --yes/);
});

// ── 就绪度首屏（全链引导方案 §4）─────────────────────────────────

function mkNode(id: string, chain: ReadyNode["chain"], level: ReadyNode["level"], status: ReadyNode["status"], over: Partial<ReadyNode> = {}): ReadyNode {
  return { id, chain, level, status, detail: `${id} 详情`, fix: [], depends_on: [], ...over };
}

test("renderReadiness：三链分组 + 五态符号 + 标签 + fix 行 + 级别与可代办数", () => {
  const report: ReadinessReport = {
    nodes: [
      mkNode("multica_cli", "multica", "L0", "ok", { detail: "0.10.0（独立安装位）" }),
      mkNode("profile", "multica", "L0", "actionable", { detail: "未 login 任何环境", fix: ["multica setup", "multica --profile <name> login"], depends_on: ["multica_cli"] }),
      mkNode("workspaces_root", "multica", "L0", "blocked", { detail: "未探测（等 login）", depends_on: ["profile"], blocked_by: ["profile"] }),
      mkNode("node", "node_pnpm", "L1", "ok", { detail: "v24.14.1" }),
      mkNode("npm_registry", "node_pnpm", "L1", "actionable", { detail: "未配 Nexus（现为 https://registry.npmjs.org/，不可达）", fix: ["npm config set registry http://172.16.9.57:8081/repository/npm-group/"] }),
      mkNode("pnpm", "node_pnpm", "L1", "blocked", { detail: "未就绪", depends_on: ["corepack", "npm_registry"], blocked_by: ["npm_registry"] }),
      mkNode("tfs_pat", "external", "L2", "manual", { detail: "未配置（TFS 回写需要）", fix: ["TFS 申请 PAT（值不显示）"] }),
      mkNode("git", "external", "L0", "unknown", { detail: "git --version 探测失败" }),
    ],
    level_achieved: null,
    actionable_count: 2,
  };
  const out = renderReadiness(report);
  assert.match(out, /环境就绪度（探测完成，未做任何变更）/);
  assert.match(out, /\[multica 链\]/);
  assert.match(out, /\[node\/pnpm 链\]/);
  assert.match(out, /\[外挂\]/);
  assert.match(out, /✓ 0\.10\.0（独立安装位）/);
  assert.match(out, /✗ 未 login 任何环境\s+\[可代办·需浏览器\]/);
  assert.match(out, /→ multica setup/);
  assert.match(out, /◌ 未探测（等 login）\s+\[等 profile\]/);
  assert.match(out, /✗ 未配 Nexus（现为 https:\/\/registry\.npmjs\.org\/，不可达）\s+\[可代办\]/);
  assert.match(out, /◌ 未就绪\s+\[等 npm_registry\]/);
  assert.match(out, /○ 未配置（TFS 回写需要）\s+\[只能人工\]/);
  assert.match(out, /？ git --version 探测失败\s+\[探测失败\]/);
  assert.match(out, /就绪级别：未达成 L0/);
  assert.match(out, /L0 能跑（CLI\+login\+root\+git）/);
  assert.match(out, /可代办 2 项/);
});

test("renderReadiness：达成级别行（L1 已达成）——结果行不重复级别定义（括注只在未达成说明行）", () => {
  const report: ReadinessReport = {
    nodes: [mkNode("git", "external", "L0", "ok")],
    level_achieved: "L1",
    actionable_count: 0,
  };
  const out = renderReadiness(report);
  assert.match(out, /就绪级别：L1 能构建 已达成/);
  assert.doesNotMatch(out, /可代办/);
  assert.doesNotMatch(out, /就绪级别：.*（\+node/);
});

test("renderAllReady：零变更一行结论；有 staleness 时忠告段仍带出", () => {
  const p = mkPlan();
  p.profiles = p.profiles.map((r) => ({ ...r, current: ROOT, action: "already" as const }));
  let out = renderAllReady(p);
  assert.match(out, /全部就绪，无需变更。体检：rondo init --check/);
  assert.doesNotMatch(out, /装机配置计划/);
  assert.doesNotMatch(out, /⚠ daemon/);

  const p2 = mkPlan({
    daemon_stale: [{ profile: "beta", pid: 1234, config_mtime: "2026-11-22T02:00:00.000Z", daemon_started: "2026-11-22T01:00:00.000Z" }],
  });
  out = renderAllReady(p2);
  assert.match(out, /全部就绪，无需变更/);
  assert.match(out, /⚠ daemon 在跑但配置未生效/);
  assert.match(out, /beta（PID 1234/);
});
