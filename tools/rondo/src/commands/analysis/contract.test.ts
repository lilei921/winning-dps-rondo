/**
 * AN-1/AN-2 契约单测：机器 schema/template/命名、intake facts 校验与新鲜度回退。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { validateDraftFields } from "./facts.js";
import {
  buildIntakeFallbackPayload,
  buildIntakeReadPayload,
  INTAKE_FIRST_MISSING_REASON,
} from "./intake.js";
import { parseChangeSchema } from "./change-schema.js";
import {
  analysisSchemaDocument,
  suggestChangeRef,
  templateArtifacts,
  templateCanonicalPaths,
  templateFacts,
  templateOpenSpecCommands,
} from "./contract.js";
import {
  intakeMetadataReasons,
  normalizeIntakeFacts,
  validateIntakeFacts,
  verifyIntakePackage,
  type IntakeFacts,
} from "./intake-facts.js";

test("AN-1 schema：字段/模板/命名/软预算齐备且模板通过 validateDraftFields", () => {
  const doc = analysisSchemaDocument();
  assert.equal(doc.schema_version, "analysis-facts/v1");
  assert.equal(doc.naming.rule, "<module>-<change-kind>-<tfs-id>");
  assert.equal(doc.soft_tool_budget.formal, 35);
  assert.equal(doc.soft_tool_budget.intake, 25);
  assert.equal(doc.soft_tool_budget.unit, "model_request_rounds");
  assert.equal(doc.soft_tool_budget.enforcement, "soft_hint_not_gate");
  assert.ok(doc.commands["analysis run"].includes("--summary-parent"));
  assert.ok(doc.commands["analysis run"].includes("analysis-handoff.json"));
  assert.ok(doc.commands["analysis schema"].includes("--section"));
  assert.ok(doc.commands["analysis preflight"].includes("read_only") || doc.commands["analysis preflight"].includes("只读"));
  assert.ok(doc.commands["analysis triage"].includes("decision∈eligible|needs_human|unsupported"));
  assert.ok(doc.commands["analysis triage"].includes("--section triage_schema"));
  assert.ok(doc.commands["analysis repos"].includes("--config"));
  assert.ok(doc.metadata_keys["analysis.conclusion"].includes("openspec/changes/<change_ref>/analysis-handoff.json"));
  assert.ok(doc.read_discipline.some((r) => r.includes("模型请求轮次")));
  assert.ok(doc.read_discipline.some((r) => r.includes("--section")));
  assert.ok(doc.read_discipline.some((r) => r.includes("禁止读取 rondo 打包 dist")));
  assert.ok(doc.read_discipline.some((r) => r.includes("3–5") && r.includes("并行")));
  assert.ok(doc.read_discipline.some((r) => r.includes("≤80") && r.includes("4KB")));
  assert.ok(doc.read_discipline.some((r) => r.includes("2 轮") && r.includes("18–20")));
  assert.ok(doc.read_discipline.some((r) => r.includes("openspec/changes/<other>")));
  assert.ok(doc.read_discipline.some((r) => r.includes("templates")));
  assert.ok(doc.approval_scope_schema && typeof doc.approval_scope_schema === "object");
  assert.ok(doc.field_notes && typeof doc.field_notes === "object");
  for (const key of ["verify_agent", "ai_review", "conclusion", "approval_scope", "gate"]) {
    assert.equal(typeof (doc.field_notes as Record<string, unknown>)[key], "string");
  }
  assert.ok(doc.field_notes.conclusion.includes("open_decisions"));
  assert.equal(((doc.facts_schema as { properties: Record<string, { type?: string }> }).properties.approval_scope.type), "object");
  assert.equal(doc.tool_output_limit.max_lines, 80);
  assert.equal(doc.tool_output_limit.max_bytes, 4096);
  assert.equal(doc.templates.intentional.facts.ai_review?.findings_ref, "openspec/changes/change-intentional-0000/review/ai-review.md");
  assert.ok(doc.templates.intentional.artifacts["design.md"]);
  assert.ok(doc.templates.intentional.artifacts["review/ai-review.md"]);
  assert.ok(doc.templates.intentional.artifacts["specs/<capability>/spec.md"]);
  assert.ok(doc.templates.intentional.artifacts["analysis-handoff.json"]);
  const paths = templateCanonicalPaths("app-intentional-123");
  assert.equal(paths.facts_path, "openspec/changes/app-intentional-123/analysis-handoff.json");
  assert.equal(paths.ai_review_path, "openspec/changes/app-intentional-123/review/ai-review.md");
  assert.equal(paths.gate_result_path, "openspec/changes/app-intentional-123/logs/analysis-gate-result.json");
  assert.deepEqual(templateOpenSpecCommands("intentional", "app-intentional-123"), [
    "openspec new change app-intentional-123 --schema intentional-change --json",
    "openspec validate app-intentional-123 --strict",
  ]);
  assert.ok(doc.intake_schema.contract.includes("analysis-intake-facts-contract.md"));
  assert.ok("analysis.intake_facts" in doc.metadata_keys);
  assert.deepEqual(doc.intake_schema.read_response.fields, ["usable", "fallback_required", "first_intake", "reasons"]);
  assert.ok(doc.intake_schema.optional_in_triage.includes("可选"));
  assert.equal(doc.triage_schema.schema_version, "analysis-triage/v1");
  assert.equal(doc.triage_schema.field_rules.schema, "analysis-triage/v1");
  assert.deepEqual([...doc.triage_schema.entry_statuses], ["backlog", "todo", "in_progress", "blocked"]);
  assert.equal(doc.triage_schema.exit_codes["0"], "PASS/NOOP/dry-run");
  assert.equal(doc.exit_codes["0"], "PASS/NOOP/dry-run");
  assert.equal(doc.read_discipline.length, 6);
  assert.ok(doc.read_discipline.some((r) => r.includes("<=15") || r.includes("≤15")));
  assert.ok(doc.read_discipline.some((r) => r.includes("rondo analysis triage")));

  const corrective = templateFacts("corrective", "app-corrective-123");
  assert.deepEqual(validateDraftFields(corrective, "corrective-change"), []);
  assert.equal(corrective.ai_review, undefined);
  const correctiveArtifacts = templateArtifacts("corrective", "app-corrective-123");
  assert.equal(parseChangeSchema(correctiveArtifacts[".openspec.yaml"]), "corrective-change");
  for (const marker of [/expected/i, /root\s*cause/i, /fix\s*strategy/i, /regression\s*scope/i]) {
    assert.match(correctiveArtifacts["proposal.md"], marker);
  }
  assert.match(correctiveArtifacts["tasks.md"], /- \[ \]/);
  assert.match(correctiveArtifacts["tasks.md"], /Verification/);

  const intentional = templateFacts("intentional", "app-intentional-123");
  assert.deepEqual(validateDraftFields(intentional), []);
  assert.equal(intentional.ai_review?.verdict, "NEEDS_REVISION");
  assert.equal(intentional.ai_review?.findings_ref, "openspec/changes/app-intentional-123/review/ai-review.md");
  assert.ok(validateDraftFields(intentional, "intentional-change").some((m) => m.includes("NEEDS_REVISION")));
  assert.deepEqual(validateDraftFields({
    ...intentional,
    ai_review: { verdict: "APPROVED", findings_ref: intentional.ai_review!.findings_ref },
  }, "intentional-change"), []);
  const intentionalArtifacts = templateArtifacts("intentional", "app-intentional-123");
  assert.equal(parseChangeSchema(intentionalArtifacts[".openspec.yaml"]), "intentional-change");
  assert.match(intentionalArtifacts["specs/<capability>/spec.md"], /Requirement/);
  assert.match(intentionalArtifacts["specs/<capability>/spec.md"], /Scenario/);
  assert.ok(intentionalArtifacts["tasks.md"].includes("验证") || intentionalArtifacts["tasks.md"].includes("Verification"));
  assert.deepEqual(Object.keys(intentionalArtifacts).sort(), [
    ".openspec.yaml", "analysis-handoff.json", "design.md", "proposal.md",
    "review/ai-review.md", "specs/<capability>/spec.md", "tasks.md",
  ]);
});

test("AN-3 命名：确定性 <module>-<change-kind>-<tfs-id>（module 归一为 slug）", () => {
  assert.equal(suggestChangeRef({ module: "Data Service/Project", changeKind: "corrective", tfsId: "274945" }),
    "data-service-project-corrective-274945");
  assert.equal(suggestChangeRef({ module: "app", changeKind: "intentional", tfsId: "A-1" }),
    "app-intentional-A-1");
  assert.throws(() => suggestChangeRef({ module: "---", changeKind: "corrective", tfsId: "1" }));
  assert.throws(() => suggestChangeRef({ module: "app", changeKind: "corrective", tfsId: "---" }));
});

const VALID_INTAKE = {
  schema: "analysis-intake/v1",
  tfs_id: "274945",
  source_revision: "2026-12-17T02:00:00Z",
  suggested_goal: "为后端 ApiProjectService 6 个 public 方法补 JavaDoc",
  candidates: [
    {
      repo_id: "dps-backend",
      repo_path: "winning-dps-df-dataservice",
      commit: "0123456789abcdef0123456789abcdef01234567",
      scope: "in_gap",
      evidence: [
        { path: "src/main/java/ApiProjectService.java", note: "6 个 public 方法无 JavaDoc", lines: [10, 80] },
      ],
    },
  ],
  open_questions: [],
};

test("AN-2 intake 校验：合法通过；未知字段/非法 commit/路径穿越/枚举/行范围拒绝", () => {
  assert.deepEqual(validateIntakeFacts(VALID_INTAKE), []);
  assert.ok(validateIntakeFacts({ ...VALID_INTAKE, extra: 1 }).some((m) => m.includes("extra")));
  assert.ok(validateIntakeFacts({ ...VALID_INTAKE, schema: "analysis-intake/v0" }).some((m) => m.includes("schema")));
  assert.ok(validateIntakeFacts({ ...VALID_INTAKE, candidates: [] }).some((m) => m.includes("candidates")));

  const badCommit = {
    ...VALID_INTAKE,
    candidates: [{ ...VALID_INTAKE.candidates[0], commit: "abc123" }],
  };
  assert.ok(validateIntakeFacts(badCommit).some((m) => m.includes("commit")));

  for (const badPath of ["../secret.txt", "a/../b", "/abs/path", "a\\b", "C:/x"]) {
    const bad = {
      ...VALID_INTAKE,
      candidates: [{ ...VALID_INTAKE.candidates[0], evidence: [{ path: badPath, note: "x" }] }],
    };
    assert.ok(validateIntakeFacts(bad).some((m) => m.includes("evidence[0].path")), `path 应被拒绝: ${badPath}`);
  }
  const badScope = {
    ...VALID_INTAKE,
    candidates: [{ ...VALID_INTAKE.candidates[0], scope: "other" }],
  };
  assert.ok(validateIntakeFacts(badScope).some((m) => m.includes("scope")));
  const badLines = {
    ...VALID_INTAKE,
    candidates: [{ ...VALID_INTAKE.candidates[0], evidence: [{ path: "a.java", note: "x", lines: [5, 2] }] }],
  };
  assert.ok(validateIntakeFacts(badLines).some((m) => m.includes("lines")));
});

test("AN-2 只读回执 builder：first_intake 区分首次缺失与非法/过期", () => {
  const missing = buildIntakeFallbackPayload({
    issue: "MULT-1",
    schemaVersion: "analysis-intake/v1",
    metadataKey: "analysis.intake_facts",
    reasons: [INTAKE_FIRST_MISSING_REASON],
    firstIntake: true,
  });
  assert.equal(missing.result, "PASS");
  assert.equal(missing.usable, false);
  assert.equal(missing.fallback_required, true);
  assert.equal(missing.first_intake, true);
  assert.equal("tfs_id" in missing, false);
  assert.deepEqual(missing.reasons, [INTAKE_FIRST_MISSING_REASON]);

  const pkg = normalizeIntakeFacts(VALID_INTAKE);
  const invalid = buildIntakeFallbackPayload({
    issue: "MULT-1",
    schemaVersion: "analysis-intake/v1",
    metadataKey: "analysis.intake_facts",
    reasons: ["analysis.intake_facts 字段非法: x"],
    firstIntake: false,
    pkg,
  });
  assert.equal(invalid.first_intake, false);
  assert.equal(invalid.usable, false);
  assert.equal(invalid.fallback_required, true);
  assert.equal(invalid.tfs_id, "274945");
  assert.equal((invalid.candidates as unknown[]).length, 1);

  const read = buildIntakeReadPayload({
    issue: "MULT-1",
    metadataKey: "analysis.intake_facts",
    pkg,
    verdict: { usable: true, reasons: [] },
    metadataReasons: [],
  });
  assert.equal(read.first_intake, false);
  assert.equal(read.usable, true);
  assert.equal(read.fallback_required, false);
  assert.equal(read.schema_version, "analysis-intake/v1");
  assert.equal(read.tfs_id, "274945");
});

test("AN-2 intake 规范化：固定键序、trim、open_questions 缺省 []，幂等", () => {
  const raw = {
    open_questions: ["是否需要补前端注释？"],
    candidates: VALID_INTAKE.candidates,
    suggested_goal: "  goal  ",
    source_revision: " rev1 ",
    tfs_id: " 274945 ",
    schema: "analysis-intake/v1",
  };
  const norm = normalizeIntakeFacts(raw);
  assert.equal(norm.tfs_id, "274945");
  assert.equal(norm.source_revision, "rev1");
  assert.equal(norm.suggested_goal, "goal");
  assert.deepEqual(Object.keys(norm), [
    "schema", "tfs_id", "source_revision", "suggested_goal", "candidates", "open_questions",
  ]);
  const again = normalizeIntakeFacts(JSON.parse(JSON.stringify(norm)));
  assert.equal(JSON.stringify(again), JSON.stringify(norm));
  const withoutQuestions = normalizeIntakeFacts({ ...VALID_INTAKE, open_questions: undefined });
  assert.deepEqual(withoutQuestions.open_questions, []);
});

test("AN-2 来源漂移：tfs.id / tfs.changed_at 与事实包不一致即过期", () => {
  const pkg = normalizeIntakeFacts({ ...VALID_INTAKE, tfs_changed_at: "2026-12-17T02:00:00Z" });
  assert.deepEqual(intakeMetadataReasons(pkg, {
    "tfs.id": "274945",
    "tfs.changed_at": "2026-12-17T02:00:00Z",
  }), []);
  assert.ok(intakeMetadataReasons(pkg, { "tfs.id": "999", "tfs.changed_at": "2026-12-17T02:00:00Z" })
    .some((r) => r.includes("tfs.id")));
  assert.ok(intakeMetadataReasons(pkg, { "tfs.id": "274945", "tfs.changed_at": "2026-12-18T00:00:00Z" })
    .some((r) => r.includes("来源版本") || r.includes("tfs_changed_at")));
});

function runGit(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

test("AN-2 新鲜度核验：commit/证据路径有效 → usable；证据变更或 HEAD 改写 → fail-closed 回退", (t) => {
  const work = mkdtempSync(join(tmpdir(), "rondo-intake-verify-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const rootRepo = join(work, "root");
  const appRepo = join(work, "app");
  mkdirSync(join(rootRepo, "docs", "config"), { recursive: true });
  mkdirSync(join(appRepo, "src"), { recursive: true });
  writeFileSync(join(rootRepo, "docs", "config", "repo-context.yaml"), [
    'version: "0.7.0"',
    "schema:",
    "  repo_type_values: [root-workspace, backend]",
    "repos:",
    "  - repo_id: app",
    "    repo_type: backend",
    "    repo_path: app",
    "    repo_url: https://tfs.example/_git/app",
    "    responsibility: app",
    "    keywords: []",
    "    not_responsible_for: []",
    "",
  ].join("\n"));

  runGit(appRepo, ["init"]);
  runGit(appRepo, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(appRepo, "src", "A.java"), "class A { void m() {} }\n");
  runGit(appRepo, ["add", "."]);
  runGit(appRepo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);
  const commit = runGit(appRepo, ["rev-parse", "HEAD"]);

  const pkg: IntakeFacts = normalizeIntakeFacts({
    ...VALID_INTAKE,
    candidates: [{
      repo_id: "app",
      repo_path: "app",
      commit,
      scope: "in_gap",
      evidence: [{ path: "src/A.java", note: "缺少注释", lines: [1, 1] }],
    }],
  });
  const meta = { "tfs.id": "274945" };

  const ok = verifyIntakePackage(pkg, rootRepo, meta);
  assert.equal(ok.usable, true, ok.reasons.join("; "));

  // 证据路径自 commit 后变更 → 过期回退
  writeFileSync(join(appRepo, "src", "A.java"), "class A { /** doc */ void m() {} }\n");
  runGit(appRepo, ["add", "."]);
  runGit(appRepo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "change"]);
  const stale = verifyIntakePackage(pkg, rootRepo, meta);
  assert.equal(stale.usable, false);
  assert.ok(stale.reasons.some((r) => r.includes("已变更")));

  // commit 不存在 → 过期；repo-context 不匹配 → 过期；元数据漂移 → 过期
  const missingCommit = verifyIntakePackage({
    ...pkg,
    candidates: [{ ...pkg.candidates[0], commit: "ffffffffffffffffffffffffffffffffffffffff" }],
  }, rootRepo, meta);
  assert.equal(missingCommit.usable, false);
  const badRepo = verifyIntakePackage({
    ...pkg,
    candidates: [{ ...pkg.candidates[0], repo_id: "unknown" }],
  }, rootRepo, meta);
  assert.equal(badRepo.usable, false);
  assert.ok(badRepo.reasons.some((r) => r.includes("repo-context")));
  const drift = verifyIntakePackage(pkg, rootRepo, { "tfs.id": "999" });
  assert.equal(drift.usable, false);
});
