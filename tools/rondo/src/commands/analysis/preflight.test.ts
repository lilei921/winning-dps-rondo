/**
 * analysis preflight 单测（MULT-5 M5-2/M5-3/M5-4）：只读预检输出形状/体积/退出码/零写入。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  PREFLIGHT_MAX_BYTES,
  PREFLIGHT_SCHEMA_VERSION,
  assemblePreflight,
  compactAnalysisState,
  parsePreflightArgs,
  readIntakeSummary,
  readRegistrySnapshot,
  registryRepos,
  stripSchemaDescriptions,
} from "./preflight.js";
import { INTAKE_FIRST_MISSING_REASON } from "./intake.js";
import { templateArtifacts, templateCanonicalPaths } from "./contract.js";

const CLI = fileURLToPath(new URL("../../index.js", import.meta.url));
const MOCK = fileURLToPath(new URL("../../../test/mock-multica.cjs", import.meta.url));

function runCli(args: string[], env: Record<string, string> = {}, cwd?: string) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    ...(cwd ? { cwd } : {}),
  });
}

test("parsePreflightArgs：必填/未知参数/缺值/trim", () => {
  assert.equal(parsePreflightArgs(["--issue", "MULT-1"]).ok, false);
  assert.equal(parsePreflightArgs(["--issue", "MULT-1", "--workspace-id", "ws", "--openspec-root", "r", "--bogus", "1"]).ok, false);
  assert.equal(parsePreflightArgs(["--issue", "MULT-1", "--workspace-id", "ws", "--openspec-root"]).ok, false);
  const ok = parsePreflightArgs([
    "--issue", " MULT-1 ", "--workspace-id", "ws", "--openspec-root", "r",
    "--change-kind", "intentional", "--module", "app", "--tfs-id", "274945",
  ]);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.args.issue, "MULT-1");
    assert.equal(ok.args.changeKind, "intentional");
    assert.equal(ok.args.registryConfig, null);
  }
});

test("compactAnalysisState：仅 analysis.* 键，值截断 ≤160，不输出其他键", () => {
  const long = "x".repeat(400);
  const state = compactAnalysisState({
    "tfs.id": "1",
    "analysis.change_ref": "fix-1",
    "analysis.long": long,
    "runtime": { pat: "should-not-appear" },
  });
  assert.deepEqual(Object.keys(state), ["analysis.change_ref", "analysis.long"]);
  assert.equal(state["analysis.long"].length, 161);
  assert.ok(state["analysis.long"].endsWith("…"));
});

test("stripSchemaDescriptions：递归去掉 description/$schema，保留结构/required", () => {
  const stripped = stripSchemaDescriptions({
    $schema: "x", type: "object", description: "d",
    properties: { a: { type: "string", description: "long" } },
  }) as Record<string, unknown>;
  assert.equal("$schema" in stripped, false);
  assert.equal("description" in stripped, false);
  assert.deepEqual((stripped.properties as Record<string, unknown>).a, { type: "string" });
});

test("readIntakeSummary：缺失 → first_intake=true 正常回退；非法 → fallback_required", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-preflight-intake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = readIntakeSummary({}, dir);
  assert.equal(missing.first_intake, true);
  assert.equal(missing.usable, false);
  assert.equal(missing.fallback_required, true);
  assert.deepEqual(missing.reasons, [INTAKE_FIRST_MISSING_REASON]);
  const bad = readIntakeSummary({ "analysis.intake_facts": "{bad" }, dir);
  assert.equal(bad.first_intake, false);
  assert.equal(bad.usable, false);
  assert.equal(bad.fallback_required, true);
  const invalid = readIntakeSummary({ "analysis.intake_facts": JSON.stringify({ schema: "analysis-intake/v1" }) }, dir);
  assert.equal(invalid.first_intake, false);
  assert.equal(invalid.fallback_required, true);
});

test("readRegistrySnapshot/registryRepos：缺失/非法 registry 返回错误（不抛）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-preflight-reg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readRegistrySnapshot(join(dir, "missing.json")).ok, false);
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{bad", "utf8");
  assert.equal(readRegistrySnapshot(bad).ok, false);
  assert.equal(registryRepos({}).ok, false);
  const good = { registry: { "r1": { repo_path: "winning-r1", repo_url: "https://secret/r1", tfs_project: "Proj 1" } } };
  const repos = registryRepos(good);
  assert.equal(repos.ok, true);
  if (repos.ok) {
    assert.deepEqual(repos.repos, [{ repo_id: "r1", repo_path: "winning-r1", tfs_project: "Proj 1" }]);
    assert.equal(JSON.stringify(repos.repos).includes("secret"), false);
  }
});

test("assemblePreflight：完整模板/路径/schema 投影/纪律，输出 ≤16KB", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-preflight-assemble-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "openspec", "changes"), { recursive: true });
  const args = parsePreflightArgs([
    "--issue", "MULT-5", "--workspace-id", "ws-test", "--openspec-root", join(dir, "openspec"),
    "--change-kind", "intentional", "--change-ref", "app-intentional-274945",
  ]);
  assert.equal(args.ok, true);
  if (!args.ok) return;
  const warnings: string[] = [];
  const payload = assemblePreflight({
    args: args.args,
    issue: { id: "issue-1", identifier: "MULT-5", title: "t".repeat(200), status: "in_progress" },
    meta: {
      "tfs.id": "274945", "tfs.type": "需求",
      "analysis.change_kind": "intentional", "analysis.change_ref": "app-intentional-274945",
      "tfs.secret": "should-not-appear",
    },
    openspecDir: join(dir, "openspec"),
    rootRepo: dir,
    registryConfigPath: null,
    repos: null,
    warnings,
  });
  assert.equal(payload.result, "PASS");
  assert.equal(payload.read_only, true);
  assert.equal(payload.schema_version, PREFLIGHT_SCHEMA_VERSION);
  assert.equal((payload.issue as Record<string, unknown>).title, "t".repeat(120) + "…");
  const templates = payload.templates as { artifacts: Record<string, string> };
  assert.deepEqual(Object.keys(templates.artifacts), Object.keys(templateArtifacts("intentional", "app-intentional-274945")));
  assert.ok(templates.artifacts["design.md"]);
  assert.ok(templates.artifacts["review/ai-review.md"]);
  assert.ok(templates.artifacts["specs/<capability>/spec.md"]);
  assert.ok(templates.artifacts["analysis-handoff.json"]);
  assert.deepEqual(payload.canonical, templateCanonicalPaths("app-intentional-274945"));
  const schema = payload.schema as Record<string, unknown>;
  assert.ok(schema.approval_scope_schema);
  const fieldNotes = schema.field_notes as Record<string, string>;
  assert.ok(fieldNotes.verify_agent.includes("非空"));
  assert.ok(fieldNotes.ai_review.includes("intentional"));
  assert.ok(fieldNotes.conclusion.includes("open_decisions"));
  assert.ok(fieldNotes.approval_scope.includes("人工门"));
  assert.ok(fieldNotes.gate.includes("禁止含 gate"));
  assert.equal((schema.tool_output_limit as Record<string, unknown>).max_bytes, 4096);
  assert.ok((payload.openspec_commands as string[]).includes("openspec validate app-intentional-274945 --strict"));
  assert.equal((payload.commands as Record<string, string>).analysis_run.includes("--summary-parent"), true);
  const of = payload.openspec_facts as Record<string, unknown>;
  assert.equal(of.change_ref, "app-intentional-274945");
  assert.equal(of.schema, "intentional-change");
  assert.equal(of.existing, false);
  assert.equal(of.identity_result, "NOT_FOUND");
  assert.equal(of.validate_command, "openspec validate app-intentional-274945 --strict");
  assert.deepEqual(of.scaffold_commands, payload.openspec_commands);
  assert.deepEqual(of.required_artifacts, Object.keys(templates.artifacts));
  assert.deepEqual(of.canonical_paths, templateCanonicalPaths("app-intentional-274945"));
  assert.ok((of.guidance as string[]).some((g) => g.includes("不") && g.includes("help/status/instructions/list")));
  const text = JSON.stringify(payload);
  assert.ok(Buffer.byteLength(text, "utf8") <= PREFLIGHT_MAX_BYTES, `preflight 超过硬上限 16KB: ${Buffer.byteLength(text, "utf8")}`);
  assert.equal(text.includes("should-not-appear"), false);
});

test("analysis template CLI：输出完整工件/required_artifacts/canonical_paths/openspec_commands", () => {
  const r = runCli(["analysis", "template", "--change-kind", "intentional", "--change-ref", "app-intentional-1"]);
  assert.equal(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.deepEqual(body.required_artifacts, [
    ".openspec.yaml", "proposal.md", "tasks.md", "design.md",
    "specs/<capability>/spec.md", "review/ai-review.md", "analysis-handoff.json",
  ]);
  assert.equal(body.canonical_paths.facts_path, "openspec/changes/app-intentional-1/analysis-handoff.json");
  assert.equal(body.canonical_paths.ai_review_path, "openspec/changes/app-intentional-1/review/ai-review.md");
  assert.equal(body.canonical_paths.conclusion_inline_max_bytes, 2048);
  assert.deepEqual(body.openspec_commands, [
    "openspec new change app-intentional-1 --schema intentional-change --json",
    "openspec validate app-intentional-1 --strict",
  ]);
  assert.equal(body.facts.ai_review.findings_ref, "openspec/changes/app-intentional-1/review/ai-review.md");
});

test("analysis preflight CLI：只读 JSON、不写 state、输出 ≤16KB、无凭据", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-preflight-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root");
  mkdirSync(join(root, "openspec", "changes"), { recursive: true });
  const statePath = join(dir, "state.json");
  const initial = JSON.stringify({
    status: "in_progress",
    metadata: {
      "tfs.id": "274945", "tfs.type": "需求",
      "analysis.change_kind": "intentional",
      "analysis.change_ref": "app-intentional-274945",
    },
  });
  writeFileSync(statePath, initial, "utf8");
  const cfg = join(dir, "registry.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-test" },
    registry: { "r1": { repo_path: "winning-r1", repo_url: "https://secret.example/r1", tfs_project: "Proj 1" } },
  }), "utf8");
  const r = runCli([
    "analysis", "preflight", "--issue", "MULT-5", "--workspace-id", "ws-test",
    "--openspec-root", join(root, "openspec"), "--registry-config", cfg,
    "--module", "app", "--tfs-id", "274945", "--change-kind", "intentional",
  ], { MOCK_STATE: statePath, TFS_PAT: "super-secret-pat-value" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(Buffer.byteLength(r.stdout, "utf8") <= PREFLIGHT_MAX_BYTES, `stdout bytes=${Buffer.byteLength(r.stdout, "utf8")}`);
  assert.equal(r.stdout.includes("super-secret-pat-value"), false);
  assert.equal(r.stdout.includes("secret.example"), false);
  const body = JSON.parse(r.stdout);
  assert.equal(body.result, "PASS");
  assert.equal(body.read_only, true);
  assert.equal(body.change.change_ref, "app-intentional-274945");
  assert.equal(body.change.identity.result, "NOT_FOUND");
  assert.deepEqual(body.repos, [{ repo_id: "r1", repo_path: "winning-r1", tfs_project: "Proj 1" }]);
  assert.equal(body.intake.first_intake, true);
  assert.equal(readFileSync(statePath, "utf8"), initial);
});

test("analysis preflight CLI：bot 镜像胎记（含空串）只返回 PASS noop，零写且无正式分析模板", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-preflight-shadow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root");
  mkdirSync(join(root, "openspec", "changes"), { recursive: true });
  const cfg = join(dir, "registry.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-test" },
    registry: { "r1": { repo_path: "winning-r1", repo_url: "https://secret.example/r1", tfs_project: "Proj 1" } },
  }), "utf8");

  for (const value of ["review", "running", ""]) {
    const statePath = join(dir, `state-${value || "empty"}.json`);
    const initial = JSON.stringify({
      status: "in_progress",
      metadata: { "tfs.id": "274945", "tfs.type": "需求", "tfs.bot_state": value },
    });
    writeFileSync(statePath, initial, "utf8");
    const r = runCli([
      "analysis", "preflight", "--issue", "MULT-15", "--workspace-id", "ws-test",
      "--openspec-root", join(root, "openspec"), "--registry-config", cfg,
      "--module", "app", "--tfs-id", "274945", "--change-kind", "intentional",
    ], { MOCK_STATE: statePath });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const body = JSON.parse(r.stdout);
    assert.equal(body.result, "PASS");
    assert.equal(body.noop, true);
    assert.equal(body.read_only, true);
    assert.equal(body.issue, "MULT-15");
    assert.match(body.reason, /tfs\.bot_state/);
    assert.equal("templates" in body, false);
    assert.equal("commands" in body, false);
    assert.equal("change" in body, false);
    assert.equal(readFileSync(statePath, "utf8"), initial);
  }
});

test("analysis preflight CLI：省略 registry 自动发现失败 fail-closed；存在配置可运行；错误退出码 64/2/3", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-preflight-err-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root");
  mkdirSync(join(root, "openspec", "changes"), { recursive: true });
  const statePath = join(dir, "state.json");
  writeFileSync(statePath, JSON.stringify({ status: "in_progress", metadata: { "tfs.id": "274945", "tfs.type": "需求" } }), "utf8");
  const base = ["analysis", "preflight", "--issue", "MULT-5", "--workspace-id", "ws-test", "--openspec-root", join(root, "openspec"), "--multica", MOCK, "--module", "app", "--tfs-id", "274945"];
  const isolated = join(dir, "isolated");
  mkdirSync(isolated, { recursive: true });
  const missing = runCli([...base.slice(0, -4), "--multica", MOCK, "--module", "app", "--tfs-id", "274945"], { MOCK_STATE: statePath }, isolated);
  assert.equal(missing.status, 2, missing.stderr + missing.stdout);
  const missingBody = JSON.parse(missing.stdout);
  assert.equal(missingBody.code, "config_missing");
  assert.ok(Array.isArray(missingBody.probes) && missingBody.probes.length > 0);
  assert.ok(missingBody.hint.includes("自动发现"));
  assert.equal("skill_root" in missingBody, false);

  const cfg = join(dir, "registry.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-test" },
    registry: { "r1": { repo_path: "winning-r1", repo_url: "https://secret.example/r1", tfs_project: "Proj 1" } },
  }), "utf8");
  const withCfg = [...base, "--registry-config", cfg];
  const r = runCli(withCfg, { MOCK_STATE: statePath }, isolated);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const body = JSON.parse(r.stdout);
  assert.equal(body.result, "PASS");
  assert.equal(body.change.identity.result, "NOT_FOUND");
  assert.ok(body.openspec_facts.required_artifacts.includes(".openspec.yaml"));
  assert.equal(body.openspec_facts.validate_command, "openspec validate app-corrective-274945 --strict");
  assert.equal(body.openspec_facts.existing, false);
  assert.equal(body.openspec_facts.identity_result, "NOT_FOUND");

  const usage = runCli(["analysis", "preflight", "--issue", "MULT-5"], { MOCK_STATE: statePath });
  assert.equal(usage.status, 64);
  assert.equal(usage.stdout, "");
  const bogus = runCli([...withCfg, "--bogus", "1"], { MOCK_STATE: statePath });
  assert.equal(bogus.status, 64);
  assert.equal(bogus.stdout, "");

  const badCfg = join(dir, "bad.json");
  writeFileSync(badCfg, "{bad", "utf8");
  const regBad = runCli([...base, "--registry-config", badCfg], { MOCK_STATE: statePath });
  assert.equal(regBad.status, 2);
  assert.equal(JSON.parse(regBad.stdout).code, "invalid_registry_config");

  const badKind = runCli([...withCfg, "--change-kind", "other"], { MOCK_STATE: statePath });
  assert.equal(badKind.status, 2);
  assert.equal(JSON.parse(badKind.stdout).code, "invalid_change_kind");
  const badRef = runCli([...withCfg, "--change-ref", "../x"], { MOCK_STATE: statePath });
  assert.equal(badRef.status, 2);
  assert.equal(JSON.parse(badRef.stdout).code, "invalid_change_ref");

  const failState = join(dir, "fail.txt");
  writeFileSync(failState, "9", "utf8");
  const unknown = runCli(withCfg, {
    MOCK_STATE: statePath, MOCK_FAIL_MODE: "empty_stdout", MOCK_FAIL_STATE: failState,
  });
  assert.equal(unknown.status, 3, unknown.stderr + unknown.stdout);
  const ubody = JSON.parse(unknown.stdout);
  assert.equal(ubody.result, "UNKNOWN");
  assert.equal(ubody.read_only, true);
});

test("analysis preflight CLI：输出 skill_root/skills_root/contracts_root/contracts_references_root（.claude/skills 布局）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-preflight-layout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root");
  mkdirSync(join(root, "openspec", "changes"), { recursive: true });
  const statePath = join(dir, "state.json");
  writeFileSync(statePath, JSON.stringify({ status: "in_progress", metadata: { "tfs.id": "274945", "tfs.type": "需求" } }), "utf8");
  const configDir = join(dir, ".claude", "skills", "analysis", "config");
  mkdirSync(configDir, { recursive: true });
  const cfg = join(configDir, "repo-registry.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-test" },
    registry: { "r1": { repo_path: "winning-r1", repo_url: "https://secret.example/r1", tfs_project: "Proj 1" } },
  }), "utf8");
  const r = runCli([
    "analysis", "preflight", "--issue", "MULT-5", "--workspace-id", "ws-test",
    "--openspec-root", join(root, "openspec"), "--registry-config", cfg,
    "--change-kind", "corrective", "--change-ref", "fix-1",
  ], { MOCK_STATE: statePath });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const body = JSON.parse(r.stdout);
  const skillsRoot = join(dir, ".claude", "skills");
  assert.equal(body.skill_root, join(skillsRoot, "analysis"));
  assert.equal(body.skills_root, skillsRoot);
  assert.equal(body.contracts_root, join(skillsRoot, "contracts"));
  assert.equal(body.contracts_references_root, join(skillsRoot, "contracts", "references"));
  assert.ok(Buffer.byteLength(r.stdout, "utf8") <= PREFLIGHT_MAX_BYTES);
});
