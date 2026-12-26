import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execaSync } from "execa";

import { candidateMatchesEvidence } from "./current-evidence.js";
import { projectRecovery } from "./recovery-projection.js";

const SHA = "a".repeat(40);

function fixtureGit(t: { after: (fn: () => void) => void }, branch = "feat/20"): {
  dir: string; app: string; oldHead: string; newHead: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "rondo-recovery-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "app");
  mkdirSync(app, { recursive: true });
  const git = (...args: string[]) => execaSync("git", args, {
    cwd: app,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).stdout.trim();
  git("init", "-b", branch);
  writeFileSync(join(app, "a.txt"), "v1\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const oldHead = git("rev-parse", "HEAD");
  writeFileSync(join(app, "a.txt"), "v2\n");
  git("commit", "-am", "c2");
  const newHead = git("rev-parse", "HEAD");
  return { dir, app, oldHead, newHead };
}

function registeredConfig(dir: string): { configPath: string; skillsRoot: string } {
  const skillsRoot = join(dir, "workspace-skills");
  mkdirSync(join(skillsRoot, "engineering", "config"), { recursive: true });
  mkdirSync(join(skillsRoot, "engineering", "references"), { recursive: true });
  writeFileSync(join(skillsRoot, "engineering", "references", "backend-local-validation.md"), "ref\n");
  return { configPath: join(skillsRoot, "engineering", "config", "repo-registry.json"), skillsRoot };
}

test("candidateMatchesEvidence：跨 Run 完整路径/basename 与 SHA 前缀匹配保持 Gate 同源", () => {
  const root = join(tmpdir(), "run-b", "spec");
  const registry = { app: { repo_path: "app" } };
  assert.equal(candidateMatchesEvidence(
    { repo_key: "app", candidate_commit: SHA },
    [{ repo_path: join(tmpdir(), "run-a", "app"), sha: SHA.slice(0, 7) }],
    registry,
    root,
  ), true);
  assert.equal(candidateMatchesEvidence(
    { repo_key: "app", candidate_commit: SHA },
    [{ repo_path: "relative/app", sha: SHA }],
    registry,
    root,
  ), false);
});

test("projectRecovery：OpenSpec 只投影 Candidate/Evidence 身份，不调用强 Gate", t => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "run-b", "spec");
  const change = join(root, "changes", "c-1");
  mkdirSync(change, { recursive: true });
  writeFileSync(join(change, "evidence-1.json"), JSON.stringify({
    change_ref: "c-1",
    task_refs: ["1.1"],
    commits: [{ repo_path: join(dir, "run-a", "app"), sha: SHA.slice(0, 12) }],
  }));
  writeFileSync(join(change, "evidence-broken.json"), "{");

  const out = projectRecovery({
    metadata: {
      pr_prep: JSON.stringify([{ repo_key: "app", candidate_commit: SHA, source_branch: "feat/1" }]),
      current_pr: JSON.stringify([
        { repo_key: "app", pr_id: 7, pr_url: "https://user:secret@example.test/pr/7" },
        { repo_key: "app", pr_id: 8, pr_url: "https://example.test/pr/8?access_token=secret" },
      ]),
      "delivery.tfs_written": "true",
      "tfs.id": "123",
    },
    registry: { app: { repo_path: "app" } },
    rootRepo: root,
    changeDir: change,
    changeRef: "c-1",
  }) as any;
  assert.equal(out.candidates.entries[0].evidence.status, "matched");
  assert.deepEqual(out.candidates.entries[0].evidence.matched_files, ["evidence-1.json"]);
  assert.equal(out.evidence.files[0].contract_files_present, false);
  assert.equal(out.evidence.files[1].status, "invalid");
  assert.equal(out.pull_requests.entries[0].pr_url.includes("secret"), false);
  assert.equal(out.pull_requests.entries[1].pr_url, null);
  assert.equal(out.last_successful_stage.stage, "tfs_writeback_recorded");
  assert.match(out.evidence.note, /不代表/);
});

