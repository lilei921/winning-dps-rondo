import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execaSync } from "execa";
import { assessCandidateConsistency, readObservedHead } from "./candidate-consistency.js";

function git(cwd: string, ...args: string[]): string {
  return execaSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).stdout.trim();
}

function repo(t: { after: (fn: () => void) => void }, branch = "feat/1"): string {
  const base = mkdtempSync(join(tmpdir(), "rondo-candidate-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  git(base, "init", "-b", branch);
  writeFileSync(join(base, "a.txt"), "v1\n");
  git(base, "add", ".");
  git(base, "commit", "-m", "c1");
  return base;
}

test("assessCandidateConsistency：HEAD==candidate 为 current；checkout 缺失为 unavailable", (t) => {
  const dir = repo(t);
  const head = git(dir, "rev-parse", "HEAD");
  const current = assessCandidateConsistency({
    checkout: dir,
    candidateCommit: head,
    sourceBranch: "feat/1",
  });
  assert.equal(current.status, "current");
  assert.equal(current.observed_head, head);
  assert.equal(current.new_commits, 0);
  assert.deepEqual(current.changed_files, []);
  assert.equal(current.reason, null);

  const missing = assessCandidateConsistency({
    checkout: join(dir, "missing"),
    candidateCommit: head,
    sourceBranch: "feat/1",
  });
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.reason, "checkout_unavailable");
  assert.equal(readObservedHead(join(dir, "missing")).reason, "checkout_unavailable");
});

test("assessCandidateConsistency：candidate 是 HEAD 祖先 → stale，并给出变更文件/新提交数", (t) => {
  const dir = repo(t);
  const old = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "v2\n");
  writeFileSync(join(dir, "b.txt"), "new\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "c2");
  const head = git(dir, "rev-parse", "HEAD");

  const stale = assessCandidateConsistency({
    checkout: dir,
    candidateCommit: old,
    sourceBranch: "feat/1",
  });
  assert.equal(stale.status, "stale");
  assert.equal(stale.observed_head, head);
  assert.equal(stale.new_commits, 1);
  assert.deepEqual(stale.changed_files, ["a.txt", "b.txt"]);
  assert.equal(stale.changed_files_truncated, false);
  assert.equal(stale.reason, null);
});

test("assessCandidateConsistency：本地 HEAD 落后/分叉/分支不匹配分别分类，不误报 stale", (t) => {
  const dir = repo(t);
  const head = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "v2\n");
  git(dir, "commit", "-am", "c2");
  const candidate = git(dir, "rev-parse", "HEAD");

  const behind = assessCandidateConsistency({
    checkout: dir,
    candidateCommit: candidate,
    sourceBranch: "feat/1",
    observed: { branch: "feat/1", head },
  });
  assert.equal(behind.status, "behind");
  assert.equal(behind.reason, "local_checkout_behind_candidate");

  git(dir, "checkout", "-b", "other", head);
  writeFileSync(join(dir, "c.txt"), "other\n");
  git(dir, "add", "c.txt");
  git(dir, "commit", "-m", "diverge");
  const diverged = assessCandidateConsistency({
    checkout: dir,
    candidateCommit: candidate,
    sourceBranch: "other",
  });
  assert.equal(diverged.status, "diverged");
  assert.equal(diverged.reason, "history_diverged");

  const branchMismatch = assessCandidateConsistency({
    checkout: dir,
    candidateCommit: candidate,
    sourceBranch: "feat/1",
  });
  assert.equal(branchMismatch.status, "unavailable");
  assert.equal(branchMismatch.reason, "local_branch_mismatch");
  assert.equal(branchMismatch.observed_branch, "other");
});

test("assessCandidateConsistency：非法候选/损坏或未注入观察都为 unavailable，不伪造 current", (t) => {
  const dir = repo(t);
  assert.equal(assessCandidateConsistency({
    checkout: dir,
    candidateCommit: "abc",
    sourceBranch: "feat/1",
  }).reason, "invalid_candidate_commit");
  assert.equal(assessCandidateConsistency({
    checkout: dir,
    candidateCommit: "a".repeat(40),
    sourceBranch: "feat/1",
    observed: null,
  }).reason, "checkout_unavailable");
  assert.equal(assessCandidateConsistency({
    checkout: dir,
    candidateCommit: "a".repeat(40),
    sourceBranch: "feat/1",
    observed: { branch: "feat/1", head: null },
  }).reason, "git_head_unavailable");
  const noGit = join(dir, "nogit");
  mkdirSync(noGit);
  assert.equal(assessCandidateConsistency({
    checkout: noGit,
    candidateCommit: "a".repeat(40),
    sourceBranch: "feat/1",
  }).reason, "checkout_unavailable");
});
