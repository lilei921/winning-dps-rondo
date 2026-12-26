/**
 * 准入事实包（AN-2）：`analysis.intake_facts` 的结构校验、规范化与可验证性检查。
 * 只提供事实可追溯/新鲜度判定，不替代 Analysis Gate 或 Evidence 校验。
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git } from "../../clients/git.js";
import { loadRepoContext, type RepoContext } from "../../clients/repo-context.js";
import { ANALYSIS_INTAKE_SCHEMA_VERSION } from "./contract.js";

export type IntakeScope = "in_gap" | "no_gap" | "unknown";
export const INTAKE_SCOPES: readonly IntakeScope[] = ["in_gap", "no_gap", "unknown"];

export interface IntakeEvidence {
  path: string;
  note: string;
  lines?: [number, number];
}

export interface IntakeCandidate {
  repo_id: string;
  repo_path: string;
  commit: string;
  scope: IntakeScope;
  evidence: IntakeEvidence[];
}

export interface IntakeFacts {
  schema: typeof ANALYSIS_INTAKE_SCHEMA_VERSION;
  tfs_id: string;
  source_revision: string;
  tfs_changed_at?: string;
  body_excerpt?: string;
  body_blank_template?: boolean;
  suggested_goal: string;
  candidates: IntakeCandidate[];
  open_questions: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], what: string, missing: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) missing.push(`${what}.${key}（未知字段）`);
  }
}

function safeRepoPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value) return false;
  if (value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  return value.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** strict intake facts 校验：未知字段/路径穿越/非法枚举/非 40 位 commit 均拒绝。 */
export function validateIntakeFacts(value: unknown): string[] {
  const missing: string[] = [];
  if (!isRecord(value)) return ["intake facts（必须为 JSON 对象）"];
  checkKeys(value, ["schema", "tfs_id", "source_revision", "tfs_changed_at", "body_excerpt", "body_blank_template",
    "suggested_goal", "candidates", "open_questions"], "intake", missing);
  if (value.schema !== ANALYSIS_INTAKE_SCHEMA_VERSION) {
    missing.push(`schema（必须为 ${ANALYSIS_INTAKE_SCHEMA_VERSION}）`);
  }
  if (typeof value.tfs_id !== "string" || !value.tfs_id.trim()) missing.push("tfs_id（必填非空字符串）");
  if (typeof value.source_revision !== "string" || !value.source_revision.trim()) missing.push("source_revision（必填非空字符串）");
  if (value.tfs_changed_at !== undefined && (typeof value.tfs_changed_at !== "string" || !value.tfs_changed_at.trim())) {
    missing.push("tfs_changed_at（存在时必须非空字符串）");
  }
  if (value.body_excerpt !== undefined && typeof value.body_excerpt !== "string") missing.push("body_excerpt（必须为字符串）");
  if (value.body_blank_template !== undefined && typeof value.body_blank_template !== "boolean") {
    missing.push("body_blank_template（必须为布尔值）");
  }
  if (typeof value.suggested_goal !== "string" || !value.suggested_goal.trim()) missing.push("suggested_goal（必填非空字符串）");
  if (!Array.isArray(value.candidates) || value.candidates.length === 0) {
    missing.push("candidates（必填非空数组）");
  } else {
    value.candidates.forEach((raw: unknown, i: number) => {
      const p = `candidates[${i}]`;
      if (!isRecord(raw)) {
        missing.push(`${p}（必须为对象）`);
        return;
      }
      checkKeys(raw, ["repo_id", "repo_path", "commit", "scope", "evidence"], p, missing);
      if (typeof raw.repo_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.repo_id)) {
        missing.push(`${p}.repo_id（必填合法 repo_id）`);
      }
      if (!safeRepoPath(raw.repo_path) || raw.repo_path.includes("/")) {
        missing.push(`${p}.repo_path（必须是仓库 basename，无路径分隔符）`);
      }
      if (typeof raw.commit !== "string" || !/^[0-9a-f]{40}$/.test(raw.commit)) {
        missing.push(`${p}.commit（必须为 40 位小写 hex commit）`);
      }
      if (typeof raw.scope !== "string" || !(INTAKE_SCOPES as readonly string[]).includes(raw.scope)) {
        missing.push(`${p}.scope（in_gap/no_gap/unknown）`);
      }
      if (!Array.isArray(raw.evidence) || raw.evidence.length === 0) {
        missing.push(`${p}.evidence（必填非空数组）`);
      } else {
        raw.evidence.forEach((er: unknown, j: number) => {
          const ep = `${p}.evidence[${j}]`;
          if (!isRecord(er)) {
            missing.push(`${ep}（必须为对象）`);
            return;
          }
          checkKeys(er, ["path", "note", "lines"], ep, missing);
          if (!safeRepoPath(er.path)) missing.push(`${ep}.path（repo 相对 POSIX 路径，禁止穿越）`);
          if (typeof er.note !== "string" || !er.note.trim()) missing.push(`${ep}.note（非空事实说明）`);
          if (er.lines !== undefined) {
            const l = er.lines;
            if (!Array.isArray(l) || l.length !== 2 || !l.every((n) => Number.isInteger(n) && n > 0) || l[0] > l[1]) {
              missing.push(`${ep}.lines（必须是 [start, end] 正整数且 start<=end）`);
            }
          }
        });
      }
    });
  }
  if (value.open_questions !== undefined) {
    if (!Array.isArray(value.open_questions) || value.open_questions.some((q) => typeof q !== "string" || !q.trim())) {
      missing.push("open_questions（必须为非空字符串数组）");
    }
  }
  return missing;
}