test("projectRecovery：独立 Bug 消费 bug.delivery，无 OpenSpec 目录也可投影", () => {
  const out = projectRecovery({
    metadata: {
      "tfs.type": "Bug",
      pr_prep: JSON.stringify([{ repo_key: "app", candidate_commit: SHA }]),
      "bug.delivery": JSON.stringify([{
        repo_key: "app", candidate_commit: SHA,
        regression: { result: "PASS" }, local_validation: { result: "PASS" }, code_review: { result: "PASS" },
      }]),
    },
    issueStatus: "done",
    registry: { app: { repo_path: "app" } },
  }) as any;
  assert.equal(out.evidence.mode, "bug.delivery");
  assert.equal(out.evidence.status, "recorded");
  assert.equal(out.candidates.entries[0].evidence.status, "matched");
  assert.equal(out.evidence.bug_entries[0].local_validation_result, "PASS");
  assert.equal(out.last_successful_stage.stage, "issue_done");
  assert.equal(out.last_successful_stage.fact, "issue.status");
});

test("projectRecovery：空 current_pr 数组不算 PR 成功事实", () => {
  const out = projectRecovery({ metadata: { current_pr: "[]" }, registry: {} }) as any;
  assert.equal(out.pull_requests.status, "recorded");
  assert.deepEqual(out.pull_requests.entries, []);
  assert.equal(out.last_successful_stage.status, "not_recorded");
});

test("projectRecovery：事实不存在与损坏分开，缺 Change 上下文不伪造 Evidence 空数组", () => {
  const out = projectRecovery({
    metadata: { pr_prep: "not-json" },
    registry: {},
  }) as any;
  assert.equal(out.candidates.status, "invalid");
  assert.equal(out.pull_requests.status, "not_recorded");
  assert.equal(out.evidence.status, "unavailable");
  assert.equal(out.evidence.files, null);
  assert.equal(out.last_successful_stage.status, "not_recorded");
});

test("projectRecovery DL-01：新提交使旧 Candidate 标历史，旧 Evidence 不改，按仓缩小重验并给恢复命令", (t) => {
  const f = fixtureGit(t);
  const { configPath } = registeredConfig(f.dir);
  const changeDir = join(f.dir, "openspec", "changes", "c-20");
  mkdirSync(changeDir, { recursive: true });
  const oldEvidence = JSON.stringify({
    change_ref: "c-20",
    task_refs: ["1.1"],
    commits: [{ repo_path: f.app, sha: f.oldHead }],
  });
  writeFileSync(join(changeDir, "evidence-old.json"), oldEvidence);
  const descPath = join(changeDir, "pr-description-app.md");
  writeFileSync(descPath, "# demo\n");
  const validation = {
    test: { argv: ["node", "--version"], timeout_ms: 1000, toolchain: [{ name: "node", argv: ["node", "--version"] }] },
  };
  const out = projectRecovery({
    metadata: {
      pr_prep: JSON.stringify([{
        repo_key: "app", candidate_commit: f.oldHead, source_branch: "feat/20",
        title: "fix: demo", description_ref: `file:${join(changeDir, "pr-description-app.md")}`,
      }]),
    },
    registry: { app: { repo_path: "app", validation } },
    rootRepo: join(f.dir, "spec"),
    changeDir,
    changeRef: "c-20",
    issueKey: "MULT-20",
    configPath,
  }) as any;

  assert.equal(out.candidates.entries[0].historical, true);
  assert.equal(out.candidates.entries[0].candidate_consistency.status, "stale");
  assert.equal(out.candidates.entries[0].evidence.status, "matched");
  assert.deepEqual(out.candidates.entries[0].evidence.matched_files, ["evidence-old.json"]);
  assert.equal(readFileSync(join(changeDir, "evidence-old.json"), "utf8"), oldEvidence);

  assert.equal(out.candidate_recovery.status, "required");
  const item = out.candidate_recovery.items[0];
  assert.equal(item.action, "revalidate_and_re_prepare");
  assert.equal(item.observed_head, f.newHead);
  assert.equal(item.new_commits, 1);
  assert.deepEqual(item.changed_files, ["a.txt"]);
  assert.equal(item.old_evidence.status, "historical");
  assert.deepEqual(item.old_evidence.matched_files, ["evidence-old.json"]);
  assert.equal(item.new_head_evidence.status, "not_matched");
  assert.equal(item.validation_required, true);
  assert.equal(item.revalidation.status, "registered");
  assert.deepEqual(item.revalidation.registered_checks, ["test"]);
  assert.equal(item.revalidation.commands.test, "rondo dev validate --issue MULT-20 --repo app --check test");
  assert.match(item.commands.pr_prep, new RegExp(`--candidate-commit ${f.newHead}`));
  assert.match(item.commands.pr_prep, /--repo "app"/);
  assert.match(item.commands.pr_prep, /--description /);
  assert.match(item.commands.completion_gate, /--issue "MULT-20"/);
  assert.match(item.commands.pr_materialize, /rondo pr materialize/);
  assert.match(item.commands.finalize, /--phase all/);
  assert.match(item.note, /禁止|不能|不得/);
});

