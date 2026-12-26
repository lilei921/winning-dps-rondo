/**
 * analysis triage —— 准入轮唯一出口（MULT-3 准入轮耗时与 Token 优化方案 P0-2）。
 *
 * 用法：rondo analysis triage --issue <key-or-id> --workspace-id <id>
 *         --decision-file <decision.json> [--facts <intake-facts.json>]
 *         [--registry-config <file>] [--multica <cli>] [--profile <name>]
 *         [--dry-run] [--help]
 *
 * 职责：只读校验 Decision（analysis-triage/v1 严格字段 + tfs 来源版本一致），
 * 幂等发布 /note 评论并回读，可选落账 analysis.intake_facts，按结论执行一次交接
 * （eligible: 单次 issue update 同设 status=todo + assignee，不带 --no-start；
 *  needs_human: blocked；unsupported: 校验工作区状态表 category 终态后写 unsupported），
 * 回读确认唯一预期 Run。bot 与个人工作区共用状态机；个人区先执行 TFS 持有标/负责人守卫，
 * 含 tfs.bot_state 胎记的影子零写免动。不弱化 Analysis Gate、证据校验或人工审批。
 *
 * 退出码：0 PASS/NOOP/dry-run、2 FAIL（前置/校验/目标不可解析；零写或按步骤报告）、
 *         3 UNKNOWN（写入响应不确定/回读不一致/预期 Run 未确认）、64 用法错误；
 * stdout 仅 JSON，日志走 stderr。
 */
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { FailError, UnknownError } from "../../cli/errors.js";
import { parseFlags } from "../../cli/chain.js";
import { ExitSignal, logLine, markLeafExecuted } from "../../cli/output.js";
import { type BaseRegistryConfig, type RuntimeConfig } from "../../clients/config.js";
import { resolveRepoRegistryConfig, skillLayoutFields } from "../../clients/config-discovery.js";
import { assertMetadataBudget } from "../../clients/metadata-budget.js";
import {
  MulticaClient,
  type CommentRecord,
  type IssueRecord,
  type IssueRunRecord,
} from "../../clients/multica.js";
import { sleepSync } from "../../clients/spawn.js";
import {
  ANALYSIS_TRIAGE_SCHEMA_VERSION,
  helpText,
  INTAKE_FACTS_METADATA_KEY,
  wantsHelp,
} from "./contract.js";
import { PreconditionError, classifyTfsType } from "./facts.js";
import { hasBotState, shadowNoopReason } from "./guard.js";
import { readIntakeFacts } from "./intake.js";
import type { IntakeFacts } from "./intake-facts.js";
import {
  guardPersonalAdmissionWithTfs,
  type PersonalAdmissionInput,
  type PersonalAdmissionResult,
} from "./personal-admission.js";

const USAGE = helpText("analysis triage");

export const ANALYSIS_AGENT_NAME = "Analysis Agent";
export const BUG_FIX_AGENT_NAME = "Bug Fix Agent";
export const TRIAGE_ENTRY_STATUSES = ["backlog", "todo", "in_progress", "blocked"] as const;
export const UNSUPPORTED_STATUS_KEY = "unsupported";
export const TERMINAL_COMPAT_STATUS_CATEGORIES = ["cancelled", "canceled", "closed"] as const;

export type TriageDecisionKind = "eligible" | "needs_human" | "unsupported";
export const TRIAGE_DECISION_KINDS: readonly TriageDecisionKind[] = ["eligible", "needs_human", "unsupported"];

const DECISION_REQUIRED = ["schema", "tfs_id", "decision", "note", "rationale", "facts", "evidence_refs"] as const;
const DECISION_ALLOWED = [
  ...DECISION_REQUIRED, "tfs_changed_at", "unknowns", "candidate_repositories", "open_questions",
  "supersedes", "resume_ref",
] as const;

export interface TriageDecision {
  schema: typeof ANALYSIS_TRIAGE_SCHEMA_VERSION;
  tfs_id: string;
  tfs_changed_at?: string;
  decision: TriageDecisionKind;
  note: string;
  rationale: string;
  facts: string[];
  evidence_refs: string[];
  unknowns?: string[];
  candidate_repositories?: Array<string | Record<string, unknown>>;
  open_questions?: string[];
  supersedes?: string | null;
  resume_ref?: string | null;
}

export interface TriageRegistryConfig {
  runtime?: {
    workspace_id?: string;
    delivery_squad_id?: string;
    multica_cli?: string;
    multica_profile?: string;
    multica_server_url?: string;
  };
  sync?: { service_account?: unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonEmptyString);
}

