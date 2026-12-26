import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertAnalysisWritable, hasBotState, shadowNoopPayload } from "./guard.js";
import { assertRegistryWorkspace } from "./complete.js";
import { classifyTfsType } from "./facts.js";

test("bot 镜像胎记按键存在且非 null 判定，空串同样免动", () => {
  for (const value of ["review", "running", "", 0, false]) {
    assert.equal(hasBotState({ "tfs.bot_state": value }), true, `value=${JSON.stringify(value)}`);
  }
  for (const metadata of [{}, { "tfs.id": "1" }, { "tfs.bot_state": undefined }, { "tfs.bot_state": null }]) {
    assert.equal(hasBotState(metadata), false, JSON.stringify(metadata));
  }
});

test("影子 no-op 响应统一为 PASS noop，并保留胎记原因与只读上下文", () => {
  const payload = shadowNoopPayload("MULT-15", { "tfs.bot_state": "" }, { changed: false, read_only: true });
  assert.equal(payload.result, "PASS");
  assert.equal(payload.noop, true);
  assert.equal(payload.issue, "MULT-15");
  assert.equal(payload.changed, false);
  assert.equal(payload.read_only, true);
  assert.match(String(payload.reason), /tfs\.bot_state= 在位/);
});

test("Analysis requires in_progress; blocked is not automatic reanalysis permission", () => {
  assert.equal(assertAnalysisWritable({ status: "in_progress" }, {}, "stage"), true);
  for (const status of ["blocked", "done", "todo", "in_review"]) {
    assert.throws(() => assertAnalysisWritable({ status }, {}, "stage"));
    assert.throws(() => assertAnalysisWritable({ status }, {}, "complete", {}));
  }
});

test("P0-2 待定恢复：todo 仍被 guard 拒绝；Lead 置 in_progress 后按既有授权放行", () => {
  const pending = { "analysis.open_decisions_pending": "hash" };
  assert.throws(() => assertAnalysisWritable({ status: "todo" }, pending, "stage"));
  assert.throws(() => assertAnalysisWritable({ status: "todo" }, pending, "complete", {}));
  assert.equal(assertAnalysisWritable({ status: "in_progress" }, pending, "stage"), true);
  assert.equal(assertAnalysisWritable({ status: "in_progress" }, pending, "complete", pending), true);
});

test("historical Human Approval does not permanently prevent authorized reanalysis", () => {
  const historical = { "analysis.human_approval": '{"decision":"approved"}' };
  assert.equal(assertAnalysisWritable({ status: "in_progress" }, historical, "stage"), true);
  assert.equal(assertAnalysisWritable({ status: "in_progress" }, historical, "complete", {}), true);
});

test("complete reuses identical review facts without replaying delivery writes", () => {
  const facts = { "analysis.route": "bug-fix", "analysis.change_ref": "fix-123" };
  assert.equal(assertAnalysisWritable({ status: "analysis_review" }, facts, "complete", facts), false);
  assert.throws(() => assertAnalysisWritable(
    { status: "analysis_review" }, facts, "complete", { ...facts, "analysis.change_ref": "stale-123" },
  ));
  assert.throws(() => assertAnalysisWritable({ status: "analysis_review" }, facts, "stage"));
});

test("TFS management type is classified independently of route", () => {
  assert.equal(classifyTfsType("Bug"), "bug");
  assert.equal(classifyTfsType("需求"), "requirement");
  assert.equal(classifyTfsType("Requirement"), "requirement");
  assert.equal(classifyTfsType("Feature"), null);
});

// TFS 剥离（tfs-writeback-decoupling-plan）：analysis complete 不再回写 TFS，
// 任何类型都不再依赖 tfs_cli；Workspace 身份校验保留（tfs_cli 缺失不报错）。
test("Registry Workspace identity is always validated; tfs_cli no longer required", () => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-analysis-"));
  const path = join(dir, "registry.json");
  try {
    writeFileSync(path, JSON.stringify({ runtime: { workspace_id: "workspace-a" } }));
    assert.doesNotThrow(() => assertRegistryWorkspace(path, "workspace-a"));
    assert.throws(() => assertRegistryWorkspace(path, "workspace-b"));
    writeFileSync(path, JSON.stringify({ runtime: { workspace_id: "workspace-a", tfs_cli: ["tfs-cli"] } }));
    assert.doesNotThrow(() => assertRegistryWorkspace(path, "workspace-a"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
