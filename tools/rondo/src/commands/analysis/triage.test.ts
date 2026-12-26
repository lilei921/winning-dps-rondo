/**
 * analysis triage 单测（MULT-3 准入轮优化 P0-2）：
 * 影子 noop / 目标解析 / 单次交接与预期 Run / 评论幂等 / 断点与不确定响应 /
 * INPUT 校验 / dry-run 零写 / 可选 facts / 工作区与入口态守卫。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommentRecord, IssueRecord, IssueRunRecord } from "../../clients/multica.js";
import { normalizeIntakeFacts, type IntakeFacts } from "./intake-facts.js";
import { readIntakeFacts } from "./intake.js";
import { PreconditionError } from "./facts.js";
import type { PersonalAdmissionInput, PersonalAdmissionResult } from "./personal-admission.js";
import {
  ANALYSIS_AGENT_NAME,
  BUG_FIX_AGENT_NAME,
  executeTriage,
  isBotSharedWorkspaceConfig,
  isExpectedTriageRun,
  normalizeTriageDecision,
  planTriageHandoff,
  planTriageTarget,
  readTriageDecisionFile,
  resolveUniqueAgentId,
  topLevelNoteCommentMatches,
  validateTriageDecision,
  validateUnsupportedStatusCatalog,
  type TriageDecision,
  type TriageDeps,
  type TriageOutcome,
  type TriageRegistryConfig,
  type TriageTarget,
} from "./triage.js";

const NOTE = "/note 【bot 准入决策】\ndecision=eligible\ntfs=100\nrationale=需求已明确";

const BASE_DECISION = {
  schema: "analysis-triage/v1",
  tfs_id: "100",
  decision: "eligible",
  note: NOTE,
  rationale: "需求已明确",
  facts: ["Issue 正文给出目标"],
  evidence_refs: ["TFS#100"],
};

function decision(over: Record<string, unknown> = {}): TriageDecision {
  return normalizeTriageDecision({ ...BASE_DECISION, ...over });
}

const VALID_FACTS_RAW = {
  schema: "analysis-intake/v1",
  tfs_id: "100",
  source_revision: "2026-12-17T02:00:00Z",
  suggested_goal: "为 ApiProjectService 补 JavaDoc",
  candidates: [
    {
      repo_id: "dps-backend",
      repo_path: "winning-dps-df-dataservice",
      commit: "0123456789abcdef0123456789abcdef01234567",
      scope: "in_gap",
      evidence: [{ path: "src/main/java/ApiProjectService.java", note: "6 个方法缺注释", lines: [10, 80] }],
    },
  ],
  open_questions: [],
};

function facts(over: Record<string, unknown> = {}): IntakeFacts {
  return normalizeIntakeFacts({ ...VALID_FACTS_RAW, ...over, tfs_id: "100" });
}

interface HarnessOpts {
  issue?: Partial<IssueRecord>;
  meta?: Record<string, string>;
  agents?: Array<{ id?: string; name?: string }>;
  statuses?: unknown;
  comments?: CommentRecord[];
  runs?: IssueRunRecord[];
  cfg?: TriageRegistryConfig | null;
  decision?: TriageDecision;
  facts?: IntakeFacts;
  dryRun?: boolean;
  workspaceId?: string;
  pollAttempts?: number;
  pollDelayMs?: number;
  updateBehavior?: "apply" | "noapply";
  statusBehavior?: "apply" | "noapply";
  spawnRuns?: false | ((assignee: string) => IssueRunRecord[] | null);
  addCommentBehavior?: "normal" | "noop";
  afterAddComment?: (state: HarnessState) => void;
  personalGuard?: (input: PersonalAdmissionInput) => Promise<PersonalAdmissionResult>;
}

interface HarnessState {
  issue: IssueRecord;
  meta: Record<string, string>;
  comments: CommentRecord[];
  runs: IssueRunRecord[];
}

const DEFAULT_CFG: TriageRegistryConfig = {
  runtime: { workspace_id: "ws-1", delivery_squad_id: "squad-delivery", multica_cli: "multica" },
  sync: { service_account: "AI003" },
};

const PERSONAL_CFG: TriageRegistryConfig = {
  runtime: DEFAULT_CFG.runtime,
};

function personalGuardResult(
  over: Partial<PersonalAdmissionResult> = {},
): (input: PersonalAdmissionInput) => Promise<PersonalAdmissionResult> {
  return async () => ({
    status: "clear",
    tags_removed: [],
    reassigned: false,
    comment_added: false,
    ...over,
  });
}

async function setup(opts: HarnessOpts = {}) {
  const state: HarnessState = {
    issue: {
      id: "issue-1",
      identifier: "MULT-1",
      status: "backlog",
      assignee_id: "agent-analysis",
      ...(opts.issue ?? {}),
    },
    meta: {
      "tfs.id": "100",
      "tfs.type": "需求",
      ...(opts.meta ?? {}),
    },
    comments: [...(opts.comments ?? [])],
    runs: [
      { id: "run-baseline", status: "completed", agent_id: "agent-analysis" },
      ...(opts.runs ?? []),
    ],
  };
  const calls: string[] = [];
  const counters = {
    addComment: 0,
    updateHandoff: 0,
    status: 0,
    metadata: 0,
    sleep: 0,
    listRuns: 0,
    listStatuses: 0,
  };
  let runSeq = 0;
  const agents = opts.agents ?? [
    { id: "agent-analysis", name: ANALYSIS_AGENT_NAME },
    { id: "agent-bug", name: BUG_FIX_AGENT_NAME },
  ];
  const statuses = opts.statuses ?? [{ key: "unsupported", category: "cancelled", name: "不支持" }];
  const spawnRuns = opts.spawnRuns === undefined
    ? (assignee: string): IssueRunRecord[] => {
        runSeq += 1;
        return [{ id: `run-new-${runSeq}`, status: "running", agent_id: assignee, squad_id: assignee }];
      }
    : opts.spawnRuns === false
      ? (): IssueRunRecord[] => []
      : opts.spawnRuns;
  const deps: TriageDeps = {
    config: "cfg" in opts ? opts.cfg ?? null : DEFAULT_CFG,
    getIssue: () => {
      calls.push("getIssue");
      return { ...state.issue };
    },
    listMetadata: () => {
      calls.push("listMetadata");
      return { ...state.meta };
    },
    listComments: () => {
      calls.push("listComments");
      return state.comments.map((c) => ({ ...c }));
    },
    listAgents: () => {
      calls.push("listAgents");
      return agents;
    },
    listIssueStatuses: () => {
      counters.listStatuses += 1;
      calls.push("listIssueStatuses");
      return statuses;
    },
    listIssueRuns: () => {
      counters.listRuns += 1;
      calls.push("listIssueRuns");
      return state.runs.map((r) => ({ ...r }));
    },
    addCommentContent: (_issueId, content) => {
      counters.addComment += 1;
      calls.push("addComment");
      if (opts.addCommentBehavior === "noop") return "c-ignored";
      const id = `c-new-${counters.addComment}`;
      state.comments.push({ id, content });
      opts.afterAddComment?.(state);
      return id;
    },
    setMetadata: (_issueId, key, value) => {
      counters.metadata += 1;
      calls.push(`setMetadata:${key}`);
      state.meta[key] = value;
    },
    setStatusNoStart: (_issueId, status) => {
      counters.status += 1;
      calls.push(`setStatus:${status}`);
      if (opts.statusBehavior !== "noapply") state.issue.status = status;
    },
    updateIssueHandoff: (_issueId, status, assigneeId) => {
      counters.updateHandoff += 1;
      calls.push(`updateHandoff:${status}:${assigneeId}`);
      if (opts.updateBehavior === "noapply") return;
      state.issue.status = status;
      state.issue.assignee_id = assigneeId;
      const spawned = spawnRuns(assigneeId);
      if (spawned) state.runs.push(...spawned);
    },
    guardPersonal: opts.personalGuard,
    sleep: (ms) => {
      counters.sleep += 1;
      calls.push(`sleep:${ms}`);
    },
  };
  const outcome = await executeTriage({
    issue: "MULT-1",
    workspaceId: opts.workspaceId ?? "ws-1",
    decision: opts.decision ?? decision(),
    facts: opts.facts,
    dryRun: opts.dryRun ?? false,
    pollAttempts: opts.pollAttempts ?? 1,
    pollDelayMs: opts.pollDelayMs ?? 0,
  }, deps);
  return { outcome, state, calls, counters };
}

function stepOf(outcome: TriageOutcome, name: string): Record<string, unknown> | undefined {
  const steps = outcome.body.steps as Array<Record<string, unknown>>;
  return steps.find((s) => s.step === name);
}

test("P0-2 decision 严格校验：未知字段/缺字段/枚举/空证据/needs_human/open_questions 拒绝", async () => {
  assert.deepEqual(validateTriageDecision(BASE_DECISION), []);
  assert.ok(validateTriageDecision({ ...BASE_DECISION, extra: 1 }).some((m) => m.includes("extra")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, schema: "analysis-triage/v0" }).some((m) => m.includes("schema")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, rationale: "  " }).some((m) => m.includes("rationale")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, note: "不是 /note 开头" }).some((m) => m.includes("/note")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, facts: [] }).some((m) => m.includes("facts")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, evidence_refs: [""] }).some((m) => m.includes("evidence_refs")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, tfs_id: null }).some((m) => m.includes("tfs_id")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, tfs_changed_at: "" }).some((m) => m.includes("tfs_changed_at")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, decision: "other" }).some((m) => m.includes("decision")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, unknowns: ["ok", ""] }).some((m) => m.includes("unknowns")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, candidate_repositories: [1] }).some((m) => m.includes("candidate_repositories")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, candidate_repositories: [{}] }).some((m) => m.includes("candidate_repositories")));
  assert.deepEqual(validateTriageDecision({
    ...BASE_DECISION,
    candidate_repositories: ["repo-a", { repo_id: "repo-b", scope: "unknown" }],
    unknowns: ["仍缺入口说明"],
    supersedes: null,
    resume_ref: "MULT-9",
  }), []);

  assert.ok(validateTriageDecision({ ...BASE_DECISION, decision: "needs_human" }).some((m) => m.includes("open_questions")));
  assert.ok(validateTriageDecision({
    ...BASE_DECISION, decision: "needs_human", open_questions: ["  "],
  }).some((m) => m.includes("open_questions")));
  assert.deepEqual(validateTriageDecision({
    ...BASE_DECISION, decision: "needs_human", open_questions: ["是否包含前端？"],
  }), []);

  assert.ok(validateTriageDecision({ ...BASE_DECISION, supersedes: "" }).some((m) => m.includes("supersedes")));
  assert.ok(validateTriageDecision({ ...BASE_DECISION, resume_ref: 1 }).some((m) => m.includes("resume_ref")));

  const normalized = decision({
    tfs_id: " 100 ",
    rationale: "  需求明确  ",
    facts: [" 事实A "],
    evidence_refs: [" TFS#100 "],
    unknowns: [" 未知A "],
  });
  assert.equal(normalized.tfs_id, "100");
  assert.equal(normalized.rationale, "需求明确");
  assert.deepEqual(normalized.facts, ["事实A"]);
  assert.equal(normalized.note, NOTE);
  assert.throws(() => normalizeTriageDecision({ ...BASE_DECISION, extra: 1 }), /triage decision 非法/);
});

test("P0-2 文件入口：decision/facts 非法 JSON 与字段非法拒绝（PreconditionError）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-triage-"));
  try {
    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{not json", "utf8");
    assert.throws(() => readTriageDecisionFile(badJson), (e: unknown) => e instanceof PreconditionError);
    assert.throws(() => readIntakeFacts(badJson), (e: unknown) => e instanceof PreconditionError);

    const badField = join(dir, "decision.json");
    writeFileSync(badField, JSON.stringify({ ...BASE_DECISION, extra: true }), "utf8");
    assert.throws(() => readTriageDecisionFile(badField), (e: unknown) =>
      e instanceof PreconditionError && /extra/.test(e.message));

    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify(BASE_DECISION), "utf8");
    assert.equal(readTriageDecisionFile(good).decision, "eligible");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-2 影子免动：含 tfs.bot_state（任意值）零写 PASS noop exit 0", async () => {
  for (const value of ["review", "", "running"]) {
    const { outcome, counters, state } = await setup({
      issue: { status: "analysis_review", assignee_id: "someone-else" },
      meta: { "tfs.bot_state": value },
      decision: decision({ tfs_id: "999" }),
    });
    assert.equal(outcome.exit, 0);
    assert.equal(outcome.body.result, "PASS");
    assert.equal(outcome.body.noop, true);
    assert.ok(String(outcome.body.reason).includes("tfs.bot_state"));
    assert.equal(stepOf(outcome, "shadow")?.status, "noop");
    assert.equal(counters.addComment + counters.updateHandoff + counters.status + counters.metadata, 0);
    assert.equal(state.issue.status, "analysis_review");
  }
});

test("P0-2 eligible 需求：单次 update(status=todo + delivery_squad_id) + 评论一次 + 预期 Run 匹配", async () => {
  const { outcome, counters, state, calls } = await setup({ pollAttempts: 3 });
  assert.equal(outcome.exit, 0);
  assert.equal(outcome.body.result, "PASS");
  assert.equal(outcome.body.dry_run, false);
  assert.equal(stepOf(outcome, "comment")?.status, "posted");
  assert.equal(stepOf(outcome, "intake_facts")?.status, "skipped");
  assert.equal(stepOf(outcome, "handoff")?.status, "updated");
  assert.equal(stepOf(outcome, "verify_run")?.status, "ok");
  assert.equal(stepOf(outcome, "verify_run")?.expected_run_id, "run-new-1");
  assert.equal(outcome.body.comment_id, "c-new-1");
  const handoff = outcome.body.handoff as Record<string, unknown>;
  assert.equal(handoff.target_type, "squad");
  assert.equal(handoff.target_id, "squad-delivery");
  assert.equal(handoff.status_to, "todo");
  assert.equal(handoff.assignee_id, "squad-delivery");
  assert.equal(handoff.expected_run_id, "run-new-1");
  assert.equal(counters.addComment, 1);
  assert.equal(counters.updateHandoff, 1);
  assert.equal(counters.status, 0);
  assert.equal(counters.metadata, 0);
  assert.deepEqual(calls.filter((c) => c.startsWith("updateHandoff:")), ["updateHandoff:todo:squad-delivery"]);
  assert.equal(state.issue.status, "todo");
  assert.equal(state.issue.assignee_id, "squad-delivery");
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].content, NOTE);
});

test("P0-2 eligible Bug：唯一解析 Bug Fix Agent；缺失/重复均 FAIL 零写", async () => {
  const ok = await setup({
    meta: { "tfs.type": "Bug" },
  });
  assert.equal(ok.outcome.exit, 0);
  assert.equal(ok.counters.updateHandoff, 1);
  assert.deepEqual(ok.calls.filter((c) => c.startsWith("updateHandoff:")), ["updateHandoff:todo:agent-bug"]);
  const handoff = ok.outcome.body.handoff as Record<string, unknown>;
  assert.equal(handoff.target_type, "agent");
  assert.equal(handoff.target_id, "agent-bug");
  assert.equal(handoff.target_name, BUG_FIX_AGENT_NAME);
  assert.equal(handoff.expected_run_id, "run-new-1");

  const missing = await setup({
    meta: { "tfs.type": "Bug" },
    agents: [{ id: "agent-analysis", name: ANALYSIS_AGENT_NAME }],
  });
  assert.equal(missing.outcome.exit, 2);
  assert.equal(missing.outcome.body.result, "FAIL");
  assert.ok(String(missing.outcome.body.reason).includes(BUG_FIX_AGENT_NAME));
  assert.equal(missing.counters.addComment + missing.counters.updateHandoff + missing.counters.metadata, 0);

  const dup = await setup({
    meta: { "tfs.type": "Bug" },
    agents: [
      { id: "agent-analysis", name: ANALYSIS_AGENT_NAME },
      { id: "agent-bug-1", name: BUG_FIX_AGENT_NAME },
      { id: "agent-bug-2", name: BUG_FIX_AGENT_NAME },
    ],
  });
  assert.equal(dup.outcome.exit, 2);
  assert.ok(String(dup.outcome.body.reason).includes("唯一匹配"));
  assert.equal(dup.counters.addComment + dup.counters.updateHandoff, 0);

  assert.throws(
    () => resolveUniqueAgentId([{ id: "", name: BUG_FIX_AGENT_NAME }], BUG_FIX_AGENT_NAME),
    /唯一匹配/,
  );
  assert.throws(
    () => planTriageTarget({
      decision: "eligible",
      tfsType: "Task",
      agents: [{ id: "agent-analysis", name: ANALYSIS_AGENT_NAME }],
      deliverySquadId: "squad-delivery",
    }),
    /缺失或不支持/,
  );
});

test("P0-2 needs_human：open_questions 必填且 blocked 不改负责人（--no-start）", async () => {
  const d = decision({ decision: "needs_human", open_questions: ["是否包含前端改动？"] });
  const { outcome, counters, state } = await setup({ decision: d });
  assert.equal(outcome.exit, 0);
  assert.equal(counters.status, 1);
  assert.equal(counters.updateHandoff, 0);
  assert.equal(state.issue.status, "blocked");
  assert.equal(state.issue.assignee_id, "agent-analysis");
  assert.equal(stepOf(outcome, "handoff")?.status_to, "blocked");
  assert.equal(stepOf(outcome, "verify_run")?.new_runs, 0);
  const handoff = outcome.body.handoff as Record<string, unknown>;
  assert.equal(handoff.target_type, "none");
  assert.equal(handoff.status_to, "blocked");
  assert.equal(handoff.assignee_id, "agent-analysis");
  assert.equal((outcome.body.handoff as Record<string, unknown>).expected_run_id, undefined);
});

test("P0-2 unsupported：校验工作区状态表 unsupported category 终态后写入", async () => {
  const ok = await setup({ decision: decision({ decision: "unsupported" }) });
  assert.equal(ok.outcome.exit, 0);
  assert.equal(ok.counters.listStatuses, 1);
  assert.equal(ok.counters.status, 1);
  assert.equal(ok.counters.updateHandoff, 0);
  assert.equal(ok.state.issue.status, "unsupported");
  assert.equal(ok.state.issue.assignee_id, "agent-analysis");
  assert.equal(stepOf(ok.outcome, "handoff")?.status_to, "unsupported");
  assert.equal(stepOf(ok.outcome, "verify_run")?.new_runs, 0);

  const missing = await setup({
    decision: decision({ decision: "unsupported" }),
    statuses: [{ key: "todo", category: "started" }],
  });
  assert.equal(missing.outcome.exit, 2);
  assert.ok(String(missing.outcome.body.reason).includes("缺少 unsupported"));
  assert.equal(missing.counters.status + missing.counters.addComment, 0);

  const wrongCategory = await setup({
    decision: decision({ decision: "unsupported" }),
    statuses: [{ key: "unsupported", category: "started" }],
  });
  assert.equal(wrongCategory.outcome.exit, 2);
  assert.ok(String(wrongCategory.outcome.body.reason).includes("非终态"));
  assert.equal(wrongCategory.counters.status + wrongCategory.counters.addComment, 0);

  assert.throws(() => validateUnsupportedStatusCatalog(null), /不可解析/);
  assert.throws(() => validateUnsupportedStatusCatalog({ statuses: [] }), /缺少 unsupported/);
  assert.throws(() => validateUnsupportedStatusCatalog([
    { key: "unsupported", category: "closed" },
    { key: "unsupported", category: "cancelled" },
  ]), /不唯一/);
  assert.deepEqual(
    validateUnsupportedStatusCatalog([{ key: "unsupported", category: "Closed" }]),
    { key: "unsupported", category: "closed" },
  );
});

test("P0-2 前置守卫：tfs 版本一致、入口态、工作区配置、负责人 Analysis Agent", async () => {
  const tfsMismatch = await setup({ decision: decision({ tfs_id: "999" }) });
  assert.equal(tfsMismatch.outcome.exit, 2);
  assert.ok(String(tfsMismatch.outcome.body.reason).includes("tfs_id"));
  assert.equal(tfsMismatch.counters.addComment + tfsMismatch.counters.updateHandoff, 0);

  const changedMismatch = await setup({ decision: decision({ tfs_changed_at: "2026-12-17T03:00:00Z" }) });
  assert.equal(changedMismatch.outcome.exit, 2);
  assert.ok(String(changedMismatch.outcome.body.reason).includes("tfs_changed_at"));
  assert.equal(changedMismatch.counters.addComment, 0);

  const changedOk = await setup({
    issue: { assignee_id: "agent-analysis" },
    meta: { "tfs.changed_at": "2026-12-17T03:00:00Z" },
    decision: decision({ tfs_changed_at: "2026-12-17T03:00:00Z" }),
  });
  assert.equal(changedOk.outcome.exit, 0);

  const noTfsId = await setup({ meta: { "tfs.id": "" } });
  assert.equal(noTfsId.outcome.exit, 2);
  assert.ok(String(noTfsId.outcome.body.reason).includes("tfs.id"));
  assert.equal(noTfsId.counters.addComment, 0);

  for (const status of ["analysis_review", "done", "cancelled"]) {
    const entry = await setup({ issue: { status } });
    assert.equal(entry.outcome.exit, 2, `status=${status} 应拒绝`);
    assert.ok(String(entry.outcome.body.reason).includes("入口态"));
    assert.equal(entry.counters.addComment + entry.counters.updateHandoff + entry.counters.status, 0);
  }

  const wsMismatch = await setup({ workspaceId: "ws-2" });
  assert.equal(wsMismatch.outcome.exit, 2);
  assert.ok(String(wsMismatch.outcome.body.reason).includes("workspace_id"));
  assert.equal(wsMismatch.counters.addComment, 0);

  const missingConfig = await setup({ cfg: null });
  assert.equal(missingConfig.outcome.exit, 2);
  assert.ok(String(missingConfig.outcome.body.reason).includes("无法判定"));
  assert.equal(missingConfig.counters.addComment + missingConfig.counters.updateHandoff + missingConfig.counters.status, 0);
  for (const cfg of [
    null,
    { runtime: { workspace_id: "ws-1" } },
    { runtime: { workspace_id: "ws-1" }, sync: {} },
    { runtime: { workspace_id: "ws-1" }, sync: { service_account: "  " } },
  ] as Array<TriageRegistryConfig | null>) {
    assert.equal(isBotSharedWorkspaceConfig(cfg), false);
  }

  const missingPersonalGuard = await setup({ cfg: { runtime: DEFAULT_CFG.runtime } });
  assert.equal(missingPersonalGuard.outcome.exit, 2);
  assert.ok(String(missingPersonalGuard.outcome.body.reason).includes("TFS 准入守卫不可用"));
  assert.equal(missingPersonalGuard.counters.addComment + missingPersonalGuard.counters.updateHandoff, 0);

  const malformedMode = await setup({ cfg: { runtime: DEFAULT_CFG.runtime, sync: { service_account: " " } } });
  assert.equal(malformedMode.outcome.exit, 2);
  assert.ok(String(malformedMode.outcome.body.reason).includes("service_account"));
  assert.equal(malformedMode.counters.addComment + malformedMode.counters.updateHandoff, 0);

  const wrongAssignee = await setup({ issue: { assignee_id: "agent-other" } });
  assert.equal(wrongAssignee.outcome.exit, 2);
  assert.ok(String(wrongAssignee.outcome.body.reason).includes(ANALYSIS_AGENT_NAME));
  assert.equal(wrongAssignee.counters.addComment + wrongAssignee.counters.updateHandoff, 0);
});

test("P0-2 dry-run 零写：输出 planned/reused/unchanged 步骤且不调用任何写", async () => {
  const existing = { id: "c-existing", content: NOTE };
  const { outcome, counters } = await setup({
    dryRun: true,
    decision: decision({ decision: "needs_human", open_questions: ["确认范围？"] }),
    comments: [existing],
  });
  assert.equal(outcome.exit, 0);
  assert.equal(outcome.body.dry_run, true);
  assert.equal(stepOf(outcome, "comment")?.status, "exists");
  assert.equal(stepOf(outcome, "comment")?.comment_id, "c-existing");
  assert.equal(stepOf(outcome, "intake_facts")?.status, "skipped");
  assert.equal(stepOf(outcome, "handoff")?.status, "planned");
  assert.equal(stepOf(outcome, "handoff")?.status_to, "blocked");
  assert.equal(stepOf(outcome, "verify_run")?.status, "skipped");
  assert.equal(outcome.body.comment_id, "c-existing");
  assert.equal((outcome.body.handoff as Record<string, unknown>).expected_run_id, undefined);
  assert.equal(counters.addComment + counters.updateHandoff + counters.status + counters.metadata, 0);

  const allPlanned = await setup({
    dryRun: true,
    facts: facts(),
    decision: decision({ decision: "needs_human", open_questions: ["确认范围？"] }),
  });
  assert.equal(allPlanned.outcome.exit, 0);
  assert.equal(stepOf(allPlanned.outcome, "comment")?.status, "planned");
  assert.equal(stepOf(allPlanned.outcome, "intake_facts")?.status, "planned");
  assert.equal(stepOf(allPlanned.outcome, "handoff")?.status, "planned");
  assert.equal(allPlanned.counters.addComment + allPlanned.counters.updateHandoff +
    allPlanned.counters.status + allPlanned.counters.metadata, 0);

  const already = await setup({
    dryRun: true,
    issue: { status: "todo", assignee_id: "squad-delivery" },
  });
  assert.equal(stepOf(already.outcome, "handoff")?.status, "already_applied");
  assert.equal(already.counters.updateHandoff, 0);
});

test("P0-2 评论幂等/断点恢复：同正文顶层复用；仅回复线程或不同正文不命中；重复同正文 UNKNOWN", async () => {
  const reused = await setup({
    comments: [
      { id: "c-other", content: "/note 别的" },
      { id: "c-reply", content: NOTE, parent_comment_id: "c-root" },
      { id: "c-legacy-reply", content: NOTE, parent_id: "c-root" },
      { id: "c-top", content: NOTE },
    ],
  });
  assert.equal(reused.outcome.exit, 0);
  assert.equal(reused.counters.addComment, 0);
  assert.equal(reused.counters.updateHandoff, 1);
  assert.equal(stepOf(reused.outcome, "comment")?.status, "reused");
  assert.equal(stepOf(reused.outcome, "comment")?.comment_id, "c-top");
  assert.equal(reused.outcome.body.comment_id, "c-top");

  const dup = await setup({
    comments: [
      { id: "c-top-1", content: NOTE },
      { id: "c-top-2", content: NOTE },
    ],
  });
  assert.equal(dup.outcome.exit, 3);
  assert.equal(dup.outcome.body.result, "UNKNOWN");
  assert.ok(String(dup.outcome.body.reason).includes("2 条"));
  assert.equal(dup.counters.addComment + dup.counters.updateHandoff + dup.counters.metadata, 0);

  const noId = await setup({ comments: [{ content: NOTE }] });
  assert.equal(noId.outcome.exit, 3);
  assert.ok(String(noId.outcome.body.reason).includes("缺少 id"));
  assert.equal(noId.counters.addComment + noId.counters.updateHandoff, 0);

  const readbackFail = await setup({ addCommentBehavior: "noop" });
  assert.equal(readbackFail.outcome.exit, 3);
  assert.ok(String(readbackFail.outcome.body.reason).includes("write-unconfirmed"));
  assert.equal(readbackFail.counters.updateHandoff, 0);
  assert.equal(readbackFail.counters.addComment, 1);

  assert.equal(topLevelNoteCommentMatches([
    { id: "a", content: NOTE, parent_comment_id: null, parent_id: null },
    { id: "b", content: NOTE, parent_comment_id: "a" },
    { id: "c", content: NOTE, parent_id: "a" },
    { id: "d", content: "x" },
  ], NOTE).length, 1);
});

test("P0-2 写后不确定/断点：部分残留 exit3 不写；update 回读不一致 exit3 不二次盲写；已目标态不重写", async () => {
  const partial = await setup({
    issue: { status: "backlog", assignee_id: "squad-delivery" },
  });
  assert.equal(partial.outcome.exit, 3);
  assert.ok(String(partial.outcome.body.reason).includes("部分写入残留"));
  assert.equal(partial.counters.addComment + partial.counters.updateHandoff + partial.counters.metadata, 0);

  const readbackMismatch = await setup({ updateBehavior: "noapply" });
  assert.equal(readbackMismatch.outcome.exit, 3);
  assert.ok(String(readbackMismatch.outcome.body.reason).includes("回读不一致"));
  assert.equal(readbackMismatch.counters.updateHandoff, 1);
  assert.equal(readbackMismatch.counters.addComment, 1);
  assert.equal(stepOf(readbackMismatch.outcome, "handoff"), undefined);

  const already = await setup({
    issue: { status: "todo", assignee_id: "squad-delivery" },
    runs: [{ id: "run-existing", status: "running", squad_id: "squad-delivery" }],
  });
  assert.equal(already.outcome.exit, 0);
  assert.equal(already.counters.updateHandoff, 0);
  assert.equal(already.counters.addComment, 1);
  assert.equal(stepOf(already.outcome, "handoff")?.status, "already_applied");
  assert.equal(stepOf(already.outcome, "verify_run")?.expected_run_id, "run-existing");
  assert.equal((already.outcome.body.handoff as Record<string, unknown>).expected_run_id, "run-existing");

  const alreadyNoRun = await setup({
    issue: { status: "todo", assignee_id: "squad-delivery" },
    pollAttempts: 2,
    pollDelayMs: 5,
  });
  assert.equal(alreadyNoRun.outcome.exit, 3);
  assert.ok(String(alreadyNoRun.outcome.body.reason).includes("目标态但未确认唯一预期 Run"));
  assert.equal(alreadyNoRun.counters.updateHandoff, 0);
  assert.equal(alreadyNoRun.counters.sleep, 1);

  const alreadyMulti = await setup({
    issue: { status: "todo", assignee_id: "squad-delivery" },
    runs: [
      { id: "run-existing-1", squad_id: "squad-delivery" },
      { id: "run-existing-2", squad_id: "squad-delivery" },
    ],
  });
  assert.equal(alreadyMulti.outcome.exit, 3);

  for (const issue of [
    { status: "todo", assignee_id: "agent-analysis" },
    { status: "in_progress", assignee_id: "agent-analysis" },
  ]) {
    const h = await setup({ issue });
    const target: TriageTarget = { kind: "eligible_squad", targetId: "squad-delivery", status: "todo" };
    const plan = planTriageHandoff({ target, status: issue.status, assignee_id: issue.assignee_id });
    assert.equal(plan.action, "write");
  }
});

test("P0-2 预期 Run：唯一新 Run 匹配才 PASS；未出现/不匹配/多个/非 eligible 出新 Run 均 UNKNOWN", async () => {
  const noRun = await setup({ spawnRuns: false, pollAttempts: 3, pollDelayMs: 7 });
  assert.equal(noRun.outcome.exit, 3);
  assert.ok(String(noRun.outcome.body.reason).includes("未观察到唯一预期 Run"));
  assert.equal(noRun.counters.updateHandoff, 1);
  assert.equal(noRun.counters.addComment, 1);
  assert.equal(noRun.counters.sleep, 2);
  assert.deepEqual(noRun.calls.filter((c) => c.startsWith("sleep:")), ["sleep:7", "sleep:7"]);

  const wrongRun = await setup({
    spawnRuns: () => [{ id: "run-bad", status: "running", agent_id: "other", squad_id: "other" }],
    pollAttempts: 2,
  });
  assert.equal(wrongRun.outcome.exit, 3);
  assert.ok(String(wrongRun.outcome.body.reason).includes("未观察到唯一预期 Run"));
  assert.equal(wrongRun.counters.updateHandoff, 1);

  const multiRun = await setup({
    spawnRuns: (a) => [
      { id: "run-a", agent_id: a, squad_id: a },
      { id: "run-b", agent_id: a, squad_id: a },
    ],
    pollAttempts: 2,
  });
  assert.equal(multiRun.outcome.exit, 3);
  assert.ok(String(multiRun.outcome.body.reason).includes("新 Run 数=2"));
  assert.equal(multiRun.counters.updateHandoff, 1);

  const needsHumanUnexpected = await setup({
    decision: decision({ decision: "needs_human", open_questions: ["范围？"] }),
    afterAddComment: (state) => {
      state.runs.push({ id: "run-x", status: "running", agent_id: "someone" });
    },
  });
  assert.equal(needsHumanUnexpected.outcome.exit, 3);
  assert.ok(String(needsHumanUnexpected.outcome.body.reason).includes("非预期新 Run"));
  assert.equal(needsHumanUnexpected.counters.status, 0);
  assert.equal(needsHumanUnexpected.counters.updateHandoff, 0);

  const eligibleUnexpected = await setup({
    afterAddComment: (state) => {
      state.runs.push({ id: "run-surprise", status: "running", agent_id: "someone" });
    },
  });
  assert.equal(eligibleUnexpected.outcome.exit, 3);
  assert.ok(String(eligibleUnexpected.outcome.body.reason).includes("非预期新 Run"));
  assert.equal(eligibleUnexpected.counters.updateHandoff, 0);

  const bugTarget: TriageTarget = { kind: "eligible_agent", targetId: "agent-bug", targetName: BUG_FIX_AGENT_NAME, status: "todo" };
  const squadTarget: TriageTarget = { kind: "eligible_squad", targetId: "squad-delivery", status: "todo" };
  assert.equal(isExpectedTriageRun({ agent_id: "agent-bug", squad_id: "x" }, bugTarget), true);
  assert.equal(isExpectedTriageRun({ agent_id: "x", squad_id: "agent-bug" }, bugTarget), false);
  assert.equal(isExpectedTriageRun({ agent_id: "x", squad_id: "squad-delivery" }, squadTarget), true);
  assert.equal(isExpectedTriageRun({ agent_id: "squad-delivery" }, squadTarget), false);
  assert.equal(isExpectedTriageRun({ agent_id: "a", squad_id: "s" }, {
    kind: "needs_human", status: "blocked",
  }), false);

  // 回读恢复：写后首轮未见 Run、第二轮出现 → 仍 PASS（轮询 3 次内收敛）。
  // 通过自定义 deps 验证轮询收敛：基线+评论后回读均无新 Run，
  // 第一次验证轮询仍未见，sleep 后第二次看到预期 Run。
  const deps: TriageDeps = {
    config: DEFAULT_CFG,
    getIssue: () => {
      const st = pollState.issue;
      return { ...st };
    },
    listMetadata: () => ({ "tfs.id": "100", "tfs.type": "需求" }),
    listComments: () => pollState.comments.map((c) => ({ ...c })),
    listAgents: () => [{ id: "agent-analysis", name: ANALYSIS_AGENT_NAME }],
    listIssueStatuses: () => [],
    listIssueRuns: () => {
      pollState.runsPolled += 1;
      if (pollState.runsPolled <= 3) return [{ id: "run-baseline" }];
      return [{ id: "run-baseline" }, { id: "run-late", squad_id: "squad-delivery" }];
    },
    addCommentContent: (_id, content) => {
      pollState.comments.push({ id: "c-1", content });
      return "c-1";
    },
    setMetadata: () => {},
    setStatusNoStart: () => {},
    updateIssueHandoff: (_id, status, assigneeId) => {
      pollState.issue.status = status;
      pollState.issue.assignee_id = assigneeId;
    },
    sleep: () => {
      pollState.sleeps += 1;
    },
  };
  const pollState = {
    issue: { id: "issue-1", status: "backlog", assignee_id: "agent-analysis" } as IssueRecord,
    comments: [] as CommentRecord[],
    runsPolled: 0,
    sleeps: 0,
  };
  const polled = await executeTriage({
    issue: "MULT-1",
    workspaceId: "ws-1",
    decision: decision(),
    dryRun: false,
    pollAttempts: 3,
    pollDelayMs: 0,
  }, deps);
  assert.equal(polled.exit, 0);
  assert.equal((polled.body.handoff as Record<string, unknown>).expected_run_id, "run-late");
  assert.equal(pollState.sleeps, 1);
});

test("个人工作区 triage：需求/Bug 复用共用状态机，TFS 守卫先于 /note", async () => {
  const guardInputs: PersonalAdmissionInput[] = [];
  const order: string[] = [];
  const requirement = await setup({
    cfg: PERSONAL_CFG,
    meta: { "tfs.assignee": "lintao(林涛) <WINNING\\lintao>" },
    afterAddComment: () => order.push("comment"),
    personalGuard: async (input) => {
      guardInputs.push(input);
      order.push("guard");
      return personalGuardResult({ status: "taken_over", tags_removed: ["multica:running"], comment_added: true })(input);
    },
  });
  assert.equal(requirement.outcome.exit, 0);
  assert.equal(requirement.outcome.body.workspace_mode, "personal");
  assert.equal(stepOf(requirement.outcome, "tfs_claim_guard")?.status, "taken_over");
  assert.equal(guardInputs[0].owner, "lintao(林涛) <WINNING\\lintao>");
  assert.equal(requirement.state.issue.assignee_id, "squad-delivery");
  assert.equal(requirement.counters.addComment, 1);
  assert.deepEqual(order, ["guard", "comment"]);

  const bug = await setup({
    cfg: PERSONAL_CFG,
    meta: { "tfs.type": "Bug", "tfs.assignee": "lintao(林涛) <WINNING\\lintao>" },
    personalGuard: personalGuardResult(),
  });
  assert.equal(bug.outcome.exit, 0);
  assert.equal(bug.state.issue.assignee_id, "agent-bug");
  assert.equal((bug.outcome.body.handoff as Record<string, unknown>).target_type, "agent");
});

test("个人工作区 triage：影子优先零写，dry-run 守卫只预演", async () => {
  let shadowGuardCalls = 0;
  const shadow = await setup({
    cfg: PERSONAL_CFG,
    meta: { "tfs.bot_state": "" },
    personalGuard: async () => {
      shadowGuardCalls += 1;
      throw new Error("影子不得进入个人守卫");
    },
  });
  assert.equal(shadow.outcome.exit, 0);
  assert.equal(shadow.outcome.body.noop, true);
  assert.equal(shadowGuardCalls, 0);
  assert.equal(shadow.counters.addComment + shadow.counters.updateHandoff + shadow.counters.metadata, 0);

  const dryRun = await setup({
    cfg: PERSONAL_CFG,
    dryRun: true,
    meta: { "tfs.assignee": "lintao(林涛) <WINNING\\lintao>" },
    personalGuard: personalGuardResult({ status: "planned", tags_removed: ["multica:running"], reassigned: true }),
  });
  assert.equal(dryRun.outcome.exit, 0);
  assert.equal(stepOf(dryRun.outcome, "tfs_claim_guard")?.status, "planned");
  assert.equal(dryRun.counters.addComment + dryRun.counters.updateHandoff + dryRun.counters.metadata, 0);
});

test("个人工作区 triage：守卫失败不写 /note；评论幂等与 Run 失败语义不变", async () => {
  const failedGuard = await setup({
    cfg: PERSONAL_CFG,
    personalGuard: async () => { throw new PreconditionError("PAT 属主不一致"); },
  });
  assert.equal(failedGuard.outcome.exit, 2);
  assert.equal(failedGuard.counters.addComment + failedGuard.counters.updateHandoff + failedGuard.counters.metadata, 0);

  const reused = await setup({
    cfg: PERSONAL_CFG,
    comments: [{ id: "c-existing", content: NOTE }],
    meta: { "tfs.assignee": "lintao(林涛) <WINNING\\lintao>" },
    personalGuard: personalGuardResult(),
  });
  assert.equal(reused.outcome.exit, 0);
  assert.equal(reused.counters.addComment, 0);
  assert.equal(stepOf(reused.outcome, "comment")?.status, "reused");

  const noRun = await setup({
    cfg: PERSONAL_CFG,
    meta: { "tfs.assignee": "lintao(林涛) <WINNING\\lintao>" },
    personalGuard: personalGuardResult(),
    spawnRuns: false,
  });
  assert.equal(noRun.outcome.exit, 3);
  assert.ok(String(noRun.outcome.body.reason).includes("唯一预期 Run"));
});

test("P0-2 可选 facts：省略不写；存在幂等 unchanged；一致 tfs_id；预算超限 FAIL 零写", async () => {
  const withFacts = facts();
  const canonical = JSON.stringify(withFacts);

  const written = await setup({ facts: withFacts });
  assert.equal(written.outcome.exit, 0);
  assert.equal(written.counters.metadata, 1);
  assert.equal(written.state.meta["analysis.intake_facts"], canonical);
  assert.equal(stepOf(written.outcome, "intake_facts")?.status, "written");

  const unchanged = await setup({
    facts: withFacts,
    meta: { "analysis.intake_facts": canonical },
  });
  assert.equal(unchanged.outcome.exit, 0);
  assert.equal(unchanged.counters.metadata, 0);
  assert.equal(stepOf(unchanged.outcome, "intake_facts")?.status, "unchanged");

  const different = await setup({
    facts: withFacts,
    meta: { "analysis.intake_facts": '{"stale":true}' },
  });
  assert.equal(different.outcome.exit, 0);
  assert.equal(different.counters.metadata, 1);
  assert.equal(stepOf(different.outcome, "intake_facts")?.status, "written");

  const omitted = await setup({});
  assert.equal(omitted.outcome.exit, 0);
  assert.equal(omitted.counters.metadata, 0);
  assert.equal(stepOf(omitted.outcome, "intake_facts")?.status, "skipped");
  assert.equal("analysis.intake_facts" in omitted.state.meta, false);

  const mismatch = await setup({
    meta: { "tfs.id": "200" },
    decision: decision({ tfs_id: "200" }),
    facts: withFacts,
  });
  assert.equal(mismatch.outcome.exit, 2);
  assert.ok(String(mismatch.outcome.body.reason).includes("intake facts tfs_id"));
  assert.equal(mismatch.counters.addComment + mismatch.counters.updateHandoff + mismatch.counters.metadata, 0);

  const overBudget = await setup({
    facts: withFacts,
    meta: { "pad": "x".repeat(7200) },
  });
  assert.equal(overBudget.outcome.exit, 2);
  assert.equal(overBudget.outcome.body.result, "FAIL");
  assert.ok(String(overBudget.outcome.body.reason).includes("metadata-budget"));
  assert.equal(overBudget.counters.addComment + overBudget.counters.updateHandoff + overBudget.counters.metadata, 0);
});
