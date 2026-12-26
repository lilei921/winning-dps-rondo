/**
 * analysis/run.ts 单测（D22）：Gate 事实补段与步骤计划的关键确定性衔接。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { UnknownError } from "../../cli/errors.js";
import { withGateFacts, planAnalysisSteps, parseSummaryParentArg, publishSummary } from "./run.js";

test("withGateFacts：补 gate{PASS, reasons_ref} 且不改原对象", () => {
  const draft: Record<string, unknown> = { change_ref: "chg-1", foo: "bar" };
  const facts = withGateFacts(draft, "chg-1");
  assert.deepEqual(facts.gate, { result: "PASS", reasons_ref: "openspec/changes/chg-1/logs/analysis-gate-result.json" });
  assert.equal(facts.foo, "bar");
  assert.equal(draft.gate, undefined);
});

const base = {
  issue: "MULT-1", facts: "f.json", workspaceId: "ws", openspecRoot: "root",
  registryConfig: "r.json", changeRef: "chg-1", gateFactsPath: "gate.json",
};

test("planAnalysisSteps：正常路径 validate 落 --out，complete 用 gate facts 副本", () => {
  const steps = planAnalysisSteps({ ...base, dryRun: false });
  const byName = Object.fromEntries(steps.map((s) => [s.name, s]));
  assert.deepEqual(steps.map((s) => s.name), ["stage", "validate", "complete"]);
  assert.ok(byName.validate.args.includes("--out"));
  assert.equal(byName.validate.args[byName.validate.args.indexOf("--out") + 1], "openspec/changes/chg-1/logs/analysis-gate-result.json");
  assert.equal(byName.complete.args[byName.complete.args.indexOf("--facts") + 1], "gate.json");
  assert.deepEqual(byName.complete.dependsOn, ["validate"]);
});

test("planAnalysisSteps：dry-run 以 --preview-facts 预览 Gate（无 --out、零写入）", () => {
  const steps = planAnalysisSteps({ ...base, dryRun: true });
  const validate = steps.find((s) => s.name === "validate")!;
  assert.equal(validate.args.includes("--out"), false);
  assert.ok(validate.args.includes("--preview-facts"));
  assert.equal(validate.args[validate.args.indexOf("--preview-facts") + 1], "f.json");
  // 非 dry-run 仍落 Gate 结果文件
  const real = planAnalysisSteps({ ...base, dryRun: false });
  const realValidate = real.find((s) => s.name === "validate")!;
  assert.ok(realValidate.args.includes("--out"));
  assert.equal(realValidate.args.includes("--preview-facts"), false);
});

test("parseSummaryParentArg：缺省无 parent；trim；空值/缺值/与 --no-summary 冲突非法", () => {
  assert.deepEqual(parseSummaryParentArg({}, new Set(), false), { ok: true });
  assert.deepEqual(parseSummaryParentArg({ "summary-parent": " c1 " }, new Set(), false), { ok: true, parent: "c1" });
  assert.equal(parseSummaryParentArg({}, new Set(["summary-parent"]), false).ok, false);
  assert.equal(parseSummaryParentArg({ "summary-parent": "   " }, new Set(), false).ok, false);
  assert.equal(parseSummaryParentArg({ "summary-parent": "c1" }, new Set(), true).ok, false);
  assert.equal(parseSummaryParentArg({}, new Set(["summary-parent"]), true).ok, false);
});

test("publishSummary：--summary-parent 透传 {parent}；未传保持无 opts；--summary 文件仍带 parent", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-analysis-summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = join(dir, "repo-registry.json");
  writeFileSync(cfg, JSON.stringify({ runtime: { multica_cli: "multica" } }), "utf8");
  const summaryFile = join(dir, "summary.md");
  writeFileSync(summaryFile, "自定义摘要", "utf8");
  const calls: Array<{ issue: string; content: string; opts?: { parent?: string } }> = [];
  const factory = () => ({
    addCommentContent(issue: string, content: string, opts?: { parent?: string }) {
      calls.push({ issue, content, opts });
      return "cid-1";
    },
  });

  const plain = await publishSummary(cfg, "MULT-1", { conclusion: { problem: "p" } }, undefined, undefined, factory);
  assert.equal(plain.status, "PASS");
  const withParent = await publishSummary(cfg, "MULT-1", {}, undefined, "c-parent", factory);
  assert.equal(withParent.status, "PASS");
  const withFile = await publishSummary(cfg, "MULT-1", {}, summaryFile, "c-file", factory);
  assert.equal(withFile.status, "PASS");

  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].opts, undefined);
  assert.deepEqual(calls[1].opts, { parent: "c-parent" });
  assert.deepEqual(calls[2].opts, { parent: "c-file" });
  assert.equal(calls[2].content, "自定义摘要");
});

test("publishSummary 失败语义：平台拒绝仍 UNKNOWN（detail 原样），不回退顶层；普通错误 FAIL", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-analysis-summary-err-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = join(dir, "repo-registry.json");
  writeFileSync(cfg, JSON.stringify({ runtime: { multica_cli: "multica" } }), "utf8");
  const unknown = await publishSummary(cfg, "MULT-1", {}, undefined, "c-parent", () => ({
    addCommentContent() { throw new UnknownError("Request conflict: comment-triggered tasks cannot create top-level comments"); },
  }));
  assert.equal(unknown.status, "UNKNOWN");
  assert.match(unknown.detail ?? "", /comment-triggered/);
  const fail = await publishSummary(cfg, "MULT-1", {}, undefined, "c-parent", () => ({
    addCommentContent() { throw new Error("bad request"); },
  }));
  assert.equal(fail.status, "FAIL");
  assert.equal(fail.detail, "bad request");
});

test("analysis run 用法错误：--summary-parent 与 --no-summary 冲突/缺值 exit 64 且 stdout 为空", () => {
  const cli = fileURLToPath(new URL("../../index.js", import.meta.url));
  const baseArgs = [
    "analysis", "run", "--issue", "MULT-1", "--facts", "missing.json",
    "--workspace-id", "ws", "--openspec-root", "root", "--registry-config", "cfg.json",
  ];
  const conflict = spawnSync(process.execPath, [cli, ...baseArgs, "--no-summary", "--summary-parent", "c1"], { encoding: "utf8" });
  assert.equal(conflict.status, 64);
  assert.equal(conflict.stdout, "");
  assert.match(conflict.stderr, /--summary-parent/);
  const missingValue = spawnSync(process.execPath, [cli, ...baseArgs, "--summary-parent", "--dry-run"], { encoding: "utf8" });
  assert.equal(missingValue.status, 64);
  assert.equal(missingValue.stdout, "");
});

test("analysis run 影子闸先于 facts/临时文件/后续步骤；空串同样零写 no-op", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-analysis-run-shadow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../../index.js", import.meta.url));
  const mock = fileURLToPath(new URL("../../../test/mock-multica.cjs", import.meta.url));
  const cfg = join(dir, "registry.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: { multica_cli: mock, workspace_id: "ws-test" },
    registry: { r1: { repo_path: "r1", repo_url: "https://example.invalid/r1", tfs_project: "Proj" } },
  }), "utf8");
  const temp = join(dir, "tmp");
  mkdirSync(temp);
  const missingFacts = join(dir, "must-not-be-read.json");

  for (const value of ["review", "running", ""]) {
    const statePath = join(dir, `state-${value || "empty"}.json`);
    const initial = JSON.stringify({ status: "in_progress", metadata: { "tfs.bot_state": value } });
    writeFileSync(statePath, initial, "utf8");
    const r = spawnSync(process.execPath, [cli,
      "analysis", "run", "--issue", "MULT-15", "--facts", missingFacts,
      "--workspace-id", "ws-test", "--openspec-root", join(dir, "openspec"),
      "--registry-config", cfg,
    ], {
      encoding: "utf8",
      env: { ...process.env, MOCK_STATE: statePath, TMPDIR: temp, TEMP: temp, TMP: temp },
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const body = JSON.parse(r.stdout);
    assert.equal(body.result, "PASS");
    assert.equal(body.noop, true);
    assert.equal(body.changed, false);
    assert.equal(body.steps.shadow.status, "NOOP");
    assert.deepEqual(body.failed, []);
    assert.deepEqual(body.unknown, []);
    assert.equal("stage" in body.steps, false);
    assert.equal("validate" in body.steps, false);
    assert.equal("complete" in body.steps, false);
    assert.equal("summary" in body.steps, false);
    assert.equal(readFileSync(statePath, "utf8"), initial);
    assert.deepEqual(readdirSync(temp), []);
  }
});

test("analysis run 无胎记不误判 noop；平台读取失败 fail-closed 且不继续读 facts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-analysis-run-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../../index.js", import.meta.url));
  const mock = fileURLToPath(new URL("../../../test/mock-multica.cjs", import.meta.url));
  const cfg = join(dir, "registry.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: { multica_cli: mock, workspace_id: "ws-test" },
    registry: { r1: { repo_path: "r1", repo_url: "https://example.invalid/r1", tfs_project: "Proj" } },
  }), "utf8");
  const statePath = join(dir, "state.json");
  const initial = JSON.stringify({ status: "in_progress", metadata: { "tfs.id": "274945" } });
  writeFileSync(statePath, initial, "utf8");
  const args = [cli,
    "analysis", "run", "--issue", "MULT-15", "--facts", join(dir, "missing.json"),
    "--workspace-id", "ws-test", "--openspec-root", join(dir, "openspec"),
    "--registry-config", cfg,
  ];

  const manual = spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, MOCK_STATE: statePath } });
  assert.equal(manual.status, 3, manual.stderr + manual.stdout);
  assert.equal(JSON.parse(manual.stdout).noop, undefined);
  assert.match(JSON.parse(manual.stdout).reason, /facts/);
  assert.equal(readFileSync(statePath, "utf8"), initial);

  const failState = join(dir, "fail.txt");
  writeFileSync(failState, "10", "utf8");
  const unknown = spawnSync(process.execPath, args, {
    encoding: "utf8",
    env: { ...process.env, MOCK_STATE: statePath, MOCK_FAIL_MODE: "tls_stderr", MOCK_FAIL_STATE: failState },
  });
  assert.equal(unknown.status, 3, unknown.stderr + unknown.stdout);
  assert.equal(JSON.parse(unknown.stdout).result, "UNKNOWN");
  assert.doesNotMatch(JSON.parse(unknown.stdout).reason, /facts 文件/);
  assert.equal(readFileSync(statePath, "utf8"), initial);
});