/** strict Decision 校验：未知字段/缺字段/枚举/证据空/needs_human 无待定事项均拒绝。 */
export function validateTriageDecision(value: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(value)) return ["decision（必须为 JSON 对象）"];
  for (const key of Object.keys(value)) {
    if (!(DECISION_ALLOWED as readonly string[]).includes(key)) errors.push(`decision.${key}（未知字段）`);
  }
  for (const key of DECISION_REQUIRED) {
    if (!(key in value)) errors.push(`decision.${key}（必填）`);
  }
  if (value.schema !== ANALYSIS_TRIAGE_SCHEMA_VERSION) {
    errors.push(`schema（必须为 ${ANALYSIS_TRIAGE_SCHEMA_VERSION}）`);
  }
  const tfsIdOk = (typeof value.tfs_id === "string" && value.tfs_id.trim().length > 0) ||
    (typeof value.tfs_id === "number" && Number.isFinite(value.tfs_id));
  if (!tfsIdOk) errors.push("tfs_id（必填非空字符串或数字）");
  if (value.tfs_changed_at !== undefined && !nonEmptyString(value.tfs_changed_at)) {
    errors.push("tfs_changed_at（存在时必须非空字符串）");
  }
  if (typeof value.decision !== "string" || !(TRIAGE_DECISION_KINDS as readonly string[]).includes(value.decision)) {
    errors.push(`decision（必须为 ${TRIAGE_DECISION_KINDS.join(" | ")}）`);
  }
  if (!nonEmptyString(value.note)) {
    errors.push("note（必填非空评论文本）");
  } else if (!/^\/note(?:\s|$)/.test(value.note)) {
    errors.push("note（必须以 /note 开头）");
  }
  if (!nonEmptyString(value.rationale)) errors.push("rationale（必填非空字符串）");
  if (!Array.isArray(value.facts) || value.facts.length === 0 || !value.facts.every(nonEmptyString)) {
    errors.push("facts（必填非空字符串数组）");
  }
  if (!Array.isArray(value.evidence_refs) || value.evidence_refs.length === 0 || !value.evidence_refs.every(nonEmptyString)) {
    errors.push("evidence_refs（必填非空字符串数组）");
  }
  if (value.unknowns !== undefined && !isStringArray(value.unknowns)) {
    errors.push("unknowns（必须为字符串数组）");
  }
  if (value.candidate_repositories !== undefined) {
    if (!Array.isArray(value.candidate_repositories)) {
      errors.push("candidate_repositories（必须为数组）");
    } else {
      value.candidate_repositories.forEach((item: unknown, i: number) => {
        const ok = nonEmptyString(item) ||
          (isRecord(item) && Object.values(item).some((v) => nonEmptyString(v)));
        if (!ok) errors.push(`candidate_repositories[${i}]（非空字符串或含非空字符串字段的对象）`);
      });
    }
  }
  if (value.open_questions !== undefined && !isStringArray(value.open_questions)) {
    errors.push("open_questions（必须为非空字符串数组）");
  }
  if (value.decision === "needs_human") {
    if (!Array.isArray(value.open_questions) || value.open_questions.length === 0 || !value.open_questions.every(nonEmptyString)) {
      errors.push("open_questions（needs_human 必填非空字符串数组）");
    }
  }
  for (const key of ["supersedes", "resume_ref"] as const) {
    const v = value[key];
    if (v !== undefined && v !== null && !nonEmptyString(v)) {
      errors.push(`${key}（必须为 null 或非空字符串）`);
    }
  }
  return errors;
}

/** 校验并规范化固定键序/trim（note 正文不裁剪以保持幂等比对）。 */
export function normalizeTriageDecision(value: unknown): TriageDecision {
  const errors = validateTriageDecision(value);
  if (errors.length > 0) throw new Error(`triage decision 非法: ${errors.join("; ")}`);
  const v = value as Record<string, unknown>;
  const normalized: TriageDecision = {
    schema: ANALYSIS_TRIAGE_SCHEMA_VERSION,
    tfs_id: String(v.tfs_id).trim(),
    ...(v.tfs_changed_at !== undefined ? { tfs_changed_at: String(v.tfs_changed_at).trim() } : {}),
    decision: v.decision as TriageDecisionKind,
    note: String(v.note),
    rationale: String(v.rationale).trim(),
    facts: (v.facts as string[]).map((item) => item.trim()),
    evidence_refs: (v.evidence_refs as string[]).map((item) => item.trim()),
    ...(v.unknowns !== undefined ? { unknowns: (v.unknowns as string[]).map((item) => item.trim()) } : {}),
    ...(v.candidate_repositories !== undefined
      ? {
          candidate_repositories: (v.candidate_repositories as Array<string | Record<string, unknown>>).map((item) =>
            typeof item === "string"
              ? item.trim()
              : Object.fromEntries(Object.entries(item).map(([k, val]) =>
                  [k, typeof val === "string" ? val.trim() : val])),
          ),
        }
      : {}),
    ...(v.open_questions !== undefined
      ? { open_questions: (v.open_questions as string[]).map((item) => item.trim()) }
      : {}),
    ...(v.supersedes !== undefined
      ? { supersedes: v.supersedes === null ? null : String(v.supersedes).trim() }
      : {}),
    ...(v.resume_ref !== undefined
      ? { resume_ref: v.resume_ref === null ? null : String(v.resume_ref).trim() }
      : {}),
  };
  return normalized;
}

export function readTriageDecisionFile(path: string): TriageDecision {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (exc) {
    throw new PreconditionError(`无法读取 triage decision 文件 ${path}: ${exc instanceof Error ? exc.message : String(exc)}`);
  }
  const errors = validateTriageDecision(raw);
  if (errors.length > 0) throw new PreconditionError(`triage decision 字段非法: ${errors.join("; ")}`);
  return normalizeTriageDecision(raw);
}