test("projectRecovery DL-01：已有新 HEAD Evidence 时标 not_matched→matched 并收起 validation_required", (t) => {
  const f = fixtureGit(t);
  const changeDir = join(f.dir, "openspec", "changes", "c-21");
  mkdirSync(changeDir, { recursive: true });
  writeFileSync(join(changeDir, "evidence-old.json"), JSON.stringify({
    change_ref: "c-21", commits: [{ repo_path: f.app, sha: f.oldHead }],
  }));
  writeFileSync(join(changeDir, "evidence-new.json"), JSON.stringify({
    change_ref: "c-21", commits: [{ repo_path: f.app, sha: f.newHead }],
  }));
  const out = projectRecovery({
    metadata: {
      pr_prep: JSON.stringify([{ repo_key: "app", candidate_commit: f.oldHead, source_branch: "feat/20" }]),
    },
    registry: { app: { repo_path: "app" } },
    rootRepo: join(f.dir, "spec"),
    changeDir,
    changeRef: "c-21",
    issueKey: "MULT-21",
    configPath: join(f.dir, "missing-config", "repo-registry.json"),
  }) as any;
  const item = out.candidate_recovery.items[0];
  assert.equal(item.new_head_evidence.status, "matched");
  assert.deepEqual(item.new_head_evidence.matched_files, ["evidence-new.json"]);
  assert.equal(item.validation_required, false);
  assert.equal(item.revalidation.status, "not_registered");
});

test("projectRecovery DL-01：分叉不自动升级，candidate_recovery=blocked 且只给人工核对", (t) => {
  const f = fixtureGit(t);
  const git = (...args: string[]) => execaSync("git", args, {
    cwd: f.app,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).stdout.trim();
  const base = f.oldHead;
  git("reset", "--hard", base);
  writeFileSync(join(f.app, "other.txt"), "other\n");
  git("add", ".");
  git("commit", "-m", "rewrite");
  const out = projectRecovery({
    metadata: {
      pr_prep: JSON.stringify([{ repo_key: "app", candidate_commit: f.newHead, source_branch: "feat/20" }]),
    },
    registry: { app: { repo_path: "app" } },
    rootRepo: join(f.dir, "spec"),
    changeDir: join(f.dir, "openspec", "changes", "c-22"),
    changeRef: "c-22",
    issueKey: "MULT-22",
    configPath: join(f.dir, "missing-config", "repo-registry.json"),
  }) as any;
  assert.equal(out.candidates.entries[0].candidate_consistency.status, "diverged");
  assert.equal(out.candidates.entries[0].historical, false);
  assert.equal(out.candidate_recovery.status, "blocked");
  assert.equal(out.candidate_recovery.items[0].action, "manual_review");
  assert.equal(out.candidate_recovery.items[0].commands, undefined);
});

test("projectRecovery DL-01：候选与 HEAD 一致→current 且 recovery=none", (t) => {
  const f = fixtureGit(t);
  const out = projectRecovery({
    metadata: {
      pr_prep: JSON.stringify([{ repo_key: "app", candidate_commit: f.newHead, source_branch: "feat/20" }]),
    },
    registry: { app: { repo_path: "app" } },
    rootRepo: join(f.dir, "spec"),
    changeDir: join(f.dir, "openspec", "changes", "c-23"),
    changeRef: "c-23",
  }) as any;
  assert.equal(out.candidates.entries[0].candidate_consistency.status, "current");
  assert.equal(out.candidates.entries[0].historical, false);
  assert.equal(out.candidate_recovery.status, "none");
  assert.deepEqual(out.candidate_recovery.items, []);
});
