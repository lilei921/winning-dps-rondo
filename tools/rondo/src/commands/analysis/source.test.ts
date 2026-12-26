import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAnalysisSource, readAnalysisArtifact, repositoryUrl, sameAnalysisSource, analysisArtifactPath, locateTaskRefs } from "./source.js";

const source = { repo_url: "https://tfs.example/tfs/C/P/_git/R", branch: "feature/a", commit: "a".repeat(40), change_ref: "fix-101" };

test("来源必须完整且与 Issue Change 一致，禁止凭据和非 TFS 地址", () => {
  assert.deepEqual(parseAnalysisSource(JSON.stringify(source), "fix-101"), source);
  for (const value of [undefined, {}, { ...source, commit: "main" }, { ...source, branch: "" },
    { ...source, repo_url: "https://user:secret@tfs.example/tfs/C/P/_git/R" },
    { ...source, repo_url: "https://tfs.example/other" }]) {
    assert.throws(() => parseAnalysisSource(value, "fix-101"));
  }
  assert.throws(() => parseAnalysisSource(source, "other"));
});

test("分支仅作追溯，来源身份由仓库、commit 和 Change 决定", () => {
  assert.equal(sameAnalysisSource(source, { ...source, branch: "new-name" }), true);
  for (const field of ["repo_url", "commit", "change_ref"] as const) {
    assert.equal(sameAnalysisSource(source, { ...source, [field]: "different" }), false);
  }
});

test("读取路径仅限当前 Change，阻止穿越及编码路径", () => {
  assert.equal(analysisArtifactPath(source, "specs/a/spec.md"), "/openspec/changes/fix-101/specs/a/spec.md");
  for (const path of ["../tasks.md", "/tasks.md", "a\\tasks.md", "%2e%2e/tasks.md", "a//b", "a/./b", "tasks.md?x=1"]) {
    assert.throws(() => analysisArtifactPath(source, path));
  }
});

test("任务编号精确匹配，重复编号不得派发", () => {
  assert.deepEqual(locateTaskRefs("- [ ] 1.1 中文任务\n  验收说明\n- [x] 1.10 已完成\n", ["1.1"]), []);
  assert.deepEqual(locateTaskRefs("- [ ] 1.10 任务\n", ["1.1"]), ["1.1"]);
  assert.throws(() => locateTaskRefs("- [ ] 1.1 A\n- [x] 1.1 B\n", ["1.1"]), /重复/);
});

test("保持既有可读任务编号兼容，不强制纯数字格式", () => {
  assert.deepEqual(locateTaskRefs("- [ ] T1 任务\n- [x] FIX-2. 修复\n", ["T1", "FIX-2"]), []);
  assert.throws(() => locateTaskRefs("- [ ] T1 A\n- [x] T1 B\n", ["T1"]), /重复/);
});

test("非 TFS SSH 来源（gitee scp 形/ssh://）可通过校验并原样保留", () => {
  const scp = "git@gitee.com:sugar_7678/multica_pro.git";
  const viaSsh = "ssh://git@gitee.com/sugar_7678/multica_pro.git";
  assert.equal(repositoryUrl(scp), scp);
  assert.equal(repositoryUrl(viaSsh), viaSsh);
  assert.deepEqual(
    parseAnalysisSource(JSON.stringify({ ...source, repo_url: scp }), "fix-101"),
    { ...source, repo_url: scp },
  );
  // TFS HTTP(S) 归一化不变；凭据、非 _git 形 HTTP(S)、残缺 SSH 仍拒绝。
  assert.equal(repositoryUrl("https://tfs.example/tfs/C/P/_git/R/"), "https://tfs.example/tfs/C/P/_git/R");
  for (const bad of [
    "https://user:secret@tfs.example/tfs/C/P/_git/R",
    "https://gitee.com/sugar_7678/multica_pro.git",
    "git@gitee.com:sugar_7678/multica_pro",
    "git@gitee.com:/sugar_7678/multica_pro.git",
    "git@host:a//b.git",
    "ssh://git:pass@gitee.com/sugar_7678/multica_pro.git",
    "ssh://git@gitee.com/sugar_7678/multica_pro.git?x=1",
    "git@gitee.com:sugar_7678/multica_pro.git#frag",
  ]) {
    assert.throws(() => repositoryUrl(bad), /repo_url/, bad);
  }
});

test("非 TFS 来源经根仓 git 对象库读固定 commit 的工件", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-analysis-git-artifact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-b", "master"]);
  mkdirSync(join(dir, "openspec/changes/fix-101"), { recursive: true });
  writeFileSync(join(dir, "openspec/changes/fix-101/tasks.md"), "# Tasks\n- [ ] 1.1 任务\n");
  writeFileSync(join(dir, "README.md"), "其他文件\n");
  git(["add", "."]);
  git(["-c", "user.email=t@example", "-c", "user.name=t", "commit", "-m", "init"]);
  const commit = git(["rev-parse", "HEAD"]);
  const scp = "git@gitee.com:sugar_7678/multica_pro.git";

  const artifact = await readAnalysisArtifact(
    { repo_url: scp, branch: "master", commit, change_ref: "fix-101" }, "tasks.md", dir);
  assert.equal(artifact.content, "# Tasks\n- [ ] 1.1 任务\n");
  assert.equal(artifact.object_id, git(["rev-parse", `${commit}:openspec/changes/fix-101/tasks.md`]));
  assert.equal(artifact.sha256.length, 64);
  assert.equal(artifact.path, "/openspec/changes/fix-101/tasks.md");

  // 固定 commit 下不存在的文件 → FAIL；缺根仓检出路径 → 明确 UNKNOWN。
  await assert.rejects(
    readAnalysisArtifact({ repo_url: scp, branch: "master", commit, change_ref: "fix-101" }, "nope.md", dir));
  await assert.rejects(
    readAnalysisArtifact({ repo_url: scp, branch: "master", commit, change_ref: "fix-101" }, "tasks.md"),
    /根仓检出路径/);
  // 不读取当前工作树：工作树改动不影响固定 commit 内容。
  writeFileSync(join(dir, "openspec/changes/fix-101/tasks.md"), "被弄脏的工作树\n");
  const fixed = await readAnalysisArtifact(
    { repo_url: scp, branch: "master", commit, change_ref: "fix-101" }, "tasks.md", dir);
  assert.equal(fixed.content, "# Tasks\n- [ ] 1.1 任务\n");
  assert.equal(readFileSync(join(dir, "openspec/changes/fix-101/tasks.md"), "utf8"), "被弄脏的工作树\n");
});