/** bot 共享工作区判据：同步配置含 sync.service_account（人区渲染无该键）。 */
export function isBotSharedWorkspaceConfig(config: TriageRegistryConfig | null | undefined): boolean {
  if (!config || typeof config !== "object") return false;
  const sync = config.sync;
  return isRecord(sync) && typeof sync.service_account === "string" && sync.service_account.trim().length > 0;
}

/** 准入入口态守卫：终态/审核/执行阶段一律不归 triage 改写。 */
export function triageEntryStatusViolation(status: unknown): string | null {
  const s = typeof status === "string" ? status.trim() : "";
  if (!s) return "Issue 缺少 status，无法确认准入入口态";
  if (!(TRIAGE_ENTRY_STATUSES as readonly string[]).includes(s)) {
    return `Issue.status=${s} 不在准入入口态（${TRIAGE_ENTRY_STATUSES.join("/")}）；终态/审核/执行阶段不得由 triage 改写`;
  }
  return null;
}

export function resolveUniqueAgentId(
  agents: Array<{ id?: string; name?: string }>,
  name: string,
): string {
  const hits = agents.filter((a) => a.name === name && typeof a.id === "string" && a.id.trim().length > 0);
  if (hits.length !== 1) {
    throw new PreconditionError(`${name} 未在工作区 Agent 列表唯一匹配（匹配数=${hits.length}），拒绝交接`);
  }
  return String(hits[0].id).trim();
}

/** unsupported 状态必须在工作区状态表存在且 category 为终态（cancelled/closed）。 */
export function validateUnsupportedStatusCatalog(catalog: unknown): { key: string; category: string } {
  const rows: unknown[] | null = Array.isArray(catalog)
    ? catalog
    : isRecord(catalog) && Array.isArray(catalog.statuses)
      ? catalog.statuses
      : null;
  if (!rows) {
    throw new PreconditionError("工作区状态表不可解析（需要 issue-status list 数组），拒绝写入 unsupported");
  }
  const hits = rows.filter((row) => isRecord(row) && row.key === UNSUPPORTED_STATUS_KEY);
  if (hits.length === 0) {
    throw new PreconditionError(`工作区状态表缺少 ${UNSUPPORTED_STATUS_KEY} 状态，拒绝写入 unsupported`);
  }
  if (hits.length > 1) {
    throw new PreconditionError(`工作区状态表 ${UNSUPPORTED_STATUS_KEY} 状态不唯一（${hits.length} 条），拒绝写入`);
  }
  const category = isRecord(hits[0]) && typeof hits[0].category === "string"
    ? hits[0].category.trim().toLowerCase()
    : "";
  if (!(TERMINAL_COMPAT_STATUS_CATEGORIES as readonly string[]).includes(category)) {
    throw new PreconditionError(
      `${UNSUPPORTED_STATUS_KEY} 状态 category=${category || "缺失"} 非终态（需 ${TERMINAL_COMPAT_STATUS_CATEGORIES.join("/")}），拒绝写入`,
    );
  }
  return { key: UNSUPPORTED_STATUS_KEY, category };
}

export type TriageTarget =
  | { kind: "eligible_agent"; targetId: string; targetName: string; status: "todo" }
  | { kind: "eligible_squad"; targetId: string; status: "todo" }
  | { kind: "needs_human"; status: "blocked" }
  | { kind: "unsupported"; status: "unsupported" };

export interface TriageTargetInput {
  decision: TriageDecisionKind;
  tfsType?: unknown;
  agents: Array<{ id?: string; name?: string }>;
  deliverySquadId?: string;
  statusCatalog?: unknown;
}

/** 确定性目标解析（纯函数；失败抛 PreconditionError，先于任何写入）。 */
export function planTriageTarget(input: TriageTargetInput): TriageTarget {
  if (input.decision === "needs_human") {
    return { kind: "needs_human", status: "blocked" };
  }
  if (input.decision === "unsupported") {
    validateUnsupportedStatusCatalog(input.statusCatalog);
    return { kind: "unsupported", status: "unsupported" };
  }
  const tfsKind = classifyTfsType(input.tfsType);
  if (tfsKind === "bug") {
    const targetId = resolveUniqueAgentId(input.agents, BUG_FIX_AGENT_NAME);
    return { kind: "eligible_agent", targetId, targetName: BUG_FIX_AGENT_NAME, status: "todo" };
  }
  if (tfsKind === "requirement") {
    const squadId = typeof input.deliverySquadId === "string" ? input.deliverySquadId.trim() : "";
    if (!squadId) {
      throw new PreconditionError("eligible Requirement 交接需要 registry config 的 runtime.delivery_squad_id（缺失/空）");
    }
    return { kind: "eligible_squad", targetId: squadId, status: "todo" };
  }
  throw new PreconditionError(
    `Issue metadata tfs.type=${JSON.stringify(input.tfsType ?? null)} 缺失或不支持（仅 Bug / Requirement / 需求可 eligible 交接）`,
  );
}

export type TriageHandoffDecision =
  | { action: "already_applied" }
  | { action: "write" }
  | { action: "partial"; reason: string };

