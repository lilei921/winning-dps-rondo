/**
 * platform/cycle.ts 单测（D21）：步骤归一化、角色推导与步骤计划。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeSteps, planCycleSteps, detectRole, resolveRegistryConfig } from "./cycle.js";

test("normalizeSteps：bot 缺省五步", () => {
  assert.deepEqual(normalizeSteps(undefined, "bot"), ["reconcile", "intake", "review", "scan", "pr-sync"]);
});

test("normalizeSteps：human 缺省 reconcile+mirror+pr-sync", () => {
  assert.deepEqual(normalizeSteps("", "human"), ["reconcile", "mirror", "pr-sync"]);
});

test("normalizeSteps：handoff/bug-finalize 折叠为 pr-sync 且去重（bot 与 human 同）", () => {
  assert.deepEqual(normalizeSteps("handoff,bug-finalize,pr-sync", "bot"), ["pr-sync"]);
  assert.deepEqual(normalizeSteps("handoff,bug-finalize,pr-sync", "human"), ["pr-sync"]);
});

test("normalizeSteps：角色不匹配的步骤拒绝（人区 intake / bot 区 mirror）", () => {
  assert.equal(normalizeSteps("intake", "human"), null);
  assert.equal(normalizeSteps("mirror", "bot"), null);
  assert.deepEqual(normalizeSteps("pr-sync", "human"), ["pr-sync"]);
});

test("normalizeSteps：未知步骤拒绝", () => {
  assert.equal(normalizeSteps("reconcile,nope", "bot"), null);
});

test("detectRole：sync.service_account 在场 = bot", () => {
  assert.equal(detectRole({ sync: { service_account: "AI003" } } as never), "bot");
  assert.equal(detectRole({ sync: {} } as never), "human");
});

test("planCycleSteps：dry-run 下 reconcile 零写入跳过（无预览语义）", () => {
  const steps = planCycleSteps({
    role: "bot", syncConfig: "s.json", registryConfig: "r.json",
    names: ["reconcile"], dryRun: true,
  });
  assert.equal(steps[0].name, "reconcile");
  assert.equal(steps[0].write, true);
  assert.match(steps[0].skipReason as string, /dry-run/);
});

test("planCycleSteps：pr-sync 指向 reconcile-status --apply --handoff auto（bot 与 human 同参）", () => {
  for (const role of ["bot", "human"] as const) {
    const [step] = planCycleSteps({
      role, syncConfig: "s.json", registryConfig: "r.json",
      names: ["pr-sync"], dryRun: false,
    });
    assert.deepEqual(step.args, ["pr", "reconcile-status", "--config", "r.json", "--apply", "--handoff", "auto"]);
    assert.deepEqual(step.dryRunArgs, ["--dry-run"]);
  }
});

test("resolveRegistryConfig：显式优先，缺省取 sync-config 同目录 repo-registry.json", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-cycle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sync = join(dir, "sync-config.json");
  writeFileSync(sync, "{}");
  assert.equal(resolveRegistryConfig(sync, "explicit.json"), "explicit.json");
  assert.equal(resolveRegistryConfig(sync, undefined), null);
  writeFileSync(join(dir, "repo-registry.json"), "{}");
  assert.equal(resolveRegistryConfig(sync, undefined), join(dir, "repo-registry.json"));
});

test("planCycleSteps：review 依赖 reconcile 且带 --scan --apply", () => {
  const [step] = planCycleSteps({
    role: "bot", syncConfig: "s.json", registryConfig: "r.json",
    names: ["review"], dryRun: false,
  });
  assert.deepEqual(step.dependsOn, ["reconcile"]);
  assert.ok(step.args.includes("--scan"));
  assert.ok(step.args.includes("--apply"));
});
