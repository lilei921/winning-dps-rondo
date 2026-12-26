import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { skillLayoutFields } from "../../clients/config-discovery.js";
import { validationBriefProjection } from "../../clients/validation-config.js";
import { isDirectBugDelivery } from "../bug/finalize-facts.js";
import { assessCandidateConsistency, type ObservedGitHead } from "./candidate-consistency.js";
import { candidateMatchesEvidence, type CandidateIdentity } from "./current-evidence.js";

type Metadata = Record<string, string | undefined>;
type JsonObject = Record<string, unknown>;
type FactStatus = "recorded" | "not_recorded" | "invalid";

interface ParsedArray {
  status: FactStatus;
  entries: unknown[];
}

interface EvidenceCommit {
  repo_path?: string;
  sha?: string;
}

interface EvidenceFileProjection {
  file: string;
  status: "recorded" | "invalid";
  task_refs?: string[];
  commits?: EvidenceCommit[];
  contract_files_present?: boolean;
}

interface RecoveryRegistryRepo {
  repo_path?: string;
  repo_type?: string;
  validation?: unknown;
}

export interface RecoveryProjectionInput {
  metadata: Metadata;
  issueStatus?: string;
  registry: Record<string, RecoveryRegistryRepo>;
  rootRepo?: string | null;
  changeDir?: string | null;
  changeRef?: string | null;
  issueKey?: string;
  configPath?: string;
  /** 调用方已读出的本地 branch/head（key=repo_key；root@ 使用 "root"）。 */
  observed?: Record<string, ObservedGitHead | null>;
}

type MatchedEvidence = {
  status: "matched" | "not_matched" | "unavailable";
  matched_files: string[];
};

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function parseArray(raw: string | undefined): ParsedArray {
  if (raw === undefined || raw.trim() === "") return { status: "not_recorded", entries: [] };
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value)
      ? { status: "recorded", entries: value }
      : { status: "invalid", entries: [] };
  } catch {
    return { status: "invalid", entries: [] };
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function safeUrl(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.search || url.hash) return null;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return null;
  }
}

function candidateProjection(entry: unknown): CandidateIdentity & {
  source_branch: string | null;
  target_branch: string | null;
  title: string | null;
  description_ref: string | null;
  supersedes: string | null;
} {
  const value = isObject(entry) ? entry : {};
  return {
    repo_key: text(value.repo_key) ?? undefined,
    candidate_commit: text(value.candidate_commit) ?? undefined,
    source_branch: text(value.source_branch),
    target_branch: text(value.target_branch),
    title: text(value.title),
    description_ref: text(value.description_ref),
    supersedes: text(value.supersedes),
  };
}

function readEvidenceFiles(changeDir: string, changeRef: string): {
  status: "recorded" | "not_recorded" | "invalid";
  files: EvidenceFileProjection[];
  parsed: Array<{ file: string; changeRef: string; commits: EvidenceCommit[] }>;
} {
  if (!existsSync(changeDir)) return { status: "not_recorded", files: [], parsed: [] };
  let names: string[];
  try {
    names = readdirSync(changeDir).filter(name => /^evidence.*\.json$/i.test(name)).sort();
  } catch {
    return { status: "invalid", files: [], parsed: [] };
  }
  const files: EvidenceFileProjection[] = [];
  const parsed: Array<{ file: string; changeRef: string; commits: EvidenceCommit[] }> = [];
  for (const file of names) {
    let value: unknown;
    try { value = JSON.parse(readFileSync(join(changeDir, file), "utf8")); }
    catch {
      files.push({ file, status: "invalid" });
      continue;
    }
    if (!isObject(value)) {
      files.push({ file, status: "invalid" });
      continue;
    }
    const commits = Array.isArray(value.commits)
      ? value.commits.filter(isObject).map(commit => ({
        ...(text(commit.repo_path) ? { repo_path: text(commit.repo_path)! } : {}),
        ...(text(commit.sha) ? { sha: text(commit.sha)! } : {}),
      }))
      : [];
    const contractFiles = isObject(value.contract_files) && isObject(value.contract_files.files)
      ? Object.keys(value.contract_files.files).length > 0
      : false;
    files.push({
      file,
      status: "recorded",
      task_refs: strings(value.task_refs),
      commits,
      contract_files_present: contractFiles,
    });
    if (value.change_ref === changeRef) parsed.push({ file, changeRef, commits });
  }
  const currentCount = files.filter(file => file.status === "recorded").length;
  return {
    status: currentCount > 0 ? "recorded" : files.some(file => file.status === "invalid") ? "invalid" : "not_recorded",
    files,
    parsed,
  };
}