/** 写前幂等/残留判定：目标态完全到位不重复写；部分残留 fail-closed。 */
export function planTriageHandoff(input: {
  target: TriageTarget;
  status?: string;
  assignee_id?: string | null;
}): TriageHandoffDecision {
  const status = typeof input.status === "string" ? input.status.trim() : "";
  const assignee = String(input.assignee_id ?? "").trim();
  const target = input.target;
  if (target.kind === "eligible_agent" || target.kind === "eligible_squad") {
    if (assignee === target.targetId) {
      if (status === "todo") return { action: "already_applied" };
      return {
        action: "partial",
        reason: `Issue 已指派目标 ${target.targetId} 但 status=${status || "缺失"}（应 todo，疑似上次部分写入残留）；拒绝二次盲写`,
      };
    }
    return { action: "write" };
  }
  if (status === target.status) return { action: "already_applied" };
  return { action: "write" };
}

export function isTopLevelComment(comment: CommentRecord): boolean {
  const noParent = (v: string | null | undefined): boolean => v === undefined || v === null || v === "";
  return noParent(comment.parent_comment_id) && noParent(comment.parent_id);
}

export function topLevelNoteCommentMatches(comments: CommentRecord[], content: string): CommentRecord[] {
  return comments.filter((c) => isTopLevelComment(c) && c.content === content);
}

export function diffNewIssueRuns(before: IssueRunRecord[], after: IssueRunRecord[]): IssueRunRecord[] {
  const beforeIds = new Set(
    before.filter((r) => typeof r.id === "string" && r.id.trim()).map((r) => r.id as string),
  );
  return after.filter((r) => typeof r.id !== "string" || !beforeIds.has(r.id));
}

export function isExpectedTriageRun(run: IssueRunRecord, target: TriageTarget): boolean {
  if (target.kind === "eligible_agent") return String(run.agent_id ?? "").trim() === target.targetId;
  if (target.kind === "eligible_squad") return String(run.squad_id ?? "").trim() === target.targetId;
  return false;
}

export interface TriageHandoffInfo {
  target_type: "agent" | "squad" | "none";
  target_id?: string;
  target_name?: string;
  status_to: string;
  assignee_id: string;
  expected_run_id?: string;
}

export function buildTriageHandoffInfo(
  target: TriageTarget,
  analysisAgentId: string,
  expectedRunId?: string,
): TriageHandoffInfo {
  if (target.kind === "eligible_agent") {
    return {
      target_type: "agent",
      target_id: target.targetId,
      target_name: target.targetName,
      status_to: "todo",
      assignee_id: target.targetId,
      ...(expectedRunId ? { expected_run_id: expectedRunId } : {}),
    };
  }
  if (target.kind === "eligible_squad") {
    return {
      target_type: "squad",
      target_id: target.targetId,
      status_to: "todo",
      assignee_id: target.targetId,
      ...(expectedRunId ? { expected_run_id: expectedRunId } : {}),
    };
  }
  return {
    target_type: "none",
    status_to: target.kind === "needs_human" ? "blocked" : "unsupported",
    assignee_id: analysisAgentId,
    ...(expectedRunId ? { expected_run_id: expectedRunId } : {}),
  };
}

export interface TriageOptions {
  issue: string;
  workspaceId: string;
  decision: TriageDecision;
  facts?: IntakeFacts;
  dryRun: boolean;
  /** 预期 Run 回读轮询次数与间隔（默认 3 次 × 1000ms）。 */
  pollAttempts?: number;
  pollDelayMs?: number;
}

export interface TriageDeps {
  config: TriageRegistryConfig | null;
  getIssue(issueRef: string): IssueRecord;
  listMetadata(issueId: string): Record<string, string>;
  listComments(issueId: string): CommentRecord[];
  listAgents(): Array<{ id?: string; name?: string }>;
  listIssueStatuses(): unknown;
  listIssueRuns(issueId: string): IssueRunRecord[];
  addCommentContent(issueId: string, content: string): string;
  setMetadata(issueId: string, key: string, value: string): void;
  setStatusNoStart(issueId: string, status: string, what: string): void;
  updateIssueHandoff(issueId: string, status: string, assigneeId: string, what: string): void;
  guardPersonal?(input: PersonalAdmissionInput): Promise<PersonalAdmissionResult>;
  sleep(ms: number): void;
}

export interface TriageStep {
  step: string;
  status: string;
  [key: string]: unknown;
}

export interface TriageOutcome {
  exit: number;
  body: Record<string, unknown>;
}

