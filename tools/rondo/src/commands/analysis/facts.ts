/**
 * Analysis Handoff Facts 的单一字段契约（stage / complete 共用）。
 * TFS Type、持久化的 analysis.change_kind 与 OpenSpec Schema 各司其职；不维护独立路由。
 * stage 仅检查 draft 字段形状；Gate 按 Change Schema 检查专业结果；
 * complete 在写入审核状态前再次按持久化 Schema 核验。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { UnknownError } from "../../cli/errors.js";
import {
  conclusionViolations,
  normalizeConclusion,
  openDecisionsViolations,
  type AnalysisConclusion,
  type OpenDecision,
} from "../../tfs/analysis-block.js";
import { approvalScopeViolation, type ApprovalScope } from "../tfs/approval-policy.js";
import { CHANGE_KINDS, changeKindSchemaViolation, type ChangeKind, type ChangeSchema } from "./change-schema.js";

/** 来源管理类型，不用于推断 Technical Change Kind。 */
export function classifyTfsType(value: unknown): "bug" | "requirement" | null {
  if (value === "Bug") return "bug";
  if (value === "需求" || value === "Requirement") return "requirement";
  return null;
}

export interface DraftFacts {
  change_kind: ChangeKind;
  change_ref: string;
  verify_agent: { recommendation: string; reason: string; focus_refs: string[] };
  ai_review?: { verdict: string; findings_ref: string };
  /** D15 六字段结论（软契约：可选；存在即校验；落为 analysis.conclusion metadata）。
   *  conclusion 内可挂可选 open_decisions（待定问题收口守卫 2026-12-02）：非空 = 分析未收口，
   *  review-request 前置守卫拦截转 question 态，不进审批门。 */
  conclusion?: AnalysisConclusion;
  /** D9 自动批策略声明（软契约：可选；存在即校验形状；落为 analysis.approval_scope metadata）。
   *  Analyst 申报、policy 机器核验；缺失 = 自动批一律 human_required（不明即不放行），不阻断人工门。 */
  approval_scope?: ApprovalScope;
}
export interface Facts extends DraftFacts {
  gate: { result: string; reasons_ref: string };
}

export class PreconditionError extends Error {}

export function loadFactsFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (exc) {
    throw new UnknownError(`无法读取 facts 文件 ${path}: ${exc}`);
  }
}

/**
 * 未传 schema 时检查可暂存 draft 的基础形状；传入 canonical Schema
 * 时检查对应专业 Review 必备字段，不允许 Intentional 漏审后 complete。
 * 必填 change_kind 是可跨 Run 查询和统计的专业分类，不是固定流程选择器。
 */
export function validateDraftFields(f: Partial<DraftFacts>, schema?: ChangeSchema): string[] {
  const missing: string[] = [];
  if (!CHANGE_KINDS.includes(f.change_kind as ChangeKind)) missing.push("change_kind（corrective/intentional）");
  if (schema) {
    const violation = changeKindSchemaViolation(f.change_kind, schema);
    if (violation) missing.push(violation);
  }
  if (typeof f.change_ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(f.change_ref) || f.change_ref === "." || f.change_ref === "..") missing.push("change_ref（稳定 Change ID，不得含路径）");
  if (!f.verify_agent || !["required", "not_required"].includes(f.verify_agent.recommendation)) missing.push("verify_agent.recommendation");
  if (typeof f.verify_agent?.reason !== "string" || !f.verify_agent.reason.trim()) missing.push("verify_agent.reason");
  if (!Array.isArray(f.verify_agent?.focus_refs) || f.verify_agent.focus_refs.length === 0 ||
      f.verify_agent.focus_refs.some((x) => typeof x !== "string" || !x.trim())) {
    missing.push("verify_agent.focus_refs（非空字符串引用数组）");
  }
  if (f.conclusion !== undefined) {
    missing.push(...conclusionViolations(f.conclusion));
  }
  if (f.approval_scope !== undefined) {
    const v = approvalScopeViolation(f.approval_scope);
    if (v) missing.push(v);
  }
  if (schema === "intentional-change" || f.ai_review !== undefined) {
    const verdict = f.ai_review?.verdict;
    if (verdict !== "APPROVED" && verdict !== "NEEDS_REVISION") missing.push("ai_review.verdict");
    if (typeof f.ai_review?.findings_ref !== "string" || !f.ai_review.findings_ref.trim()) missing.push("ai_review.findings_ref");
    if (schema === "intentional-change" && verdict === "NEEDS_REVISION") missing.push("ai_review.verdict=NEEDS_REVISION（尚未通过专业审查）");
  }
  return missing;
}