function lastSuccessfulStage(
  md: Metadata, issueStatus: string | undefined, dispatches: ParsedArray,
  candidates: ParsedArray, currentPr: ParsedArray,
): { status: "recorded"; stage: string; fact: string } | { status: "not_recorded" } {
  const checks: Array<[string, string, boolean]> = [
    ["analysis_gate_passed", "analysis.gate.result", md["analysis.gate.result"] === "PASS"],
    ["analysis_approved", "analysis.human_approval", !!text(md["analysis.human_approval"])],
    ["analysis_merged", "analysis.master_merge", !!text(md["analysis.master_merge"])],
    ["development_dispatched", "dev.dispatch", dispatches.entries.some(entry => isObject(entry) && entry.active === true)],
    ["candidate_prepared", "pr_prep", candidates.entries.some(entry => {
      const candidate = candidateProjection(entry);
      return !!candidate.repo_key && /^[0-9a-f]{40}$/i.test(candidate.candidate_commit ?? "");
    })],
    ["pr_facts_recorded", "current_pr", currentPr.entries.some(isObject)],
    ["tfs_writeback_recorded", "delivery.tfs_written", md["delivery.tfs_written"] === "true"],
    ["issue_done", "issue.status", issueStatus === "done"],
  ];
  const found = [...checks].reverse().find(([, , present]) => present);
  return found ? { status: "recorded", stage: found[0], fact: found[1] } : { status: "not_recorded" };
}

function isRootCandidateKey(repoKey: string): boolean {
  return repoKey === "root" || repoKey.startsWith("root@");
}

function candidateCheckout(input: RecoveryProjectionInput, repoKey: string | undefined): string | null {
  if (!repoKey || !input.rootRepo) return null;
  if (isRootCandidateKey(repoKey)) return input.rootRepo;
  const repoPath = input.registry[repoKey]?.repo_path;
  return repoPath ? join(dirname(input.rootRepo), repoPath) : null;
}

function observedFor(input: RecoveryProjectionInput, repoKey: string | undefined): ObservedGitHead | null | undefined {
  if (!repoKey || !input.observed) return undefined;
  const key = isRootCandidateKey(repoKey) ? "root" : repoKey;
  return Object.prototype.hasOwnProperty.call(input.observed, key) ? input.observed[key] : undefined;
}

function quote(value: string): string {
  let clean = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    clean += code < 0x20 || code === 0x7f ? " " : ch;
  }
  return `"${clean.slice(0, 4096).replace(/"/g, "\\\"")}"`;
}

function localValidationReference(input: RecoveryProjectionInput, repoKey: string): string | null {
  if (!input.configPath) return null;
  let skillsRoot: string | null = null;
  try {
    skillsRoot = skillLayoutFields(input.configPath, "engineering").skills_root ?? null;
  } catch {
    skillsRoot = null;
  }
  if (!skillsRoot) skillsRoot = dirname(dirname(dirname(input.configPath)));
  const file = input.registry[repoKey]?.repo_type === "frontend"
    ? "frontend-local-validation.md"
    : "backend-local-validation.md";
  const reference = join(skillsRoot, "engineering", "references", file);
  return existsSync(reference) ? reference : null;
}

function recoveryCommands(input: RecoveryProjectionInput, candidate: {
  repo_key?: string | null;
  source_branch: string | null;
  target_branch?: string | null;
  title: string | null;
  description_ref: string | null;
}, observedHead: string | null, directBug: boolean): Record<string, string> {
  const configArg = quote(input.configPath ?? "<config-path>");
  const issueArg = input.issueKey ?? "<KEY>";
  if (directBug) {
    return {
      bug_deliver: `rondo bug deliver --config ${configArg} --issue ${quote(issueArg)} --evidence <new-bug-evidence.json>`,
    };
  }
  const repoArg = candidate.repo_key && isRootCandidateKey(candidate.repo_key) ? "root" : (candidate.repo_key ?? "<repo>");
  const changeRef = input.changeRef ?? "<change-ref>";
  const openspecRoot = input.changeDir ? dirname(dirname(input.changeDir)) : "<openspec-root>";
  const prPrepParts = [
    "rondo dev pr-prep",
    `--config ${configArg}`,
    `--issue ${quote(issueArg)}`,
    `--repo ${quote(repoArg)}`,
    `--change-ref ${quote(changeRef)}`,
    `--candidate-commit ${observedHead ?? "<new-head-sha>"}`,
    `--title ${quote(candidate.title ?? "<PR 标题>")}`,
  ];
  if (candidate.source_branch) prPrepParts.push(`--source-branch ${quote(candidate.source_branch)}`);
  if (candidate.target_branch) prPrepParts.push(`--target-branch ${quote(candidate.target_branch)}`);
  const descPath = candidate.description_ref?.startsWith("file:") ? candidate.description_ref.slice(5) : null;
  if (descPath && existsSync(descPath)) prPrepParts.push(`--description ${quote(descPath)}`);
  return {
    evidence_init:
      `rondo dev evidence-init --issue ${quote(issueArg)} --change-ref ${quote(changeRef)} --task-refs <task-refs>` +
      ` --config ${configArg}`,
    pr_prep: prPrepParts.join(" "),
    completion_gate:
      `rondo dev check-completion --openspec-root ${quote(openspecRoot)} --change-ref ${quote(changeRef)}` +
      ` --task-refs <task-refs> --evidence <new-evidence.json> --issue ${quote(issueArg)}` +
      ` --registry-config ${configArg}`,
    pr_materialize: `rondo pr materialize --issue ${quote(issueArg)} --config ${configArg}`,
    finalize: `rondo delivery finalize --issue ${quote(issueArg)} --config ${configArg} --phase all`,
  };
}

