/**
 * materialize.ts 内置 PR 送审判定单测（PR 送审落地方案 §3.1，2026-12-03）：planBuiltinPrRequest。
 * 覆盖：无 tfs.id skip / 非法 id unknown / 免 PR 路由 skip / sync-config 缺失 unknown / 正常 run。
 * 未知一律 unknown 显性记录，绝不伪装 NOOP（同 finalize planBuiltinRelease 纪律）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { planBuiltinPrRequest } from "./materialize.js";

const CLI = fileURLToPath(new URL("../../index.js", import.meta.url));
const MOCK = fileURLToPath(new URL("../../../test/mock-multica.cjs", import.meta.url));

test("无 tfs.id（Multica 原生 Issue）→ skip", () => {
  assert.deepEqual(planBuiltinPrRequest("", 1, true), { action: "skip", reason: "无 tfs.id（Multica 原生 Issue），PR 送审不适用" });
  assert.deepEqual(planBuiltinPrRequest("  ", 1, false), { action: "skip", reason: "无 tfs.id（Multica 原生 Issue），PR 送审不适用" });
});

test("tfs.id 非法 → unknown（优先于 root@ 与 sync-config 判定）", () => {
  const d = planBuiltinPrRequest("MULT-25", 0, false);
  assert.equal(d.action, "unknown");
  assert.match(d.reason, /tfs\.id 非法/);
});

test("免 PR 路由（prCount=0，root@ 直付）→ skip，即使 sync-config 缺失", () => {
  const d = planBuiltinPrRequest("271124", 0, false);
  assert.equal(d.action, "skip");
  assert.match(d.reason, /免 PR 路由/);
});

test("sync-config 兄弟文件缺失 → unknown（配置缺口交人工，不猜个人工作区）", () => {
  const d = planBuiltinPrRequest("271124", 2, false);
  assert.equal(d.action, "unknown");
  assert.match(d.reason, /sync-config\.json 不可达/);
});

test("正常形态 → run", () => {
  assert.deepEqual(planBuiltinPrRequest("271124", 1, true), { action: "run", reason: "" });
  assert.deepEqual(planBuiltinPrRequest("271124", 3, true), { action: "run", reason: "" });
});

test("业务 PR 缺兄弟 sync-config：物化前 UNKNOWN，Issue 状态字节不变", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-materialize-pr-request-preflight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  const initial = JSON.stringify({
    status: "in_progress",
    metadata: {
      "tfs.id": "276081",
      pr_prep: JSON.stringify([{
        repo_key: "r1", source_branch: "feat/276081", candidate_commit: "a".repeat(40), title: "fix: test",
      }]),
    },
  });
  writeFileSync(statePath, initial, "utf8");
  const config = join(dir, "repo-registry.json");
  writeFileSync(config, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-test" },
    registry: { r1: { repo_path: "r1" } },
  }), "utf8");

  const r = spawnSync(process.execPath, [CLI, "pr", "materialize", "--issue", "issue-1", "--config", config], {
    encoding: "utf8", env: { ...process.env, MOCK_STATE: statePath },
  });
  assert.equal(r.status, 3, `${r.stderr}${r.stdout}`);
  const body = JSON.parse(r.stdout);
  assert.equal(body.result, "UNKNOWN");
  assert.match(body.reason, /sync-config\.json 不可达/);
  assert.match(body.reason, /delivery\/config\/repo-registry\.json/);
  assert.equal(readFileSync(statePath, "utf8"), initial, "不得写 current_pr、in_review 或任何其他 Issue 状态");
});