/** 校验并归一固定键序/trim，用于幂等 metadata 写入与比较。 */
export function normalizeIntakeFacts(value: unknown): IntakeFacts {
  const missing = validateIntakeFacts(value);
  if (missing.length > 0) throw new Error(`intake facts 非法: ${missing.join("; ")}`);
  const v = value as Record<string, unknown>;
  const norm: IntakeFacts = {
    schema: ANALYSIS_INTAKE_SCHEMA_VERSION,
    tfs_id: String(v.tfs_id).trim(),
    source_revision: String(v.source_revision).trim(),
    ...(v.tfs_changed_at !== undefined ? { tfs_changed_at: String(v.tfs_changed_at).trim() } : {}),
    ...(v.body_excerpt !== undefined ? { body_excerpt: String(v.body_excerpt) } : {}),
    ...(v.body_blank_template !== undefined ? { body_blank_template: Boolean(v.body_blank_template) } : {}),
    suggested_goal: String(v.suggested_goal).trim(),
    candidates: (v.candidates as unknown[]).map((raw) => {
      const c = raw as Record<string, unknown>;
      return {
        repo_id: String(c.repo_id).trim(),
        repo_path: String(c.repo_path).trim(),
        commit: String(c.commit),
        scope: c.scope as IntakeScope,
        evidence: (c.evidence as unknown[]).map((er) => {
          const e = er as Record<string, unknown>;
          return {
            path: String(e.path).trim(),
            note: String(e.note).trim(),
            ...(e.lines !== undefined ? { lines: [Number((e.lines as number[])[0]), Number((e.lines as number[])[1])] as [number, number] } : {}),
          };
        }),
      };
    }),
    open_questions: ((v.open_questions as string[] | undefined) ?? []).map((q) => q.trim()),
  };
  return norm;
}

