/**
 * unpushedCount：首推分支（无 origin/<branch> 跟踪引用）按"全部未推送"处理；
 * 引用存在时 rev-list 精确计数（0 / N）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitOk, unpushedCount, mergeToBranch, resolveRootTargetBranch, DEFAULT_ROOT_TARGET_BRANCH } from "./git.js";

function setup(t: { after: (fn: () => void) => void }): { work: string; bare: string } {
  const dir = mkdtempSync(join(tmpdir(), "rondo-git-unpushed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, "remote.git");
  const work = join(dir, "work");
  assert.equal(git(dir, ["init", "--bare", bare]).status, 0);
  assert.equal(git(dir, ["init", "-b", "agent/x", work]).status, 0);
  gitOk(work, ["config", "user.email", "t@t"], "config");
  gitOk(work, ["config", "user.name", "t"], "config");
  writeFileSync(join(work, "a.txt"), "1");
  gitOk(work, ["add", "-A"], "add");
  gitOk(work, ["commit", "-m", "c1"], "commit");
  gitOk(work, ["remote", "add", "origin", bare], "remote add");
  return { work, bare };
}

test("首推分支：origin/<branch> 不存在 → 返回非 0 哨兵（按全部未推送处理）", (t) => {
  const { work } = setup(t);
  assert.notEqual(unpushedCount(work, "agent/x"), "0");
});

test("push 后计数为 0；新提交后计数为 1", (t) => {
  const { work } = setup(t);
  gitOk(work, ["push", "origin", "agent/x"], "push");
  gitOk(work, ["fetch", "origin"], "fetch");
  assert.equal(unpushedCount(work, "agent/x"), "0");
  writeFileSync(join(work, "b.txt"), "2");
  gitOk(work, ["add", "-A"], "add");
  gitOk(work, ["commit", "-m", "c2"], "commit");
  assert.equal(unpushedCount(work, "agent/x"), "1");
});

// ── mergeToBranch（master-convergence-plan；2026-11-19 参数化：收敛分支可配置，缺省 master）──

/** 带收敛分支的远端 + 本地工作仓：目标分支已有 base 提交并推送。branch 缺省 master。 */
function setupConverge(t: { after: (fn: () => void) => void }, branch = "master"): { work: string } {
  const dir = mkdtempSync(join(tmpdir(), "rondo-git-merge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, "remote.git");
  const work = join(dir, "work");
  assert.equal(git(dir, ["init", "--bare", bare]).status, 0);
  assert.equal(git(dir, ["init", "-b", branch, work]).status, 0);
  gitOk(work, ["config", "user.email", "t@t"], "config");
  gitOk(work, ["config", "user.name", "t"], "config");
  writeFileSync(join(work, "base.txt"), "base");
  gitOk(work, ["add", "-A"], "add");
  gitOk(work, ["commit", "-m", "base"], "commit");
  gitOk(work, ["remote", "add", "origin", bare], "remote add");
  gitOk(work, ["push", "origin", branch], `push ${branch}`);
  return { work };
}

function commitOn(work: string, file: string, content: string, msg: string): string {
  writeFileSync(join(work, file), content);
  gitOk(work, ["add", "-A"], "add");
  gitOk(work, ["commit", "-m", msg], "commit");
  return gitOk(work, ["rev-parse", "HEAD"], "rev-parse");
}

test("mergeToBranch：目标已在收敛分支祖先链 → already（幂等）", (t) => {
  const { work } = setupConverge(t);
  const tip = gitOk(work, ["rev-parse", "master"], "tip");
  const r = mergeToBranch(work, tip, "master", "测试");
  assert.equal(r.strategy, "already");
  assert.equal(r.master_commit, tip);
});

test("mergeToBranch：收敛分支未推进 → ff 直推，目标 commit 原样成为分支顶端", (t) => {
  const { work } = setupConverge(t);
  gitOk(work, ["checkout", "-b", "agent/a"], "branch");
  const target = commitOn(work, "a.txt", "analysis", "analysis commit");
  const r = mergeToBranch(work, target, "master", "测试");
  assert.equal(r.strategy, "ff");
  assert.equal(r.master_commit, target); // 禁 rebase：commit id 不变
  assert.equal(gitOk(work, ["rev-parse", "origin/master"], "回读"), target);
});

test("mergeToBranch：收敛分支已并发推进 → merge commit，两侧历史均可达", (t) => {
  const { work } = setupConverge(t);
  gitOk(work, ["checkout", "-b", "agent/a"], "branch");
  const target = commitOn(work, "a.txt", "analysis", "analysis commit");
  gitOk(work, ["checkout", "master"], "checkout master");
  const masterSide = commitOn(work, "b.txt", "other issue", "other");
  gitOk(work, ["push", "origin", "master"], "push master 推进");
  const r = mergeToBranch(work, target, "master", "测试");
  assert.equal(r.strategy, "merge");
  // merge commit 有两个父；目标 commit 与原 master 均可达
  const parents = gitOk(work, ["rev-list", "--parents", "-n", "1", r.master_commit], "parents").split(/\s+/).slice(1);
  assert.equal(parents.length, 2);
  assert.ok(parents.includes(target), "目标 commit 是合并父之一（pin 保持可达）");
  assert.ok(parents.includes(masterSide), "并发 master 提交是合并父之一");
  assert.equal(git(work, ["merge-base", "--is-ancestor", r.master_commit, "origin/master"]).status, 0);
});

test("mergeToBranch：真冲突 → UNKNOWN 且临时工作树无残留", (t) => {
  const { work } = setupConverge(t);
  gitOk(work, ["checkout", "-b", "agent/a"], "branch");
  const target = commitOn(work, "base.txt", "branch side", "branch edit");
  gitOk(work, ["checkout", "master"], "checkout master");
  commitOn(work, "base.txt", "master side", "master edit");
  gitOk(work, ["push", "origin", "master"], "push master 推进");
  assert.throws(() => mergeToBranch(work, target, "master", "测试"), /合并冲突/);
  const wts = gitOk(work, ["worktree", "list", "--porcelain"], "worktree list");
  assert.equal(wts.split(/\r?\n/).filter((l) => l.startsWith("worktree ")).length, 1, "临时工作树已清理");
  assert.equal(git(work, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).status !== 0, true, "主仓无残留合并态");
});

// ── 非 master 收敛分支（root_target_branch 配置路径）──

test("mergeToBranch：非 master 目标分支（main）ff 直推，不触碰其他分支", (t) => {
  const { work } = setupConverge(t, "main");
  gitOk(work, ["checkout", "-b", "agent/a"], "branch");
  const target = commitOn(work, "a.txt", "analysis", "analysis commit");
  const r = mergeToBranch(work, target, "main", "测试");
  assert.equal(r.strategy, "ff");
  assert.equal(r.master_commit, target);
  assert.equal(gitOk(work, ["rev-parse", "origin/main"], "回读"), target);
});

test("mergeToBranch：非 master 目标分支（main）并发推进 → merge commit", (t) => {
  const { work } = setupConverge(t, "main");
  gitOk(work, ["checkout", "-b", "agent/a"], "branch");
  const target = commitOn(work, "a.txt", "analysis", "analysis commit");
  gitOk(work, ["checkout", "main"], "checkout main");
  const mainSide = commitOn(work, "b.txt", "other issue", "other");
  gitOk(work, ["push", "origin", "main"], "push main 推进");
  const r = mergeToBranch(work, target, "main", "测试");
  assert.equal(r.strategy, "merge");
  const parents = gitOk(work, ["rev-list", "--parents", "-n", "1", r.master_commit], "parents").split(/\s+/).slice(1);
  assert.ok(parents.includes(target) && parents.includes(mainSide), "双侧历史均可达");
  assert.equal(git(work, ["merge-base", "--is-ancestor", r.master_commit, "origin/main"]).status, 0);
});

test("mergeToBranch：非 master 目标分支（main）already 幂等", (t) => {
  const { work } = setupConverge(t, "main");
  const tip = gitOk(work, ["rev-parse", "main"], "tip");
  const r = mergeToBranch(work, tip, "main", "测试");
  assert.equal(r.strategy, "already");
  assert.equal(r.master_commit, tip);
});

// ── resolveRootTargetBranch（方案 D2：缺省回落 master，行为零变化）──

test("resolveRootTargetBranch：缺省/空白 → master；显式值 trim 后生效", () => {
  assert.equal(DEFAULT_ROOT_TARGET_BRANCH, "master");
  assert.equal(resolveRootTargetBranch(undefined), "master");
  assert.equal(resolveRootTargetBranch(""), "master");
  assert.equal(resolveRootTargetBranch("   "), "master");
  assert.equal(resolveRootTargetBranch(" main "), "main");
  assert.equal(resolveRootTargetBranch("release/2026"), "release/2026");
});

test("resolveRootTargetBranch：非法分支名拒绝（进入 refspec，防注入）", () => {
  assert.throws(() => resolveRootTargetBranch("-x"), /非法分支名/);
  assert.throws(() => resolveRootTargetBranch("a..b"), /非法分支名/);
  assert.throws(() => resolveRootTargetBranch("a b"), /非法分支名/);
  assert.throws(() => resolveRootTargetBranch("a.lock"), /非法分支名/);
  assert.throws(() => resolveRootTargetBranch("a;rm -rf /"), /非法分支名/);
});