/** 纯状态机执行层（IO 全部经 deps 注入，便于单测断点/不确定响应）。 */
export async function executeTriage(opts: TriageOptions, deps: TriageDeps): Promise<TriageOutcome> {
  const steps: TriageStep[] = [];
  const decision = opts.decision;
  const workspaceMode = deps.config
    ? isBotSharedWorkspaceConfig(deps.config) ? "bot_shared" : "personal"
    : "unknown";
  const basePayload = (): Record<string, unknown> => ({
    result: "PASS",
    schema_version: ANALYSIS_TRIAGE_SCHEMA_VERSION,
    issue: opts.issue,
    decision: decision.decision,
    workspace_mode: workspaceMode,
    dry_run: opts.dryRun,
    steps,
  });
  try {
    const cfg = deps.config;
    if (cfg?.runtime?.workspace_id !== undefined && String(cfg.runtime.workspace_id) !== opts.workspaceId) {
      throw new PreconditionError(
        `Analysis Registry workspace_id=${String(cfg.runtime.workspace_id)} 与 --workspace-id=${opts.workspaceId} 不一致`,
      );
    }
    const issue = deps.getIssue(opts.issue);
    const issueId = String(issue.id);
    const meta = deps.listMetadata(issueId);
    steps.push({ step: "read_issue", status: "ok" });

    // 影子免动：带 tfs.bot_state 胎记的 bot 镜像影子零写入安全退出。
    if (hasBotState(meta)) {
      steps.push({ step: "shadow", status: "noop" });
      return {
        exit: 0,
        body: {
          ...basePayload(),
          noop: true,
          reason: shadowNoopReason(meta),
        },
      };
    }

    // Decision ↔ metadata 来源版本一致性（先于任何写入）。
    const metaTfsId = String(meta["tfs.id"] ?? "").trim();
    if (!metaTfsId) throw new PreconditionError("Issue metadata 缺少 tfs.id，无法核验 triage Decision");
    if (metaTfsId !== decision.tfs_id) {
      throw new PreconditionError(`decision.tfs_id=${decision.tfs_id} 与 Issue metadata tfs.id=${metaTfsId} 不一致`);
    }
    if (decision.tfs_changed_at !== undefined) {
      const metaChanged = String(meta["tfs.changed_at"] ?? "").trim();
      if (metaChanged !== decision.tfs_changed_at) {
        throw new PreconditionError(
          `decision.tfs_changed_at=${decision.tfs_changed_at} 与 Issue metadata tfs.changed_at=${metaChanged || "缺失"} 不一致`,
        );
      }
    }
    const entryViolation = triageEntryStatusViolation(issue.status);
    if (entryViolation) throw new PreconditionError(entryViolation);

    // bot 与个人区共用状态机；配置缺失无法判定模式，明确个人配置走 TFS 准入守卫。
    if (!cfg) {
      throw new PreconditionError("registry config 不可用，无法判定 bot/个人工作区模式，拒绝准入写入");
    }
    const isPersonal = !isBotSharedWorkspaceConfig(cfg);
    if (isPersonal && isRecord(cfg.sync) && "service_account" in cfg.sync) {
      throw new PreconditionError("registry config sync.service_account 存在但为空/非法，无法判定工作区模式，拒绝准入写入");
    }

    const agents = deps.listAgents();
    const analysisAgentId = resolveUniqueAgentId(agents, ANALYSIS_AGENT_NAME);

    let statusCatalog: unknown;
    if (decision.decision === "unsupported") {
      try {
        statusCatalog = deps.listIssueStatuses();
      } catch (exc) {
        throw new PreconditionError(
          `无法读取工作区状态表（unsupported 终态核验不可用）：${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
    const target = planTriageTarget({
      decision: decision.decision,
      tfsType: meta["tfs.type"],
      agents,
      deliverySquadId: cfg?.runtime?.delivery_squad_id,
      statusCatalog,
    });

    // 负责人守卫：正常入口= Analysis Agent；也允许 eligible 目标已是负责人
    // （上次交接已写入但预期 Run 未确认的断点态，交给 planTriageHandoff 判 already_applied/partial）。
    const assigneeId = String(issue.assignee_id ?? "").trim();
    const targetIsEligible = target.kind === "eligible_agent" || target.kind === "eligible_squad";
    const ownerOk = assigneeId === analysisAgentId ||
      (targetIsEligible && assigneeId === target.targetId);
    if (!ownerOk) {
      throw new PreconditionError(
        `Issue 当前负责人不是 ${ANALYSIS_AGENT_NAME}（assignee_id=${String(issue.assignee_id ?? "缺失")}），拒绝准入交接/状态写入`,
      );
    }

    // 可选 facts：先整段校验与预算预检（exit 2 前置零写），再进入写入序列。
    let factsCanonical: string | null = null;
    if (opts.facts) {
      if (opts.facts.tfs_id !== metaTfsId) {
        throw new PreconditionError(
          `intake facts tfs_id=${opts.facts.tfs_id} 与 Issue metadata tfs.id=${metaTfsId} 不一致`,
        );
      }
      factsCanonical = JSON.stringify(opts.facts);
      assertMetadataBudget(meta, { [INTAKE_FACTS_METADATA_KEY]: factsCanonical }, `Issue ${opts.issue} analysis triage metadata`);
    }

    const handoffPlan = planTriageHandoff({ target, status: issue.status, assignee_id: issue.assignee_id });
    if (handoffPlan.action === "partial") throw new UnknownError(handoffPlan.reason);

    const isEligible = target.kind === "eligible_agent" || target.kind === "eligible_squad";

    // 真实执行先记 Run 基线；个人区在任何 Multica 写入前完成 TFS 持有标/负责人守卫。
    const baselineRuns = opts.dryRun ? [] : deps.listIssueRuns(issueId);
    if (isPersonal) {
      if (!deps.guardPersonal) {
        throw new PreconditionError("个人工作区 TFS 准入守卫不可用，拒绝准入写入");
      }
      const guard = await deps.guardPersonal({
        tfsId: metaTfsId,
        owner: String(meta["tfs.assignee"] ?? "").trim(),
        dryRun: opts.dryRun,
      });
      steps.push({ step: "tfs_claim_guard", ...guard });
    }

    if (opts.dryRun) {
      const existing = topLevelNoteCommentMatches(deps.listComments(issueId), decision.note);
      if (existing.length > 1) {
        throw new UnknownError(`发现 ${existing.length} 条同正文顶层 /note 评论，无法唯一认领（dry-run 零写停止）`);
      }
      let commentId: string | undefined;
      if (existing.length === 1) {
        commentId = typeof existing[0].id === "string" ? existing[0].id : undefined;
        steps.push({ step: "comment", status: "exists", ...(commentId ? { comment_id: commentId } : {}) });
      } else {
        steps.push({ step: "comment", status: "planned" });
      }
      if (factsCanonical === null) {
        steps.push({ step: "intake_facts", status: "skipped" });
      } else if (String(meta[INTAKE_FACTS_METADATA_KEY] ?? "") === factsCanonical) {
        steps.push({ step: "intake_facts", status: "unchanged" });
      } else {
        steps.push({ step: "intake_facts", status: "planned" });
      }
      steps.push({
        step: "handoff",
        status: handoffPlan.action === "already_applied" ? "already_applied" : "planned",
        status_to: target.status,
        assignee_id: isEligible ? target.targetId : analysisAgentId,
      });
      steps.push({ step: "verify_run", status: "skipped" });
      const body = basePayload();
      if (commentId) body.comment_id = commentId;
      body.handoff = buildTriageHandoffInfo(target, analysisAgentId);
      return { exit: 0, body };
    }

    // 真实写入：/note 评论发布（同正文顶层评论幂等复用）并回读确认。
    const comments = deps.listComments(issueId);
    const existing = topLevelNoteCommentMatches(comments, decision.note);
    if (existing.length > 1) {
      throw new UnknownError(`发现 ${existing.length} 条同正文顶层 /note 评论，无法唯一认领（零写停止）`);
    }
    let commentId: string;
    if (existing.length === 1) {
      const id = typeof existing[0].id === "string" ? existing[0].id.trim() : "";
      if (!id) throw new UnknownError("已存在同正文 /note 顶层评论缺少 id，无法确认评论锚点（零写停止）");
      commentId = id;
      steps.push({ step: "comment", status: "reused", comment_id: commentId });
    } else {
      deps.addCommentContent(issueId, decision.note);
      const afterComments = deps.listComments(issueId);
      const matches = topLevelNoteCommentMatches(afterComments, decision.note);
      if (matches.length !== 1 || typeof matches[0].id !== "string" || !matches[0].id.trim()) {
        throw new UnknownError(
          `发布 /note 后回读未唯一确认评论（matches=${matches.length}），停止后续交接 [write-unconfirmed]`,
        );
      }
      commentId = matches[0].id.trim();
      steps.push({ step: "comment", status: "posted", comment_id: commentId });
      const afterCommentRuns = deps.listIssueRuns(issueId);
      const unexpected = diffNewIssueRuns(baselineRuns, afterCommentRuns);
      if (unexpected.length > 0) {
        throw new UnknownError(
          `/note 评论发布后观察到 ${unexpected.length} 个非预期新 Run（` +
          `${unexpected.map((r) => String(r.id ?? "无id")).join(", ")}），停止交接；请先对账`,
        );
      }
    }

    // 步骤 2：可选 analysis.intake_facts 落账（省略不写）。
    if (factsCanonical === null) {
      steps.push({ step: "intake_facts", status: "skipped" });
    } else if (String(meta[INTAKE_FACTS_METADATA_KEY] ?? "") === factsCanonical) {
      steps.push({ step: "intake_facts", status: "unchanged" });
    } else {
      deps.setMetadata(issueId, INTAKE_FACTS_METADATA_KEY, factsCanonical);
      const afterMeta = deps.listMetadata(issueId);
      if (String(afterMeta[INTAKE_FACTS_METADATA_KEY] ?? "") !== factsCanonical) {
        throw new UnknownError(`回读校验不一致：metadata ${INTAKE_FACTS_METADATA_KEY} 未达预期`);
      }
      steps.push({ step: "intake_facts", status: "written" });
    }

    // 步骤 3：交接（最后的有副作用操作；目标态已到位不重复写）。
    if (handoffPlan.action === "already_applied") {
      steps.push({
        step: "handoff",
        status: "already_applied",
        status_to: target.status,
        ...(isEligible ? { assignee_id: target.targetId } : {}),
      });
    } else {
      const what = `triage 交接(issue=${issueId}, decision=${decision.decision})`;
      if (target.kind === "eligible_agent" || target.kind === "eligible_squad") {
        deps.updateIssueHandoff(issueId, "todo", target.targetId, what);
      } else {
        deps.setStatusNoStart(issueId, target.status, what);
      }
      const after = deps.getIssue(issueId);
      const statusOk = String(after.status ?? "").trim() === target.status;
      const assigneeOk = isEligible
        ? String(after.assignee_id ?? "").trim() === target.targetId
        : String(after.assignee_id ?? "").trim() === analysisAgentId;
      if (!statusOk || !assigneeOk) {
        throw new UnknownError(
          `交接写入后回读不一致 status=${String(after.status ?? "")} assignee=${String(after.assignee_id ?? "")}` +
          `（期望 status=${target.status} / assignee=${isEligible ? target.targetId : analysisAgentId}），不二次盲写`,
        );
      }
      steps.push({
        step: "handoff",
        status: "updated",
        status_to: target.status,
        ...(isEligible ? { assignee_id: target.targetId } : {}),
      });
    }

    // 步骤 4：回读确认唯一预期 Run（写后轮询短重试；未见/不唯一 → UNKNOWN）。
    const attempts = Math.max(1, Math.floor(opts.pollAttempts ?? 3));
    const delayMs = Math.max(0, Math.floor(opts.pollDelayMs ?? 1000));
    let expectedRunId: string | undefined;
    if (isEligible) {
      let lastMatches: IssueRunRecord[] = [];
      for (let attempt = 0; attempt < attempts; attempt++) {
        const runs = deps.listIssueRuns(issueId);
        if (handoffPlan.action === "already_applied") {
          lastMatches = runs.filter((r) => isExpectedTriageRun(r, target));
          if (lastMatches.length === 1 && typeof lastMatches[0].id === "string" && lastMatches[0].id.trim()) {
            expectedRunId = lastMatches[0].id.trim();
            break;
          }
        } else {
          const newRuns = diffNewIssueRuns(baselineRuns, runs);
          lastMatches = newRuns;
          if (newRuns.length === 1 && isExpectedTriageRun(newRuns[0], target) &&
              typeof newRuns[0].id === "string" && newRuns[0].id.trim()) {
            expectedRunId = newRuns[0].id.trim();
            break;
          }
        }
        if (attempt < attempts - 1) deps.sleep(delayMs);
      }
      if (!expectedRunId) {
        if (handoffPlan.action === "already_applied") {
          throw new UnknownError(
            `Issue 已处于目标态但未确认唯一预期 Run（匹配数=${lastMatches.length}），不得宣称交接成功`,
          );
        }
        throw new UnknownError(
          `未观察到唯一预期 Run（新 Run 数=${lastMatches.length}` +
          `${lastMatches.length ? `：${lastMatches.map((r) => String(r.id ?? "无id")).join(", ")}` : ""}；` +
          "要求恰好 1 个且与交接目标匹配）——不得宣称交接成功",
        );
      }
      steps.push({ step: "verify_run", status: "ok", expected_run_id: expectedRunId });
    } else {
      const runs = deps.listIssueRuns(issueId);
      const newRuns = diffNewIssueRuns(baselineRuns, runs);
      if (newRuns.length > 0) {
        throw new UnknownError(
          `非 eligible 交接后出现非预期新 Run（${newRuns.map((r) => String(r.id ?? "无id")).join(", ")}），请对账`,
        );
      }
      steps.push({ step: "verify_run", status: "ok", new_runs: 0 });
    }

    const body = basePayload();
    body.comment_id = commentId;
    body.handoff = buildTriageHandoffInfo(target, analysisAgentId, expectedRunId);
    return { exit: 0, body };
  } catch (exc) {
    const failure = (result: "FAIL" | "UNKNOWN"): TriageOutcome => ({
      exit: result === "FAIL" ? 2 : 3,
      body: {
        result,
        issue: opts.issue,
        schema_version: ANALYSIS_TRIAGE_SCHEMA_VERSION,
        decision: decision.decision,
        workspace_mode: workspaceMode,
        dry_run: opts.dryRun,
        reason: exc instanceof Error ? exc.message : String(exc),
        steps,
      },
    });
    if (exc instanceof PreconditionError || exc instanceof FailError) return failure("FAIL");
    if (exc instanceof UnknownError) return failure("UNKNOWN");
    throw exc;
  }
}

interface CliArgs {
  issue: string;
  workspaceId: string;
  decisionFile: string;
  factsFile: string | null;
  registryConfig: string | null;
  cli: string | null;
  profile: string | null;
  dryRun: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    if (i < 0) return null;
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} 缺值`);
    return value;
  };
  const issue = get("--issue");
  const workspaceId = get("--workspace-id");
  const decisionFile = get("--decision-file");
  if (!issue || !workspaceId || !decisionFile) {
    throw new Error("缺少 --issue / --workspace-id / --decision-file");
  }
  return {
    issue,
    workspaceId,
    decisionFile,
    factsFile: get("--facts"),
    registryConfig: get("--registry-config"),
    cli: get("--multica"),
    profile: get("--profile"),
    dryRun: argv.includes("--dry-run"),
  };
}

function runtimeFromConfig(args: CliArgs, cfg: TriageRegistryConfig | null): RuntimeConfig {
  const cfgProfile = cfg?.runtime?.multica_profile;
  if ((cfg?.runtime?.multica_server_url || cfgProfile) && args.profile && args.profile !== cfgProfile) {
    throw new PreconditionError("--profile 与 Analysis Registry 环境不一致");
  }
  const profile = args.profile ?? cfgProfile;
  return {
    ...(cfg?.runtime ?? {}),
    multica_cli: args.cli ?? cfg?.runtime?.multica_cli ?? "multica",
    workspace_id: args.workspaceId,
    ...(profile ? { multica_profile: profile } : {}),
  } as RuntimeConfig;
}

function clientDeps(client: MulticaClient, config: TriageRegistryConfig | null): TriageDeps {
  return {
    config,
    getIssue: (issueRef) => client.getIssue(issueRef),
    listMetadata: (issueId) => client.listMetadata(issueId),
    listComments: (issueId) => client.listComments(issueId),
    listAgents: () => client.listAgents(),
    listIssueStatuses: () => client.listIssueStatuses(),
    listIssueRuns: (issueId) => client.listIssueRuns(issueId),
    addCommentContent: (issueId, content) => client.addCommentContent(issueId, content),
    setMetadata: (issueId, key, value) => client.setMetadata(issueId, key, value),
    setStatusNoStart: (issueId, status, what) => client.setStatusNoStartStrict(issueId, status, what),
    updateIssueHandoff: (issueId, status, assigneeId, what) =>
      client.updateIssueHandoff(issueId, status, assigneeId, what),
    guardPersonal: guardPersonalAdmissionWithTfs,
    sleep: sleepSync,
  };
}

async function main(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(USAGE);
    return 0;
  }
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (exc) {
    process.stderr.write(`${USAGE}错误: ${exc instanceof Error ? exc.message : String(exc)}\n`);
    return 64;
  }
  let decision: TriageDecision | null = null;
  let layoutFields: Record<string, string> = {};
  try {
    const resolvedConfig = resolveRepoRegistryConfig(args.registryConfig ?? undefined);
    if (!resolvedConfig.ok || !resolvedConfig.cfg || !resolvedConfig.configPath) {
      process.stdout.write(JSON.stringify({
        result: "FAIL",
        issue: args.issue,
        schema_version: ANALYSIS_TRIAGE_SCHEMA_VERSION,
        dry_run: args.dryRun,
        code: resolvedConfig.code ?? "config_missing",
        reason: resolvedConfig.reason ?? "配置不可用",
        ...(resolvedConfig.code === "config_missing"
          ? { hint: "Windows Git Bash 路径先用 cygpath -w 转换，或省略 --registry-config 走自动发现（固定候选 <agent-root>/skills/{engineering,delivery,analysis}/config/repo-registry.json）" }
          : {}),
        config_source: resolvedConfig.source,
        ...(resolvedConfig.configPath ? { config_path: resolvedConfig.configPath } : {}),
        ...(resolvedConfig.configPath ? skillLayoutFields(resolvedConfig.configPath, "analysis") : {}),
        ...(resolvedConfig.probes ? { probes: resolvedConfig.probes.slice(0, 8) } : {}),
      }, null, 2) + "\n");
      return 2;
    }
    const cfg = resolvedConfig.cfg as TriageRegistryConfig;
    const configPath = resolvedConfig.configPath;
    const configSource = resolvedConfig.source;
    layoutFields = skillLayoutFields(configPath, "analysis");
    decision = readTriageDecisionFile(args.decisionFile);
    const facts = args.factsFile ? readIntakeFacts(args.factsFile) : undefined;
    const runtime = runtimeFromConfig(args, cfg);
    const client = new MulticaClient(runtime);
    const outcome = await executeTriage({
      issue: args.issue,
      workspaceId: args.workspaceId,
      decision,
      facts,
      dryRun: args.dryRun,
    }, clientDeps(client, cfg));
    if (outcome.exit === 3) logLine(`UNKNOWN: ${String(outcome.body.reason ?? "")}`);
    process.stdout.write(JSON.stringify({
      ...outcome.body,
      config_path: configPath,
      config_source: configSource,
      ...layoutFields,
    }, null, 2) + "\n");
    return outcome.exit;
  } catch (exc) {
    if (exc instanceof PreconditionError || exc instanceof FailError) {
      process.stdout.write(JSON.stringify({
        result: "FAIL",
        issue: args.issue,
        schema_version: ANALYSIS_TRIAGE_SCHEMA_VERSION,
        ...(decision ? { decision: decision.decision } : {}),
        dry_run: args.dryRun,
        reason: exc.message,
        ...layoutFields,
      }, null, 2) + "\n");
      return 2;
    }
    if (exc instanceof UnknownError) {
      logLine(`UNKNOWN: ${exc.message}`);
      process.stdout.write(JSON.stringify({
        result: "UNKNOWN",
        issue: args.issue,
        schema_version: ANALYSIS_TRIAGE_SCHEMA_VERSION,
        ...(decision ? { decision: decision.decision } : {}),
        dry_run: args.dryRun,
        reason: exc.message,
        ...layoutFields,
      }, null, 2) + "\n");
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=analysis。 */
export function registerAnalysisTriage(group: Command): void {
  group
    .command("triage")
    .description("准入唯一出口：Decision 校验、/note 幂等发布、单次交接与预期 Run 回读（bot/个人工作区；个人区含 TFS 接管守卫）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
