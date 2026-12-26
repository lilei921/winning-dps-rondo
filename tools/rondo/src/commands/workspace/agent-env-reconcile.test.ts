import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ENV_KEEP_SENTINEL,
  agentEnvCliSupported,
  planEnvChanges,
  reconcileAgentEnv,
  type AgentEnvReconcileDeps,
} from "./agent-env-reconcile.js";

// ---------- planEnvChanges 五态 ----------

test("一致：声明键值全部相同 → 零写入；未声明远端键保留", () => {
  const plan = planEnvChanges({ A: "1" }, { A: "1", MANUAL: "m" }, ["A"]);
  assert.equal(plan.setMap, null);
  assert.deepEqual(plan.changedKeys, []);
  assert.deepEqual(plan.removedKeys, []);
  assert.deepEqual(plan.retainedKeys, ["MANUAL"]);
});

test("新增 + 变更：缺失键与值不同键进 changedKeys，setMap 含声明新值与保留哨兵", () => {
  const plan = planEnvChanges({ A: "2", B: "x" }, { A: "1", MANUAL: "m" }, ["A"]);
  assert.deepEqual(plan.changedKeys, ["A", "B"]);
  assert.deepEqual(plan.setMap, { A: "2", B: "x", MANUAL: ENV_KEEP_SENTINEL });
  assert.deepEqual(plan.removedKeys, []);
  assert.deepEqual(plan.retainedKeys, ["MANUAL"]);
});

test("声明删除：上轮声明过本轮删掉 → removedKeys 且不进 setMap（replace 自然剔除）", () => {
  const plan = planEnvChanges({ A: "1" }, { A: "1", OLD: "o" }, ["A", "OLD"]);
  assert.deepEqual(plan.removedKeys, ["OLD"]);
  assert.deepEqual(plan.setMap, { A: "1" }); // OLD 不以 **** 保留——收敛删除
});

test("首跑安全缺省：无 overlay 记录时未声明远端键一律 **** 保留（不误删人工键）", () => {
  const plan = planEnvChanges({ A: "1" }, { A: "1", OLD: "o" }, []);
  assert.deepEqual(plan.removedKeys, []);
  assert.deepEqual(plan.retainedKeys, ["OLD"]);
  assert.equal(plan.setMap, null); // 声明键一致 → 零写入，OLD 保留
});

test("声明删除与保留并存：删 OLD、留 MANUAL、改 A", () => {
  const plan = planEnvChanges({ A: "2" }, { A: "1", OLD: "o", MANUAL: "m" }, ["A", "OLD"]);
  assert.deepEqual(plan.changedKeys, ["A"]);
  assert.deepEqual(plan.removedKeys, ["OLD"]);
  assert.deepEqual(plan.retainedKeys, ["MANUAL"]);
  assert.deepEqual(plan.setMap, { A: "2", MANUAL: ENV_KEEP_SENTINEL });
});

// ---------- agentEnvCliSupported ----------

test("能力门：≥0.10.0 支持；老版本/不可解析拒绝", () => {
  assert.deepEqual(agentEnvCliSupported("multica 0.10.0"), { supported: true, version: "0.10.0" });
  assert.deepEqual(agentEnvCliSupported("multica 1.0.0"), { supported: true, version: "1.0.0" });
  assert.deepEqual(agentEnvCliSupported("multica 0.9.9"), { supported: false, version: "0.9.9" });
  assert.deepEqual(agentEnvCliSupported("garbage"), { supported: false, version: null });
});

// ---------- reconcileAgentEnv（mock deps） ----------

interface Captured { argv: string[]; stdin?: string; }

