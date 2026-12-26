/**
 * dev brief CLI 级测试（MULT-9 P1-2）：
 * next_commands.dev_finish 使用文件安全形态（单业务仓 --repos-from-evidence / 多仓 --repos-file），
 * 不内联长 JSON；templates 提供 repos_file_path 与 repos_manifest；只读零写入。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const MOCK = fileURLToPath(new URL("./mock-multica.cjs", import.meta.url));

function git(cwd, ...args) {
  const r = spawnSync("git", args, {
    cwd, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} 失败: ${r.stderr}`);
  return r.stdout.trim();
}

function setupRepo(path, branch, file, message) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-b", branch);
  writeFileSync(join(path, file), `# ${file}\n`, "utf8");
  git(path, "add", ".");
  git(path, "commit", "-m", message);
  return git(path, "rev-parse", "HEAD");
}

function fixture(t, { multi = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rondo-dev-brief-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "spec-root");
  setupRepo(root, "master", "README.md", "chore: root init");
  mkdirSync(join(root, "openspec", "changes", "c-9"), { recursive: true });
  writeFileSync(join(root, "openspec", "changes", "c-9", "tasks.md"), "# Tasks\n\n- [ ] 1.1 完成\n", "utf8");

  setupRepo(join(dir, "app"), "feat/9", "app.txt", "feat: app 变更");
  const registry = { app: { repo_path: "app", default_target_branch: "dev" } };
  if (multi) {
    setupRepo(join(dir, "web"), "feat/9", "web.txt", "feat: web 变更");
    registry.web = { repo_path: "web", default_target_branch: "dev" };
  }

  const stateFile = join(dir, "state.json");
  writeFileSync(stateFile, JSON.stringify({
    issues: {
      "MULT-9": {
        id: "issue-9", identifier: "MULT-9", project_id: "project1", status: "in_progress",
        metadata: {
          "tfs.id": "275526",
          "tfs.type": "需求",
          "dev.dispatch": JSON.stringify([
            { dispatch_key: "d1", engineer_id: "eng-1", change_ref: "c-9", task_refs: ["1.1"], active: true },
          ]),
        },
      },
    },
  }));
  const config = join(dir, "repo-registry.json");
  writeFileSync(config, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-9" },
    registry,
  }));

  const env = { ...process.env, MOCK_STATE: stateFile, MULTICA_ROOT_REPO: root };
  const run = (args, extraEnv = {}) => {
    const r = spawnSync(process.execPath, [CLI, "dev", "brief", ...args], {
      encoding: "utf8", cwd: dir, timeout: 20000, env: { ...env, ...extraEnv },
    });
    assert.equal(r.error, undefined, r.error?.message);
    return r;
  };
  const baseArgs = ["--config", config, "--issue", "MULT-9", "--task-refs", "1.1", "--change-ref", "c-9", "--engineer-id", "eng-1"];
  return { dir, root, config, stateFile, run, baseArgs };
}

test("dev brief：单业务仓 next_commands.dev_finish 用 --repos-from-evidence（不内联 JSON），templates 给文件模式信息；零写入", (t) => {
  const f = fixture(t);
  const before = JSON.stringify(JSON.parse(readFileSync(f.stateFile, "utf8")));
  const r = f.run(f.baseArgs);
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  assert.equal(JSON.stringify(JSON.parse(readFileSync(f.stateFile, "utf8"))), before, "brief 必须只读");
  const out = JSON.parse(r.stdout);
  assert.equal(out.result, "PASS");
  assert.equal(out.config_source, "arg");
  const cmd = out.next_commands.dev_finish;
  assert.match(cmd, /--repos-from-evidence/);
  assert.doesNotMatch(cmd, /--repos\s+\[\{/, "next_command 不得内联 JSON 数组");
  assert.match(cmd, /--evidence /);
  assert.match(out.templates.repos_file_path, /repos\.json$/);
  assert.match(out.templates.repos_manifest.description, /--repos-file/);
  assert.match(out.templates.repos_manifest.file_mode_hint, /--repos-from-evidence/);
  assert.match(out.templates.repos_manifest.file_mode_hint, /--repos-file/);
  assert.equal(out.templates.repos_manifest.entries_from_pr_prep_drafts, 1);
});

test("dev brief：多业务仓 next_commands.dev_finish 改用 --repos-file <workdir>/repos.json", (t) => {
  const f = fixture(t, { multi: true });
  const r = f.run(f.baseArgs);
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.result, "PASS");
  const cmd = out.next_commands.dev_finish;
  assert.match(cmd, /--repos-file .*repos\.json/);
  assert.doesNotMatch(cmd, /--repos-from-evidence/);
  assert.doesNotMatch(cmd, /--repos\s+\[\{/);
  assert.equal(out.templates.repos_manifest.entries_from_pr_prep_drafts, 2);
});

test("dev brief --help 说明 --repos-from-evidence/--repos-file 与不内联长 JSON", (t) => {
  const f = fixture(t);
  const r = f.run(["--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--repos-from-evidence/);
  assert.match(r.stdout, /--repos-file/);
});

test("dev brief --compact/--summary：去掉 templates/references 但保留 next_commands，只读", (t) => {
  const f = fixture(t);
  const before = readFileSync(f.stateFile, "utf8");
  for (const flag of ["--compact", "--summary"]) {
    const r = f.run([...f.baseArgs, flag]);
    assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.result, "PASS");
    assert.equal(out.compact, true);
    assert.deepEqual(out.omitted_fields, ["templates", "references"]);
    assert.equal("templates" in out, false);
    assert.equal("references" in out, false);
    assert.match(out.next_commands.dev_finish, /--repos-from-evidence/);
  }
  assert.equal(readFileSync(f.stateFile, "utf8"), before);
});

test("dev brief：repo_type/preflight、权威 Candidate/Evidence 与 Run Health 一次投影且零写入", (t) => {
  const f = fixture(t);
  const candidate = "b".repeat(40);
  const config = JSON.parse(readFileSync(f.config, "utf8"));
  config.registry.app.repo_type = "frontend";
  writeFileSync(f.config, JSON.stringify(config));
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  const issue = state.issues["MULT-9"];
  issue.metadata.pr_prep = JSON.stringify([{ repo_key: "app", candidate_commit: candidate, source_branch: "feat/9" }]);
  issue.metadata.current_pr = JSON.stringify([{ repo_key: "app", pr_id: 9, pr_url: "https://example.test/pr/9" }]);
  issue.runs = [{
    id: "run-9", issue_id: issue.id, runtime_id: "runtime-9", status: "running",
    usage: [{ input: 1 }], result: { output: "must-not-leak" }, trigger_summary: "must-not-leak",
  }];
  state.runtimes_list = [{ id: "runtime-9", name: "builder", daemon_id: "daemon-9", status: "offline" }];
  writeFileSync(f.stateFile, JSON.stringify(state));
  const evidencePath = join(f.root, "openspec", "changes", "c-9", "evidence-275526-app.json");
  writeFileSync(evidencePath, JSON.stringify({
    change_ref: "c-9", task_refs: ["1.1"],
    commits: [{ repo_path: join(f.dir, "app"), sha: candidate.slice(0, 12) }],
  }));
  const before = readFileSync(f.stateFile, "utf8");
  const r = f.run(f.baseArgs);
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = JSON.parse(r.stdout);
  const app = out.repos.find(repo => repo.repo_key === "app");
  assert.equal(app.repo_type, "frontend");
  assert.equal(app.repo_path, "app");
  assert.equal(realpathSync.native(app.workdir), realpathSync.native(f.dir));
  assert.match(app.preflight.command, /--kind frontend/);
  assert.equal(app.preflight.last_result.status, "not_recorded");
  assert.equal(app.validation.status, "not_registered");
  assert.equal(out.recovery.candidates.entries[0].candidate_commit, candidate);
  assert.equal(out.recovery.candidates.entries[0].evidence.status, "matched");
  assert.notEqual(out.pr_prep_drafts[0].candidate_commit, candidate);
  assert.equal(out.pr_prep_drafts[0].authoritative, false);
  assert.equal(out.run_health.active_runs[0].health, "UNKNOWN");
  assert.equal(out.run_health.active_runs[0].health_reason, "heartbeat_unsupported");
  assert.equal(out.run_health.active_runs[0].runtime_status, "offline");
  assert.equal(out.run_health.active_runs[0].usage_complete, null);
  assert.equal(out.run_health.recent_terminal_runs, null);
  assert.equal(out.run_health.sources.heartbeat.status, "unsupported");
  assert.equal(out.run_health.sources.recent_terminal.status, "unsupported");
  assert.equal(out.run_health.sources.messages.status, "unsupported");
  assert.doesNotMatch(r.stdout, /must-not-leak/);
  assert.match(out.next_commands.issue_status, /rondo issue status/);
  assert.equal(readFileSync(f.stateFile, "utf8"), before);
});

test("dev brief：已登记 validation 静态投影检查与命令，零执行零输出；非法配置不给命令", (t) => {
  const f = fixture(t);
  const script = join(f.dir, "validate-script.mjs");
  const counter = join(f.dir, "validate-counter.txt");
  writeFileSync(script, `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "x");
process.stdout.write("should-not-run\\n");
`, "utf8");
  const config = JSON.parse(readFileSync(f.config, "utf8"));
  config.registry.app.validation = {
    build: {
      argv: [process.execPath, script, counter],
      timeout_ms: 30_000,
      env: {},
      toolchain: [{ name: "node", argv: [process.execPath, "--version"] }],
      fingerprint_env: [],
    },
  };
  writeFileSync(f.config, JSON.stringify(config));
  const before = readFileSync(f.stateFile, "utf8");
  const beforeFiles = new Set(readdirSync(f.dir));
  const r = f.run(f.baseArgs);
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = JSON.parse(r.stdout);
  const app = out.repos.find(repo => repo.repo_key === "app");
  assert.equal(app.validation.status, "registered");
  assert.deepEqual(app.validation.registered_checks, ["build"]);
  assert.equal(
    app.validation.commands.build,
    "rondo dev validate --issue MULT-9 --repo app --check build",
  );
  assert.equal(existsSync(counter), false, "brief 不得执行登记的验证命令");
  assert.equal(existsSync(join(f.dir, "output")), false, "brief 不得写验证输出目录");
  assert.deepEqual([...readdirSync(f.dir)].sort(), [...beforeFiles].sort(), "brief 只读零写入");
  assert.equal(readFileSync(f.stateFile, "utf8"), before);

  config.registry.app.validation = {
    build: {
      argv: ["bash", "-c", "echo wrapped"],
      timeout_ms: 30_000,
      env: {},
      toolchain: [{ name: "node", argv: [process.execPath, "--version"] }],
      fingerprint_env: [],
    },
  };
  writeFileSync(f.config, JSON.stringify(config));
  const invalid = f.run(f.baseArgs);
  assert.equal(invalid.status, 0, `stderr=${invalid.stderr}\nstdout=${invalid.stdout}`);
  const invalidOut = JSON.parse(invalid.stdout);
  const invalidApp = invalidOut.repos.find(repo => repo.repo_key === "app");
  assert.equal(invalidApp.validation.status, "invalid");
  assert.deepEqual(invalidApp.validation.commands, {});
  assert.match(invalidApp.validation.reason, /shell|argv/i);
  assert.equal(existsSync(counter), false);
});

test("dev brief：可选 Run 查询失败保留主事实并标 partial，不伪装无 active Run", (t) => {
  const f = fixture(t);
  const before = readFileSync(f.stateFile, "utf8");
  const r = f.run(f.baseArgs, { MOCK_RUNS_READ_FAIL: "1" });
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.result, "PASS");
  assert.equal(out.run_health.partial, true);
  assert.equal(out.run_health.sources.runs.status, "unavailable");
  assert.equal(out.run_health.active_runs, null);
  assert.equal(out.issue_facts.identifier, "MULT-9");
  assert.equal(readFileSync(f.stateFile, "utf8"), before);
});

test("DL-01 dev brief：更早发现 stale Candidate，零写入零执行并给按仓恢复顺序命令", (t) => {
  const f = fixture(t);
  const app = join(f.dir, "app");
  const oldCandidate = git(app, "rev-parse", "HEAD");
  writeFileSync(join(app, "app.txt"), "new change\n", "utf8");
  git(app, "commit", "-am", "feat: app 追加提交");
  const newHead = git(app, "rev-parse", "HEAD");

  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  const metadata = state.issues["MULT-9"].metadata;
  metadata.pr_prep = JSON.stringify([{
    repo_key: "app", candidate_commit: oldCandidate, source_branch: "feat/9",
    target_branch: "dev", title: "feat: app",
  }]);
  writeFileSync(f.stateFile, JSON.stringify(state));
  const changeDir = join(f.root, "openspec", "changes", "c-9");
  const evidencePath = join(changeDir, "evidence-275526-app.json");
  const oldEvidence = JSON.stringify({
    change_ref: "c-9", task_refs: ["1.1"],
    commits: [{ repo_path: app, sha: oldCandidate }],
  });
  writeFileSync(evidencePath, oldEvidence);

  const script = join(f.dir, "validation-marker.mjs");
  const marker = join(f.dir, "validation-ran.txt");
  writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2], "ran");\n`);
  const config = JSON.parse(readFileSync(f.config, "utf8"));
  config.registry.app.validation = {
    test: {
      argv: [process.execPath, script, marker],
      timeout_ms: 1000,
      toolchain: [{ name: "node", argv: [process.execPath, "--version"] }],
    },
  };
  writeFileSync(f.config, JSON.stringify(config));

  const before = readFileSync(f.stateFile, "utf8");
  const beforeEvidence = readFileSync(evidencePath, "utf8");
  const r = f.run(f.baseArgs);
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = JSON.parse(r.stdout);
  const entry = out.recovery.candidates.entries[0];
  assert.equal(entry.candidate_consistency.status, "stale");
  assert.equal(entry.historical, true);
  assert.equal(entry.evidence.status, "matched");
  assert.deepEqual(entry.evidence.matched_files, ["evidence-275526-app.json"]);

  assert.equal(out.recovery.candidate_recovery.status, "required");
  const item = out.recovery.candidate_recovery.items[0];
  assert.equal(item.action, "revalidate_and_re_prepare");
  assert.equal(item.repo_key, "app");
  assert.equal(item.observed_head, newHead);
  assert.deepEqual(item.changed_files, ["app.txt"]);
  assert.equal(item.old_evidence.status, "historical");
  assert.equal(item.new_head_evidence.status, "not_matched");
  assert.equal(item.revalidation.status, "registered");
  assert.deepEqual(item.revalidation.registered_checks, ["test"]);
  assert.equal(item.revalidation.commands.test, "rondo dev validate --issue MULT-9 --repo app --check test");
  assert.match(item.commands.pr_prep, new RegExp(`--candidate-commit ${newHead}`));
  assert.match(item.commands.pr_prep, /--repo "app"/);
  assert.match(item.commands.completion_gate, /--change-ref "c-9"/);
  assert.match(item.commands.finalize, /--phase all/);

  assert.equal(readFileSync(f.stateFile, "utf8"), before, "brief 必须零写入");
  assert.equal(readFileSync(evidencePath, "utf8"), oldEvidence, "旧 Evidence 必须原样保留");
  assert.equal(existsSync(marker), false, "brief 只投影恢复命令，不得执行验证");
});
