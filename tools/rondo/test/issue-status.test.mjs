import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const MOCK = fileURLToPath(new URL("./mock-multica.cjs", import.meta.url));

function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "rondo-issue-status-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "spec-root");
  const stateFile = join(dir, "state.json");
  const config = join(dir, "repo-registry.json");
  const candidate = "c".repeat(40);
  writeFileSync(stateFile, JSON.stringify({
    issues: {
      "MULT-20": {
        id: "issue-20", identifier: "MULT-20", project_id: "project1", status: "analysis_review",
        assignee_id: "agent-20", assignee_type: "agent",
        metadata: {
          "analysis.change_ref": "c-20",
          "analysis.human_approval": JSON.stringify({ comment_ref: "comment-20" }),
          pr_prep: JSON.stringify([{ repo_key: "app", candidate_commit: candidate }]),
          current_pr: JSON.stringify([{ repo_key: "app", pr_id: 20, pr_url: "https://user:secret@example.test/pr/20" }]),
        },
        runs: [{
          id: "run-20", issue_id: "issue-20", runtime_id: "runtime-20", status: "running",
          usage: {}, result: { output: "result-output-must-not-leak" },
          error: { message: "raw-error-must-not-leak" }, trigger_summary: "trigger-must-not-leak",
        }],
      },
    },
    runtimes_list: [{ id: "runtime-20", name: "builder", daemon_id: "daemon-20", status: "offline" }],
  }));
  writeFileSync(config, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-20" },
    registry: { app: { repo_path: "app" } },
  }));
  const env = { ...process.env, MOCK_STATE: stateFile, MOCK_ROOT_REPO: root };
  const run = (args, extraEnv = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      cwd: dir, encoding: "utf8", timeout: 20000, env: { ...env, ...extraEnv },
    });
    assert.equal(r.error, undefined, r.error?.message);
    return r;
  };
  return { dir, config, stateFile, candidate, run, args: ["--config", config, "--issue", "MULT-20"] };
}

test("issue status：复用 planner，投影 Owner/Candidate/PR/Run Health，脱敏且零写入", (t) => {
  const f = fixture(t);
  const before = readFileSync(f.stateFile, "utf8");
  const r = f.run(["issue", "status", ...f.args]);
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = JSON.parse(r.stdout);
  const next = f.run(["delivery", "next", ...f.args]);
  assert.equal(next.status, 0, next.stderr);
  const planned = JSON.parse(next.stdout);
  assert.equal(out.result, "PASS");
  assert.equal(out.read_only, true);
  assert.equal(out.owner.assignee_id, "agent-20");
  assert.equal(out.owner.assignee_type, "agent");
  assert.equal(out.action, planned.action);
  assert.equal(out.next_command, planned.next_command);
  assert.deepEqual(out.blocked_by, planned.blocked_by);
  assert.deepEqual(out.state_summary, planned.state_summary);
  assert.equal(out.recovery.candidates.entries[0].candidate_commit, f.candidate);
  assert.equal(out.recovery.pull_requests.entries[0].pr_url, "https://example.test/pr/20");
  assert.equal(out.run_health.active_runs[0].health, "UNKNOWN");
  assert.equal(out.run_health.active_runs[0].health_reason, "heartbeat_unsupported");
  assert.equal(out.run_health.active_runs[0].heartbeat_unavailable, true);
  assert.equal(out.run_health.active_runs[0].usage_reported, true);
  assert.equal(out.run_health.active_runs[0].usage_complete, null);
  assert.equal(out.run_health.active_runs[0].runtime_status, "offline");
  assert.equal(out.run_health.recent_terminal_runs, null);
  assert.equal(out.sources.heartbeat.status, "unsupported");
  assert.equal(out.sources.recent_terminal.status, "unsupported");
  assert.equal(out.sources.messages.status, "unsupported");
  assert.equal(out.last_tool_result.status, "unsupported");
  assert.equal(out.partial, false);
  assert.doesNotMatch(r.stdout, /secret|result-output-must-not-leak|raw-error-must-not-leak|trigger-must-not-leak/);
  assert.equal(readFileSync(f.stateFile, "utf8"), before);
});

test("issue status：active 查询成功才输出空数组；可选来源失败保留主结果", (t) => {
  const f = fixture(t);
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  delete state.issues["MULT-20"].runs;
  writeFileSync(f.stateFile, JSON.stringify(state));
  const empty = JSON.parse(f.run(["issue", "status", ...f.args]).stdout);
  assert.deepEqual(empty.run_health.active_runs, []);
  for (const [env, source] of [
    [{ MOCK_RUNS_READ_FAIL: "1" }, "runs"],
    [{ MOCK_RUNTIMES_READ_FAIL: "1" }, "runtimes"],
  ]) {
    const before = readFileSync(f.stateFile, "utf8");
    const r = f.run(["issue", "status", ...f.args], env);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.result, "PASS");
    assert.equal(out.partial, true);
    assert.equal(out.sources[source].status, "unavailable");
    assert.equal(out.issue_id, "issue-20");
    if (source === "runs") assert.equal(out.run_health.active_runs, null);
    else assert.deepEqual(out.run_health.active_runs, []);
    assert.equal(readFileSync(f.stateFile, "utf8"), before);
  }
});