function makeDeps(remote: Record<string, string>, opts?: { dryRun?: boolean; after?: Record<string, string> }) {
  const calls: Captured[] = [];
  let getCount = 0;
  const deps: AgentEnvReconcileDeps = {
    dryRun: opts?.dryRun ?? false,
    wsArgs: ["--workspace-id", "WS"],
    cliArgs: ["--profile", "p"],
    runJsonFn: (cmd, _what) => {
      calls.push({ argv: cmd });
      getCount++;
      // 第二次 get = 写后回读
      const env = getCount > 1 && opts?.after ? opts.after : remote;
      return { custom_env: env };
    },
    runJsonStdinFn: (cmd, _what, stdin) => {
      calls.push({ argv: cmd, stdin });
      return { custom_env: opts?.after ?? remote };
    },
    log: () => {},
  };
  return { deps, calls };
}

test("reconcile：值只经 stdin，argv 零暴露；写后回读核对通过", () => {
  const secretValue = "PAT-SUPER-SECRET";
  const declared = { TFS_PAT: secretValue, TFS_URL: "http://tfs/tfs" };
  const remote = { TFS_PAT: "old", TFS_URL: "http://tfs/tfs", MANUAL: "m" };
  const after = { TFS_PAT: secretValue, TFS_URL: "http://tfs/tfs", MANUAL: "m" };
  const { deps, calls } = makeDeps(remote, { after });
  const r = reconcileAgentEnv("TFS Sync Agent", "AGID", declared, ["TFS_PAT", "TFS_URL"], deps);

  assert.equal(r.changed, true);
  assert.equal(r.report, "agent/TFS Sync Agent (env: ~TFS_PAT)");
  assert.deepEqual(r.retainedKeys, ["MANUAL"]);

  const setCall = calls.find((c) => c.argv.includes("set"));
  assert.ok(setCall, "应有一次 env set");
  // argv 只带哨兵与键名所在 flag，绝不含值
  assert.ok(!setCall.argv.some((a) => a.includes(secretValue)), "argv 不得含 secret 值");
  assert.ok(setCall.argv.includes("--custom-env-stdin"));
  // stdin 载荷 = 声明新值 + 保留键哨兵
  assert.deepEqual(JSON.parse(setCall.stdin!), { ...declared, MANUAL: ENV_KEEP_SENTINEL });
});

test("reconcile：已收敛零写入，unchanged 报告", () => {
  const declared = { A: "1" };
  const { deps, calls } = makeDeps({ A: "1" });
  const r = reconcileAgentEnv("X", "AGID", declared, ["A"], deps);
  assert.equal(r.changed, false);
  assert.equal(r.report, "agent/X (env)");
  assert.ok(!calls.some((c) => c.argv.includes("set")), "已收敛不得 set");
});

test("reconcile：dry-run 只 get + diff，零写入", () => {
  const { deps, calls } = makeDeps({ A: "0" }, { dryRun: true });
  const r = reconcileAgentEnv("X", "AGID", { A: "1" }, ["A"], deps);
  assert.equal(r.changed, true);
  assert.equal(r.report, "agent/X (env: ~A)");
  assert.ok(!calls.some((c) => c.argv.includes("set")), "dry-run 不得 set");
});

test("reconcile：回读未收敛 → UnknownError，消息只出键名", () => {
  const secretValue = "PAT-SUPER-SECRET";
  const { deps } = makeDeps({ A: "0" }, { after: { A: "0" } }); // 回读仍旧值
  assert.throws(
    () => reconcileAgentEnv("X", "AGID", { A: secretValue }, ["A"], deps),
    /env 写后回读未收敛: 声明键未收敛: A/,
  );
  try {
    reconcileAgentEnv("X", "AGID", { A: secretValue }, ["A"], deps);
    assert.fail("应当抛错");
  } catch (exc) {
    assert.ok(!String(exc).includes(secretValue), "报错不得含 secret 值");
  }
});

test("reconcile：声明删除键回读仍在 → UnknownError", () => {
  const { deps } = makeDeps({ A: "1", OLD: "o" }, { after: { A: "1", OLD: "o" } });
  assert.throws(
    () => reconcileAgentEnv("X", "AGID", { A: "1" }, ["A", "OLD"], deps),
    /删除键仍在: OLD/,
  );
});