/** 写入 Multica Issue Metadata，供跨 Run 交接及完成任务的统计分析。 */
export function draftMetadataEntries(
  f: DraftFacts,
  opts?: { factsPath?: string; inlineMaxBytes?: number },
): Record<string, string> {
  const entries: Record<string, string> = {
    "analysis.change_kind": f.change_kind,
    "analysis.change_ref": f.change_ref,
    "analysis.verify_agent.recommendation": f.verify_agent.recommendation,
    "analysis.verify_agent.reason": f.verify_agent.reason,
    "analysis.verify_agent.focus_refs": JSON.stringify(f.verify_agent.focus_refs),
  };
  if (f.ai_review !== undefined) {
    entries["analysis.ai_review.verdict"] = f.ai_review.verdict;
    entries["analysis.ai_review.findings_ref"] = f.ai_review.findings_ref;
  }
  if (f.conclusion !== undefined) {
    // 位置未知（Gate 证据摘要等只消费固定键的场景）：保持内联，阈值判定只在
    // stage/complete 这类真正写 metadata 的路径上做，避免改变纯函数契约。
    entries["analysis.conclusion"] = opts?.factsPath
      ? conclusionProjection(f.conclusion, {
          change_ref: f.change_ref,
          factsPath: opts.factsPath,
          inlineMaxBytes: opts.inlineMaxBytes,
        }).value
      : JSON.stringify(normalizeConclusion(f.conclusion as unknown as Record<string, unknown>));
  }
  if (f.approval_scope !== undefined) {
    entries["analysis.approval_scope"] = JSON.stringify(f.approval_scope);
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Analysis Conclusion metadata 投影（2026-12-08，分析结论 metadata 投影优化方案）
//
// 全文唯一事实源 = openspec/changes/<ref>/analysis-handoff.json（被 analysis.source
// 钉 commit）；metadata 只是有界投影。结论小则内联（Multica UI 可读、行为不变），
// 超阈值转 conclusion-ref/v1 指针（ref + change_ref + sha256c + 内联 open_decisions）。
// 绝不静默截断——截断后的结论进入审批比拒绝更危险。
// ---------------------------------------------------------------------------

export const CONCLUSION_REF_SCHEMA = "conclusion-ref/v1";
export const CONCLUSION_HANDOFF_FILE = "analysis-handoff.json";
export const CONCLUSION_REF_FRAGMENT = "analysis-handoff.json#conclusion";
export const DEFAULT_CONCLUSION_INLINE_MAX_BYTES = 2048;
export const OPEN_DECISIONS_INLINE_MAX_BYTES = 2048;

/** 内联阈值（字节）：`RONDO_CONCLUSION_INLINE_MAX_BYTES` 覆盖，非法值回落默认 2048。 */
export function conclusionInlineMaxBytes(): number {
  const raw = process.env.RONDO_CONCLUSION_INLINE_MAX_BYTES?.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_CONCLUSION_INLINE_MAX_BYTES;
}

/** 规范化结论的规范 JSON（固定键序、无缩进）——sha256c 的哈希基准。 */
export function conclusionCanonicalJson(c: AnalysisConclusion): string {
  return JSON.stringify(normalizeConclusion(c as unknown as Record<string, unknown>));
}

/** sha256c：对规范 JSON 取 sha256 全哈希（与 TFS 块文本级 sha256t 区分）。 */
export function conclusionHash(c: AnalysisConclusion): string {
  return createHash("sha256").update(conclusionCanonicalJson(c), "utf8").digest("hex");
}

export interface ConclusionRef {
  schema: typeof CONCLUSION_REF_SCHEMA;
  ref: typeof CONCLUSION_REF_FRAGMENT;
  change_ref: string;
  sha256c: string;
  open_decisions?: OpenDecision[];
}

/** 只认 schema 标识；字段合法性由 conclusionRefViolations 单独判定。 */
export function isConclusionRef(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    (value as Record<string, unknown>).schema === CONCLUSION_REF_SCHEMA;
}

/** 指针形状校验（空数组 = 合法）。 */
export function conclusionRefViolations(value: unknown): string[] {
  if (!isConclusionRef(value)) return [`analysis.conclusion（${CONCLUSION_REF_SCHEMA} 形状）`];
  const ref = value as Record<string, unknown>;
  const violations: string[] = [];
  if (ref.ref !== CONCLUSION_REF_FRAGMENT) violations.push(`ref（必须为 ${CONCLUSION_REF_FRAGMENT}）`);
  if (typeof ref.change_ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref.change_ref)) {
    violations.push("change_ref（稳定 Change ID）");
  }
  if (typeof ref.sha256c !== "string" || !/^[0-9a-f]{64}$/.test(ref.sha256c)) violations.push("sha256c（64 位小写 hex）");
  violations.push(...openDecisionsViolations(ref.open_decisions));
  return violations;
}

export type ConclusionProjection =
  | { action: "inline"; value: string }
  | { action: "ref"; value: string; ref: ConclusionRef };

/** facts 文件是否就是 Change 内的 analysis-handoff.json（指针可解析的前提）。 */
function isChangeHandoffPath(factsPath: string, changeRef: string): boolean {
  const normalized = resolve(factsPath).split(sep).join("/");
  return normalized.endsWith(`/openspec/changes/${changeRef}/${CONCLUSION_HANDOFF_FILE}`);
}

/**
 * 结论投影纯函数：小结论内联（逐字节与旧行为一致）；超阈值且 facts 位于
 * Change 目录内 → 指针；超阈值但 facts 在 Change 外/位置未知 → PreconditionError
 * （指针在 commit 后不可解析，必须先把 handoff 放进 Change）。
 */
export function conclusionProjection(
  c: AnalysisConclusion,
  opts: { change_ref: string; factsPath: string; inlineMaxBytes?: number },
): ConclusionProjection {
  const normalized = normalizeConclusion(c as unknown as Record<string, unknown>);
  const inline = JSON.stringify(normalized);
  const limit = opts.inlineMaxBytes ?? conclusionInlineMaxBytes();
  if (Buffer.byteLength(inline, "utf8") <= limit) return { action: "inline", value: inline };
  if (!isChangeHandoffPath(opts.factsPath, opts.change_ref)) {
    throw new PreconditionError(
      `analysis.conclusion 超过内联阈值 ${limit}B，但 facts 不在 openspec/changes/${opts.change_ref}/${CONCLUSION_HANDOFF_FILE}；` +
      `请把分析 handoff 放入该 Change 目录后再 stage（否则指针在 commit 后不可解析）`,
    );
  }
  const openDecisions = normalized.open_decisions ?? [];
  if (openDecisions.length > 0) {
    const odBytes = Buffer.byteLength(JSON.stringify(openDecisions), "utf8");
    if (odBytes > OPEN_DECISIONS_INLINE_MAX_BYTES) {
      throw new PreconditionError(
        `open_decisions 内联 ${odBytes}B 超过上限 ${OPEN_DECISIONS_INLINE_MAX_BYTES}B；` +
        `待定守卫与恢复路由依赖它内联，请拆分/收敛未决项后再 stage`,
      );
    }
  }
  const ref: ConclusionRef = {
    schema: CONCLUSION_REF_SCHEMA,
    ref: CONCLUSION_REF_FRAGMENT,
    change_ref: opts.change_ref,
    sha256c: conclusionHash(normalized),
    ...(openDecisions.length > 0 ? { open_decisions: openDecisions } : {}),
  };
  return { action: "ref", value: JSON.stringify(ref), ref };
}
