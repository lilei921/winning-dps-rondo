/**
 * init/guide 单元测试（rondo-init全链引导方案 §4/§4.2，Drop 2）。
 * 交互原语（confirm/waitKey/log）与动作工厂全注入；探测 stub 读可变 state，
 * 验证 fixpoint 循环、终止护栏（尝试上限/双进询问跳过）、--yes 语义（安全项自动、
 * 人在环项跳过、人工项零等待）、断链跳过、非 TTY 零等待。
 */

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { INTERNAL_NPM_REGISTRY } from "../doctor/expectations.js";
import type { PnpmProbe } from "./machine-checks.js";
import { runGuide, type ActionFactory, type GuideDeps } from "./guide.js";
import type { CmdProbe, ReadinessProbes } from "./readiness.js";

const NEXUS = INTERNAL_NPM_REGISTRY;
const WIN_ROOT = "D:\\multica_workspace";

/** multica 链全就绪的 home fixture：beta profile 已统一 workspaces_root。 */
function mkHome(t: TestContext): string {
  const home = mkdtempSync(path.join(tmpdir(), "rondo-guide-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const pdir = path.join(home, ".multica", "profiles", "beta");
  mkdirSync(pdir, { recursive: true });
  writeFileSync(path.join(pdir, "config.json"), JSON.stringify({ workspaces_root: WIN_ROOT }), "utf-8");
  return home;
}

/** 可变真源：动作执行后翻状态，复探测感知（fixpoint 收敛的模拟）。 */
interface State {
  registry: string; // npm config get registry 的当前值
  registryReachable: boolean;
  gitOk: boolean;
}

function mkCmd(state: State): CmdProbe {
  return async (cmd, args) => {
    const key = `${cmd} ${args.join(" ")}`;
    if (key === "node --version") return { ok: true, status: 0, stdout: "v24.14.1\n", stderr: "" };
    if (key === "git --version") {
      return state.gitOk
        ? { ok: true, status: 0, stdout: "git version 2.51.0\n", stderr: "" }
        : { ok: false, status: null, stdout: "", stderr: "" };
    }
    if (key === "npm config get registry") return { ok: true, status: 0, stdout: state.registry + "\n", stderr: "" };
    if (key === "corepack --version") return { ok: true, status: 0, stdout: "0.34.0\n", stderr: "" };
    return { ok: false, status: null, stdout: "", stderr: "" };
  };
}

const pnpmOk: PnpmProbe = async (args) => {
  if (args[0] === "--version") return { ok: true, status: 0, stdout: "12.5.1\n", stderr: "" };
  if (args[0] === "store" && args[1] === "path") return { ok: true, status: 0, stdout: "D:\\.pnpm-store\\v11\n", stderr: "" };
  if (args[0] === "config" && args[1] === "get" && args[2] === "store-dir") return { ok: true, status: 0, stdout: "D:\\.pnpm-store\n", stderr: "" };
  return { ok: true, status: 0, stdout: "", stderr: "" };
};

function mkProbes(state: State): ReadinessProbes {
  return {
    cli: async () => ({ ok: true, status: 0, stdout: "multica 0.10.0\n" }),
    pnpm: pnpmOk,
    cmd: mkCmd(state),
    ping: async () => state.registryReachable,
    pat: () => true,
  };
}

interface Harness {
  deps: GuideDeps;
  state: State;
  logs: string[];
  confirms: string[];
  waits: string[];
  ran: string[];
}

/** 全 ok 基线（registry 已 Nexus 可达、git 在），动作工厂把 registry 切到 Nexus 并记 ran。 */
function mkHarness(t: TestContext, over: {
  state?: Partial<State>;
  confirmAnswers?: boolean[];
  waitAnswers?: string[];
  tty?: boolean;
  yes?: boolean;
  actionFor?: ActionFactory;
} = {}): Harness {
  const state: State = { registry: NEXUS, registryReachable: true, gitOk: true, ...over.state };
  const logs: string[] = [];
  const confirms: string[] = [];
  const waits: string[] = [];
  const ran: string[] = [];
  const confirmAnswers = [...(over.confirmAnswers ?? [])];
  const waitAnswers = [...(over.waitAnswers ?? [])];
  const actionFor: ActionFactory = over.actionFor ?? ((node) => ({
    label: `fix-${node.id}`,
    run: async () => {
      ran.push(node.id);
      if (node.id === "npm_registry") {
        state.registry = NEXUS;
        state.registryReachable = true; // 切到 Nexus 后 ping 即通（死源是唯一病灶的场景）
      }
      return { ok: true };
    },
  }));
  const deps: GuideDeps = {
    readinessOpts: { home: mkHome(t), root: WIN_ROOT },
    probes: mkProbes(state),
    actionFor,
    confirm: async (q) => {
      confirms.push(q);
      return confirmAnswers.shift() ?? true;
    },
    waitKey: async (q) => {
      waits.push(q);
      return waitAnswers.shift() ?? "";
    },
    log: (l) => logs.push(l),
    tty: over.tty ?? true,
    yes: over.yes ?? false,
  };
  return { deps, state, logs, confirms, waits, ran };
}

test("全 ok：不进任何动作/确认/等待，直接不动点，达成 L2", async (t) => {
  const h = mkHarness(t);
  const r = await runGuide(h.deps);
  assert.equal(r.final.nodes.length, 10);
  assert.equal(r.final.level_achieved, "L2");
  assert.deepEqual(h.ran, []);
  assert.equal(h.confirms.length, 0);
  assert.equal(h.waits.length, 0);
  assert.equal(r.actions.length, 0);
  assert.equal(r.any_failed, false);
});

test("registry actionable + TTY 确认 y：动作执行 → 复探测收敛 → L 级回升", async (t) => {
  const h = mkHarness(t, { state: { registry: "https://registry.npmjs.org/", registryReachable: false }, confirmAnswers: [true] });
  const r = await runGuide(h.deps);
  assert.deepEqual(h.ran, ["npm_registry"]);
  assert.equal(h.confirms.length >= 1, true);
  assert.equal(r.any_failed, false);
  assert.equal(r.actions.length, 1);
  assert.equal(r.actions[0]!.ok, true);
  // 收敛后 registry 节点回 ok
  const reg = r.final.nodes.find((n) => n.id === "npm_registry")!;
  assert.equal(reg.status, "ok");
});

test("TTY 拒绝确认：跳过该项本轮不再拾起，动作未执行", async (t) => {
  const h = mkHarness(t, {
    state: { registry: "https://registry.npmjs.org/", registryReachable: false },
    confirmAnswers: [false],
  });
  const r = await runGuide(h.deps);
  assert.deepEqual(h.ran, []);
  assert.equal(r.actions.length, 0);
  assert.equal(h.confirms.length, 1); // 只问一次——拒绝后不纠缠
  const reg = r.final.nodes.find((n) => n.id === "npm_registry")!;
  assert.equal(reg.status, "actionable"); // 维持未满足，由最终报告呈现
});

test("动作失败：护栏内自动重试一次（共 2 次尝试），仍失败 any_failed=true 且不再拾起", async (t) => {
  const h = mkHarness(t, {
    state: { registry: "https://registry.npmjs.org/", registryReachable: false },
    confirmAnswers: [true, true],
    actionFor: (node) => ({
      label: `fix-${node.id}`,
      run: async () => ({ ok: false, detail: "模拟失败" }),
    }),
  });
  const r = await runGuide(h.deps);
  assert.equal(r.actions.length, 2); // 1 次代办 + 1 次重试
  assert.ok(r.actions.every((a) => !a.ok));
  assert.equal(r.any_failed, true);
  assert.equal(h.confirms.length, 2);
});

test("--yes：安全项免确认自动执行，confirm 零调用", async (t) => {
  const h = mkHarness(t, {
    state: { registry: "https://registry.npmjs.org/", registryReachable: false },
    yes: true,
    tty: false, // 无人值守典型形态
  });
  const r = await runGuide(h.deps);
  assert.deepEqual(h.ran, ["npm_registry"]);
  assert.equal(h.confirms.length, 0);
  assert.equal(h.waits.length, 0);
  assert.equal(r.any_failed, false);
});

test("--yes：人在环项（inherit_stdio）恒跳过只打指引，不执行", async (t) => {
  let execd = 0;
  const h = mkHarness(t, {
    state: { registry: "https://registry.npmjs.org/", registryReachable: false },
    yes: true,
    actionFor: (node) => ({
      label: `fix-${node.id}`,
      inherit_stdio: true,
      run: async () => {
        execd++;
        return { ok: true };
      },
    }),
  });
  const r = await runGuide(h.deps);
  assert.equal(execd, 0);
  assert.ok(h.logs.some((l) => l.includes("跳过人在环项")));
  assert.equal(r.any_failed, false);
});

test("人工项（git 缺失）：回车两次无变化 → 第三次主动询问跳过支链，确认后 skipped_chains 记账", async (t) => {
  const h = mkHarness(t, {
    state: { gitOk: false },
    waitAnswers: ["", ""], // 两次回车
    confirmAnswers: [true], // 跳过支链确认
  });
  const r = await runGuide(h.deps);
  assert.equal(h.waits.length, 2);
  assert.ok(h.confirms.some((q) => q.includes("跳过本支链")));
  assert.deepEqual(r.skipped_chains, ["external"]);
  assert.ok(h.logs.some((l) => l.includes("已跳过")));
});

test("人工项：waitKey 输入 s 立即跳过支链", async (t) => {
  const h = mkHarness(t, { state: { gitOk: false }, waitAnswers: ["s"] });
  const r = await runGuide(h.deps);
  assert.equal(h.waits.length, 1);
  assert.deepEqual(r.skipped_chains, ["external"]);
});

test("非 TTY 且无 --yes：人工项永不等待（零 waitKey 调用），只读退出", async (t) => {
  const h = mkHarness(t, { state: { gitOk: false }, tty: false });
  const r = await runGuide(h.deps);
  assert.equal(h.waits.length, 0);
  assert.equal(h.confirms.length, 0);
  assert.deepEqual(r.skipped_chains, []);
  const git = r.final.nodes.find((n) => n.id === "git")!;
  assert.equal(git.status, "manual");
});

test("spinner 注入：复探测与非透传动作执行段被包住，start/stop 严格成对", async (t) => {
  const events: string[] = [];
  const h = mkHarness(t, {
    state: { registry: "https://registry.npmjs.org/", registryReachable: false },
    confirmAnswers: [true],
  });
  h.deps.spinner = (label) => {
    events.push(`start:${label}`);
    return () => events.push(`stop:${label}`);
  };
  const r = await runGuide(h.deps);
  assert.equal(r.any_failed, false);
  // 复探测每轮都包（首轮 + 动作后轮 + 收敛轮）
  assert.ok(events.filter((e) => e === "start:复探测环境就绪度").length >= 2);
  // 确认后的动作执行段也包
  assert.ok(events.includes("start:fix-npm_registry"));
  assert.ok(events.includes("stop:fix-npm_registry"));
  // 全局成对：每个 start 必有对应 stop（异常路径也经 finally）
  assert.equal(
    events.filter((e) => e.startsWith("start:")).length,
    events.filter((e) => e.startsWith("stop:")).length,
  );
});

test("spinner：inherit_stdio 动作不包等待提示（子进程自带终端输出，帧会打架）", async (t) => {
  const events: string[] = [];
  const h = mkHarness(t, {
    state: { registry: "https://registry.npmjs.org/", registryReachable: false },
    confirmAnswers: [true, true], // 不翻状态 → 第 2 次拾起后再问一次，触达尝试上限
    actionFor: (node) => ({
      label: `fix-${node.id}`,
      inherit_stdio: true,
      run: async () => ({ ok: true }),
    }),
  });
  h.deps.spinner = (label) => {
    events.push(`start:${label}`);
    return () => events.push(`stop:${label}`);
  };
  await runGuide(h.deps);
  assert.ok(events.some((e) => e === "start:复探测环境就绪度")); // 复探测仍包
  assert.ok(!events.some((e) => e.includes("fix-npm_registry"))); // 透传动作不包
});
