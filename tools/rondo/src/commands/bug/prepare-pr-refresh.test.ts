import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../index.js", import.meta.url));
const MOCK = fileURLToPath(new URL("../../../test/mock-multica.cjs", import.meta.url));

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8", env: { ...process.env, ...env },
  });
  let body: any;
  try { body = JSON.parse(result.stdout); }
  catch { assert.fail(`CLI did not produce JSON: ${result.stdout}\n${result.stderr}`); }
  return { exit: result.status, body, stderr: result.stderr };
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function evidence(sha: string) {
  return {
    issue: "MUL-123", tfs_id: 276083, repo_key: "repo1", candidate_commit: sha,
    expected_behavior: "正常返回", actual_behavior: "续期失败", fix_summary: "修正续期分支",
    root_cause: { confidence: "confirmed", summary: "分支条件错误", evidence_refs: ["test:renew"] },
    regression: { result: "PASS", summary: "回归通过", evidence_refs: ["ci:regression"] },
    local_validation: { result: "PASS", summary: "本地验证通过", evidence_refs: ["ci:local"] },
    code_review: { result: "PASS", summary: "Review 通过", evidence_refs: ["review:1"], findings: [] },
    blockers: [],
  };
}

function fixture(t: test.TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "rondo-bug-refresh-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, "remote.git");
  mkdirSync(remote);
  git(remote, "init", "--bare");
  const rootRepo = join(dir, "root");
  mkdirSync(rootRepo);
  git(rootRepo, "init");
  git(rootRepo, "config", "core.autocrlf", "false");
  git(rootRepo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "root");

  const hub = join(dir, "hub-clone");
  mkdirSync(hub);
  git(hub, "init");
  git(hub, "config", "core.autocrlf", "false");
  git(hub, "remote", "add", "origin", remote);
  writeFileSync(join(hub, "a.txt"), "v1\n");
  git(hub, "add", "a.txt");
  git(hub, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "old");
  const oldSha = git(hub, "rev-parse", "HEAD");
  git(hub, "branch", "-M", "main");
  git(hub, "checkout", "-b", "feat/276083");
  writeFileSync(join(hub, "a.txt"), "v2\n");
  git(hub, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-am", "fix: renew\n\nRefs: #276083");
  const head = git(hub, "rev-parse", "HEAD");
  git(hub, "push", "origin", "feat/276083");

  const delivery = {
    repo_key: "repo1", source_branch: "feat/276083", target_branch: "dev",
    candidate_commit: oldSha, tfs_id: 276083,
  };
  const prep = {
    repo_key: "repo1", source_branch: "feat/276083", target_branch: "dev",
    candidate_commit: oldSha, title: "old title",
  };
  const currentPr = [{
    repo_key: "repo1", pr_id: 4670, pr_url: "https://tfs.example/pr/4670",
    source_branch: "feat/276083", target_branch: "dev",
  }];
  const statePath = join(dir, "state.json");
  writeFileSync(statePath, JSON.stringify({
    issues: {
      "issue-1": {
        id: "issue-1", identifier: "MUL-123", project_id: "p1",
        status: "in_progress", assignee_id: "bug-uuid",
        metadata: {
          "tfs.type": "Bug", "tfs.id": "276083",
          "analysis.change_kind": "corrective",
          "bug.required_repos": JSON.stringify(["repo1"]),
          "bug.delivery": JSON.stringify([delivery]),
          pr_prep: JSON.stringify([prep]),
          current_pr: JSON.stringify(currentPr),
        },
      },
    },
    agents_list: [{ id: "bug-uuid", name: "Bug Fix Agent" }],
  }), "utf8");
  const config = join(dir, "repo-registry.json");
  writeFileSync(config, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-test" },
    spec_root_repo: "root",
    registry: { repo1: { repo_path: "hub-clone", default_target_branch: "dev" } },
  }), "utf8");
  const evidencePath = join(dir, "evidence.json");
  writeFileSync(evidencePath, JSON.stringify(evidence(head)), "utf8");
  chmodSync(MOCK, 0o755);
  const env = { MOCK_STATE: statePath };
  const runPrepare = (extra: string[] = []) => runCli([
    "bug", "prepare-pr", "--config", config, "--issue", "issue-1", "--repo", "repo1",
    "--candidate-commit", head, "--evidence", evidencePath, "--title", "fix: renew",
    "--root-repo", rootRepo, ...extra,
  ], env);
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  return { dir, config, evidencePath, head, oldSha, currentPr, state, runPrepare, env };
}

test("bug prepare-pr refuses overwrite without --refresh-existing-pr", (t) => {
  const f = fixture(t);
  const before = JSON.stringify(f.state().issues["issue-1"].metadata);
  const r = f.runPrepare();
  assert.equal(r.exit, 2, r.stderr);
  assert.match(r.body.reason, /已有当前 PR，禁止追加或覆盖仓库准备/);
  assert.equal(JSON.stringify(f.state().issues["issue-1"].metadata), before);
});

test("bug prepare-pr refreshes same active PR candidate while preserving current_pr identity", (t) => {
  const f = fixture(t);
  const r = f.runPrepare(["--refresh-existing-pr"]);
  assert.equal(r.exit, 0, `${r.stderr}${JSON.stringify(r.body)}`);
  assert.equal(r.body.result, "PASS");
  assert.equal(r.body.candidate_commit, f.head);
  assert.equal(r.body.ready_for_pr, true);
  const md = f.state().issues["issue-1"].metadata;
  const delivery = JSON.parse(md["bug.delivery"]);
  const prep = JSON.parse(md.pr_prep);
  assert.equal(delivery[0].candidate_commit, f.head);
  assert.equal(prep[0].candidate_commit, f.head);
  assert.equal(prep[0].title, "fix: renew");
  assert.deepEqual(JSON.parse(md.current_pr), f.currentPr);
});

test("bug prepare-pr refresh rejects source/target branch identity changes", (t) => {
  const f = fixture(t);
  const before = JSON.stringify(f.state().issues["issue-1"].metadata);
  const r = f.runPrepare(["--refresh-existing-pr", "--target-branch", "main"]);
  assert.equal(r.exit, 2, r.stderr);
  assert.match(r.body.reason, /同仓同源分支同目标分支/);
  assert.equal(JSON.stringify(f.state().issues["issue-1"].metadata), before);
});

test("bug deliver with --repos refreshes an existing PR preparation instead of skipping it", (t) => {
  const f = fixture(t);
  // 兄弟 sync-config 让 materialize 通过配置预检；业务仓故意缺 tfs_repo/tfs_project，验证刷新后的物化确实进入下一阶段。
  writeFileSync(join(f.dir, "sync-config.json"), "{}", "utf8");
  const r = runCli([
    "bug", "deliver", "--config", f.config, "--issue", "issue-1", "--evidence", f.evidencePath,
    "--repos", JSON.stringify([{ repo: "repo1", candidate_commit: f.head, title: "fix: renew" }]),
    "--root-repo", join(f.dir, "root"),
  ], f.env);
  assert.equal(r.exit, 2, `${r.stderr}${JSON.stringify(r.body)}`);
  assert.equal(r.body.steps["prepare:repo1"].status, "PASS");
  assert.equal(r.body.steps.materialize.status, "FAIL");
  assert.equal(r.body.steps.materialize.data.failures[0].reason, "missing_tfs_config");
  const md = f.state().issues["issue-1"].metadata;
  assert.equal(JSON.parse(md["bug.delivery"])[0].candidate_commit, f.head);
  assert.equal(JSON.parse(md.pr_prep)[0].candidate_commit, f.head);
});