/** 来源版本/身份新鲜度（与 Issue metadata 对比；漂移即回退完整探索）。 */
export function intakeMetadataReasons(pkg: IntakeFacts, meta: Record<string, unknown>): string[] {
  const reasons: string[] = [];
  const metaTfsId = meta["tfs.id"];
  if (metaTfsId !== undefined && metaTfsId !== null && String(metaTfsId).trim() !== pkg.tfs_id) {
    reasons.push(`tfs.id 漂移（包=${pkg.tfs_id} 当前=${String(metaTfsId)}）`);
  }
  const metaChanged = meta["tfs.changed_at"] ?? meta["tfs.source_revision"];
  if (typeof metaChanged === "string" && metaChanged.trim() !== "") {
    const expected = pkg.tfs_changed_at ?? pkg.source_revision;
    if (expected !== metaChanged.trim()) {
      reasons.push(`来源版本漂移（包=${expected} 当前=${metaChanged.trim()}）`);
    }
  }
  if (pkg.tfs_changed_at !== undefined) {
    const metaExplicit = meta["tfs.changed_at"];
    if (typeof metaExplicit === "string" && metaExplicit.trim() !== "" && pkg.tfs_changed_at !== metaExplicit.trim()) {
      reasons.push(`tfs_changed_at 漂移（包=${pkg.tfs_changed_at} 当前=${metaExplicit.trim()}）`);
    }
  }
  return reasons;
}

function gitStatus(cwd: string, args: string[]): number {
  return git(cwd, args).status;
}

/**
 * 在根仓旁平铺布局中逐个核验候选仓库事实：
 * repo-context 映射一致、commit 对象存在且是 HEAD 祖先、证据路径在 commit 存在且 commit..HEAD 未改动。
 * 任一候选无法核验即整体回退完整探索（fail-closed，不静默采用陈旧事实）。
 */
export function verifyIntakePackage(
  pkg: IntakeFacts,
  rootRepo: string,
  meta: Record<string, unknown>,
  context?: RepoContext,
): { usable: boolean; reasons: string[] } {
  const reasons = intakeMetadataReasons(pkg, meta);
  let ctx = context;
  if (!ctx) {
    const contextPath = join(rootRepo, "docs", "config", "repo-context.yaml");
    try {
      ctx = loadRepoContext(contextPath);
    } catch (exc) {
      reasons.push(`无法读取 repo-context: ${exc instanceof Error ? exc.message : String(exc)}`);
      return { usable: false, reasons };
    }
  }
  for (const candidate of pkg.candidates) {
    const label = `${candidate.repo_id}@${candidate.repo_path}`;
    const entry = ctx.repos.find((r) => r.repoId === candidate.repo_id);
    if (!entry) {
      reasons.push(`${label}: repo_id 不在 repo-context`);
      continue;
    }
    if (entry.repoPath !== candidate.repo_path) {
      reasons.push(`${label}: repo_path 与 repo-context(${entry.repoPath}) 不一致`);
      continue;
    }
    const repoDir = resolve(dirname(rootRepo), candidate.repo_path);
    if (!existsSync(repoDir)) {
      reasons.push(`${label}: 候选仓库目录不存在`);
      continue;
    }
    if (gitStatus(repoDir, ["cat-file", "-e", `${candidate.commit}^{commit}`]) !== 0) {
      reasons.push(`${label}: commit ${candidate.commit} 在本地仓库不存在`);
      continue;
    }
    const head = git(repoDir, ["rev-parse", "HEAD"]);
    if (head.status !== 0 || !head.stdout.trim()) {
      reasons.push(`${label}: 无法读取 HEAD`);
      continue;
    }
    const anc = gitStatus(repoDir, ["merge-base", "--is-ancestor", candidate.commit, "HEAD"]);
    if (anc === 1) {
      reasons.push(`${label}: commit 不在当前 HEAD 祖先链（分支已改写/回退）`);
      continue;
    }
    if (anc !== 0) {
      reasons.push(`${label}: commit 祖先关系无法核验`);
      continue;
    }
    for (const ev of candidate.evidence) {
      if (gitStatus(repoDir, ["cat-file", "-e", `${candidate.commit}:${ev.path}`]) !== 0) {
        reasons.push(`${label}: 证据路径在 commit 不存在: ${ev.path}`);
        continue;
      }
      const diff = gitStatus(repoDir, ["diff", "--quiet", candidate.commit, "HEAD", "--", ev.path]);
      if (diff === 1) reasons.push(`${label}: 证据路径自 commit 后已变更: ${ev.path}`);
      else if (diff !== 0) reasons.push(`${label}: 证据路径差异无法核验: ${ev.path}`);
    }
  }
  return { usable: reasons.length === 0, reasons };
}