/** 只读恢复投影：不做 Completion/Evidence Gate 判定，也不把身份匹配写成 PASS。 */
export function projectRecovery(input: RecoveryProjectionInput): Record<string, unknown> {
  const md = input.metadata;
  const prep = parseArray(md.pr_prep);
  const currentPr = parseArray(md.current_pr);
  const dispatches = parseArray(md["dev.dispatch"]);
  const directBug = isDirectBugDelivery(md as Record<string, string>);
  const bugDelivery = directBug ? parseArray(md["bug.delivery"]) : null;

  let evidenceStatus = "not_recorded";
  let evidenceFiles: EvidenceFileProjection[] | null = [];
  let parsedEvidence: Array<{ file: string; changeRef: string; commits: EvidenceCommit[] }> = [];
  if (directBug) {
    evidenceStatus = bugDelivery!.status;
    evidenceFiles = null;
  } else if (!input.changeDir || !input.changeRef) {
    evidenceStatus = "unavailable";
    evidenceFiles = null;
  } else {
    const scanned = readEvidenceFiles(input.changeDir, input.changeRef);
    evidenceStatus = scanned.status;
    evidenceFiles = scanned.files;
    parsedEvidence = scanned.parsed;
  }

  const bugEntries = (bugDelivery?.entries ?? []).filter(isObject);
  const evidenceAvailable = directBug ? evidenceStatus === "recorded" : !!input.rootRepo && evidenceStatus !== "unavailable";
  const matchEvidence = (candidate: CandidateIdentity): MatchedEvidence => {
    const matchedFiles: string[] = [];
    if (directBug) {
      const matched = bugEntries.some(bug =>
        text(bug.repo_key) === candidate.repo_key &&
        text(bug.candidate_commit)?.toLowerCase() === candidate.candidate_commit?.toLowerCase());
      if (matched) matchedFiles.push("bug.delivery");
    } else if (input.rootRepo) {
      for (const evidence of parsedEvidence) {
        if (candidateMatchesEvidence(candidate, evidence.commits, input.registry, input.rootRepo)) {
          matchedFiles.push(evidence.file);
        }
      }
    }
    return {
      status: !evidenceAvailable ? "unavailable" : matchedFiles.length > 0 ? "matched" : "not_matched",
      matched_files: matchedFiles,
    };
  };

  const recoveryItems: Array<Record<string, unknown>> = [];
  const candidates = prep.entries.map((entry, index) => {
    const candidate = candidateProjection(entry);
    const checkout = candidateCheckout(input, candidate.repo_key);
    const consistency = assessCandidateConsistency({
      checkout,
      candidateCommit: candidate.candidate_commit ?? null,
      sourceBranch: candidate.source_branch,
      observed: observedFor(input, candidate.repo_key),
    });
    const evidence = matchEvidence(candidate);
    const historical = consistency.status === "stale";
    const oldEvidence = {
      status: evidence.matched_files.length > 0 ? "historical" : "not_matched",
      matched_files: evidence.matched_files,
    };
    const candidateItem: Record<string, unknown> = {
      index,
      repo_key: candidate.repo_key ?? null,
      candidate_commit: candidate.candidate_commit ?? null,
      candidate_consistency: consistency,
      supersedes: candidate.supersedes,
      source_branch: candidate.source_branch,
      target_branch: candidate.target_branch,
      title: candidate.title,
      description_ref: candidate.description_ref,
      historical,
      evidence,
    };
    if (consistency.status === "stale") {
      const newHead = consistency.observed_head;
      const newHeadCandidate: CandidateIdentity = {
        repo_key: candidate.repo_key,
        candidate_commit: newHead ?? undefined,
      };
      const newHeadEvidence = newHead
        ? matchEvidence(newHeadCandidate)
        : { status: "unavailable" as const, matched_files: [] };
      const revalidation = directBug
        ? {
          status: "not_registered" as const,
          reference: null,
          reason: "独立 Bug 交付按 bug.delivery 证据恢复，不登记 dev validate 检查",
        }
        : validationBriefProjection(
          input.issueKey ?? "<KEY>",
          candidate.repo_key ?? "",
          input.registry[candidate.repo_key ?? ""],
          localValidationReference(input, candidate.repo_key ?? ""),
        );
      recoveryItems.push({
        action: "revalidate_and_re_prepare",
        repo_key: candidate.repo_key,
        candidate_commit: candidate.candidate_commit,
        source_branch: candidate.source_branch,
        target_branch: candidate.target_branch,
        title: candidate.title,
        observed_head: newHead,
        new_commits: consistency.new_commits,
        changed_files: consistency.changed_files,
        changed_files_truncated: consistency.changed_files_truncated,
        old_evidence: oldEvidence,
        new_head_evidence: newHeadEvidence,
        validation_required: newHeadEvidence.status !== "matched",
        revalidation,
        commands: recoveryCommands(input, candidate, newHead, directBug),
        note:
          "旧 Candidate 与旧 Evidence 保留为历史；仅改 Evidence SHA 不能解除阻断。按 revalidation 缩小范围重验，" +
          "生成新 HEAD 的 Evidence 后重跑 PR Prep / Completion Gate，再更新或新建 PR，Finalize 使用最新一致 Facts。",
      });
    } else if (consistency.status === "diverged" || consistency.status === "behind") {
      recoveryItems.push({
        action: "manual_review",
        repo_key: candidate.repo_key,
        candidate_commit: candidate.candidate_commit,
        observed_branch: consistency.observed_branch,
        observed_head: consistency.observed_head,
        consistency,
        old_evidence: oldEvidence,
        note:
          "本地分支与 pr_prep 候选不是直系祖先关系（历史改写/分支切换或本地落后），不可自动更新候选；" +
          "先人工核对分支与提交，再验证并生成新 Evidence 后重跑 PR Prep；禁止改写旧 Evidence SHA。",
      });
    }
    return candidateItem;
  });

  const candidateRecoveryStatus = recoveryItems.some(item => item.action === "manual_review")
    ? "blocked"
    : recoveryItems.length > 0 ? "required" : "none";
  const candidateRecovery = {
    status: candidateRecoveryStatus,
    items: recoveryItems,
    note:
      "Candidate 变化只读投影：stale 需重验并生成新 Evidence 后重跑 PR Prep/Completion Gate；" +
      "旧候选与旧 Evidence 保留为历史，仅改 Evidence.commits[].sha 不得解除阻断。",
  };

  const bugEvidence = directBug ? bugEntries.map((entry, index) => ({
    index,
    repo_key: text(entry.repo_key),
    candidate_commit: text(entry.candidate_commit),
    regression_result: isObject(entry.regression) ? text(entry.regression.result) : null,
    local_validation_result: isObject(entry.local_validation) ? text(entry.local_validation.result) : null,
    code_review_result: isObject(entry.code_review) ? text(entry.code_review.result) : null,
  })) : null;

  return {
    candidates: { status: prep.status, source: "pr_prep", entries: candidates },
    candidate_recovery: candidateRecovery,
    pull_requests: {
      status: currentPr.status,
      source: "current_pr",
      entries: currentPr.entries.map((entry, index) => {
        const value = isObject(entry) ? entry : {};
        return {
          index,
          repo_key: text(value.repo_key),
          pr_id: typeof value.pr_id === "number" ? value.pr_id : null,
          pr_url: safeUrl(value.pr_url),
          source_branch: text(value.source_branch),
          target_branch: text(value.target_branch),
        };
      }),
    },
    tfs: {
      id: text(md["tfs.id"]),
      type: text(md["tfs.type"]),
      writeback_recorded: md["delivery.tfs_written"] === "true",
    },
    evidence: {
      mode: directBug ? "bug.delivery" : "openspec",
      status: evidenceStatus,
      files: evidenceFiles,
      bug_entries: bugEvidence,
      note: "仅投影身份与存在性；matched 不代表 Completion/Evidence Gate PASS",
    },
    last_successful_stage: lastSuccessfulStage(md, input.issueStatus, dispatches, prep, currentPr),
  };
}
