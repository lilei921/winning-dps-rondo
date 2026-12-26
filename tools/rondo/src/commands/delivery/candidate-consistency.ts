/**
 * delivery/candidate-consistency.ts — DL-01 Candidate 变化后的只读一致性检查。
 *
 * 单一 Owner：读取本地分支/HEAD 与 pr_prep 候选提交的祖先关系，识别新提交（stale）、
 * 本地落后、历史分叉或不可观察；只做只读 git 查询，不写任何文件/元数据/远端。
 * 本模块不是 Completion/Evidence Gate：stale 仅提示按恢复顺序重新验证并生成新 Evidence。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../clients/git.js";

const SHA40_RE = /^[0-9a-f]{40}$/i;
export const MAX_CHANGED_FILES = 40;
const MAX_PATH_LENGTH = 300;

export type CandidateConsistencyStatus = "current" | "stale" | "behind" | "diverged" | "unavailable";

export interface CandidateConsistency {
  status: CandidateConsistencyStatus;
  observed_branch: string | null;
  observed_head: string | null;
  new_commits: number | null;
  changed_files: string[] | null;
  changed_files_truncated: boolean;
  reason: string | null;
}

export interface ObservedGitHead {
  branch: string | null;
  head: string | null;
}

export interface CandidateConsistencyInput {
  checkout: string | null;
  candidateCommit: string | null;
  sourceBranch: string | null;
  /** 调用方已读出的 branch/head；undefined=由本模块读取，null=已确认未检出。 */
  observed?: ObservedGitHead | null;
}

export interface ObservedHeadRead {
  ok: boolean;
  branch: string | null;
  head: string | null;
  reason: string | null;
}

function base(
  status: CandidateConsistencyStatus,
  branch: string | null,
  head: string | null,
  reason: string | null,
): CandidateConsistency {
  return {
    status,
    observed_branch: branch,
    observed_head: head,
    new_commits: null,
    changed_files: null,
    changed_files_truncated: false,
    reason,
  };
}

function cleanPath(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? "?" : ch;
  }
  return out.slice(0, MAX_PATH_LENGTH);
}

/** 只读读取本地分支与完整 HEAD；不 fetch、不读远端。 */
export function readObservedHead(checkout: string | null): ObservedHeadRead {
  if (!checkout || !existsSync(join(checkout, ".git"))) {
    return { ok: false, branch: null, head: null, reason: "checkout_unavailable" };
  }
  try {
    const branchCp = git(checkout, ["branch", "--show-current"]);
    if (branchCp.status !== 0) {
      return { ok: false, branch: null, head: null, reason: "git_branch_unavailable" };
    }
    const headCp = git(checkout, ["rev-parse", "HEAD"]);
    if (headCp.status !== 0) {
      return { ok: false, branch: branchCp.stdout.trim() || null, head: null, reason: "git_head_unavailable" };
    }
    const head = headCp.stdout.trim();
    if (!SHA40_RE.test(head)) {
      return { ok: false, branch: branchCp.stdout.trim() || null, head: null, reason: "git_head_unavailable" };
    }
    return { ok: true, branch: branchCp.stdout.trim() || null, head: head.toLowerCase(), reason: null };
  } catch {
    return { ok: false, branch: null, head: null, reason: "git_observation_failed" };
  }
}

/**
 * 判定候选与本地检出的关系。分支不匹配时不把其他分支的 HEAD 当成新候选（unavailable）。
 * stale：candidate 是当前 HEAD 的祖先且有新提交；behind：当前 HEAD 是 candidate 的祖先；
 * diverged：双向均非祖先（历史改写/换线）。
 */
export function assessCandidateConsistency(input: CandidateConsistencyInput): CandidateConsistency {
  let observed = input.observed;
  if (observed === undefined) {
    const read = readObservedHead(input.checkout);
    if (!read.ok) return base("unavailable", read.branch, read.head, read.reason);
    observed = { branch: read.branch, head: read.head };
  }
  if (!observed) return base("unavailable", null, null, "checkout_unavailable");
  const branch = typeof observed.branch === "string" ? observed.branch : null;
  const headRaw = typeof observed.head === "string" ? observed.head : null;
  const head = headRaw && SHA40_RE.test(headRaw) ? headRaw.toLowerCase() : null;
  if (!head) return base("unavailable", branch, null, "git_head_unavailable");
  if (!input.candidateCommit || !SHA40_RE.test(input.candidateCommit)) {
    return base("unavailable", branch, head, "invalid_candidate_commit");
  }
  if (input.sourceBranch && branch && branch !== input.sourceBranch) {
    return base("unavailable", branch, head, "local_branch_mismatch");
  }
  const candidate = input.candidateCommit.toLowerCase();
  if (head === candidate) {
    return {
      status: "current",
      observed_branch: branch,
      observed_head: head,
      new_commits: 0,
      changed_files: [],
      changed_files_truncated: false,
      reason: null,
    };
  }
  if (!input.checkout || !existsSync(join(input.checkout, ".git"))) {
    return base("unavailable", branch, head, "checkout_unavailable");
  }
  try {
    const forward = git(input.checkout, ["merge-base", "--is-ancestor", candidate, head]);
    if (forward.status === 0) {
      let newCommits: number | null = null;
      const countCp = git(input.checkout, ["rev-list", "--count", `${candidate}..${head}`]);
      if (countCp.status === 0 && /^\d+$/.test(countCp.stdout.trim())) {
        newCommits = Number(countCp.stdout.trim());
      }
      let changedFiles: string[] | null = null;
      let truncated = false;
      const diffCp = git(input.checkout, [
        "diff", "--name-only", "--no-ext-diff", "--no-renames", `${candidate}..${head}`, "--",
      ]);
      if (diffCp.status === 0) {
        const paths = diffCp.stdout.split(/\r?\n/).filter((line) => line !== "");
        truncated = paths.length > MAX_CHANGED_FILES;
        changedFiles = paths.slice(0, MAX_CHANGED_FILES).map(cleanPath);
      }
      return {
        status: "stale",
        observed_branch: branch,
        observed_head: head,
        new_commits: newCommits,
        changed_files: changedFiles,
        changed_files_truncated: truncated,
        reason: null,
      };
    }
    if (forward.status === 1) {
      const reverse = git(input.checkout, ["merge-base", "--is-ancestor", head, candidate]);
      if (reverse.status === 0) {
        return base("behind", branch, head, "local_checkout_behind_candidate");
      }
      if (reverse.status === 1) {
        return base("diverged", branch, head, "history_diverged");
      }
    }
    return base("unavailable", branch, head, "ancestry_unavailable");
  } catch {
    return base("unavailable", branch, head, "git_observation_failed");
  }
}