test("issue status：compact 保留下一动作和 active health，只裁剪恢复展开", (t) => {
  const f = fixture(t);
  const before = readFileSync(f.stateFile, "utf8");
  for (const flag of ["--compact", "--summary"]) {
    const r = f.run(["issue", "status", ...f.args, flag]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.compact, true);
    assert.deepEqual(Object.keys(out.recovery), ["last_successful_stage"]);
    assert.equal(out.action, "merge_approved");
    assert.equal(out.run_health.active_runs[0].health, "UNKNOWN");
    assert.equal(out.sources.messages.status, "unsupported");
  }
  assert.equal(readFileSync(f.stateFile, "utf8"), before);
});

test("issue status：主 Issue 读取失败返回 UNKNOWN/3，不伪装部分健康事实", (t) => {
  const f = fixture(t);
  const before = readFileSync(f.stateFile, "utf8");
  const r = f.run(["issue", "status", ...f.args], { MOCK_ISSUE_READ_FAIL: "1" });
  assert.equal(r.status, 3, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.result, "UNKNOWN");
  assert.equal(out.sources.issue.status, "unavailable");
  assert.equal(out.run_health, undefined);
  assert.equal(readFileSync(f.stateFile, "utf8"), before);
});

test("DL-01 issue status：已检出本地 HEAD 推进时只读投影 stale Candidate 与恢复命令，零写入", (t) => {
  const f = fixture(t);
  const app = join(f.dir, "app");
  mkdirSync(app, { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", args, {
      cwd: app, encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
    });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-b", "feat/20");
  writeFileSync(join(app, "a.txt"), "v1\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const oldCandidate = git("rev-parse", "HEAD");
  writeFileSync(join(app, "a.txt"), "v2\n");
  git("commit", "-am", "c2");
  const newHead = git("rev-parse", "HEAD");
  mkdirSync(join(f.dir, "spec-root", "openspec", "changes", "c-20"), { recursive: true });
  const rootInit = spawnSync("git", ["init", "-b", "master"], { cwd: join(f.dir, "spec-root"), encoding: "utf8" });
  assert.equal(rootInit.status, 0, rootInit.stderr);
  const changeDir = join(f.dir, "spec-root", "openspec", "changes", "c-20");
  const evidencePath = join(changeDir, "evidence-old.json");
  const oldEvidence = JSON.stringify({ change_ref: "c-20", commits: [{ repo_path: app, sha: oldCandidate }] });
  writeFileSync(evidencePath, oldEvidence);

  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  state.issues["MULT-20"].metadata.pr_prep = JSON.stringify([{
    repo_key: "app", candidate_commit: oldCandidate, source_branch: "feat/20", title: "fix: stale",
  }]);
  writeFileSync(f.stateFile, JSON.stringify(state));
  const config = JSON.parse(readFileSync(f.config, "utf8"));
  config.registry.app.validation = {
    test: {
      argv: ["node", "--version"],
      timeout_ms: 1000,
      toolchain: [{ name: "node", argv: ["node", "--version"] }],
    },
  };
  writeFileSync(f.config, JSON.stringify(config));

  const before = readFileSync(f.stateFile, "utf8");
  const r = f.run(["issue", "status", ...f.args], { MULTICA_ROOT_REPO: join(f.dir, "spec-root") });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.result, "PASS");
  assert.equal(out.recovery.candidates.entries[0].candidate_consistency.status, "stale", JSON.stringify(out.recovery.candidates.entries[0]));
  assert.equal(out.recovery.candidates.entries[0].historical, true);
  assert.equal(out.recovery.candidates.entries[0].evidence.status, "matched");
  assert.equal(out.recovery.candidate_recovery.status, "required");
  const item = out.recovery.candidate_recovery.items[0];
  assert.equal(item.action, "revalidate_and_re_prepare");
  assert.equal(item.observed_head, newHead);
  assert.equal(item.old_evidence.status, "historical");
  assert.equal(item.new_head_evidence.status, "not_matched");
  assert.equal(item.revalidation.status, "registered");
  assert.deepEqual(item.revalidation.registered_checks, ["test"]);
  assert.match(item.commands.pr_prep, new RegExp(`--candidate-commit ${newHead}`));
  assert.match(item.commands.pr_prep, /--repo "app"/);
  assert.equal(readFileSync(evidencePath, "utf8"), oldEvidence);
  assert.equal(readFileSync(f.stateFile, "utf8"), before);
});
