/**
 * 收敛分支前置回归（2026-12-04，MULT-29/30 实证）。
 *
 * 背景：routeArchive 按「当前检出分支」fetch/push，PR 路由的 prepare/complete 却只在
 * noPrRoute 下调用 ensureOnConvergenceBranch。Run worktree 停在 agent/* 且收敛分支被
 * 同机其他 Run 的 worktree 占用时，归档必 UNKNOWN；MULT-29 靠手工 detach 对端 worktree，
 * MULT-30 靠整仓 clone（10 分钟超时）绕行。本文件钉死：
 *   1) 收敛分支被其他 worktree 占用时仍可切换并快进（--ignore-other-worktrees）；
 *   2) 真分叉仍 fail-closed，不改写历史。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitOk } from "../../clients/git.js";
import { ensureOnConvergenceBranch } from "./finalize.js";

function configure(work: string): void {
  gitOk(work, ["config", "user.email", "t@t"], "config email");
  gitOk(work, ["config", "user.name", "t"], "config name");
}

function commitOn(work: string, file: string, content: string, msg: string): string {
  writeFileSync(join(work, file), content);
  gitOk(work, ["add", "-A"], "add");
  gitOk(work, ["commit", "-m", msg], "commit");
  return gitOk(work, ["rev-parse", "HEAD"], "rev-parse");
}

/**
 * root：Run 内典型检出（agent/x），main 由 peer worktree 占用（模拟 MULT-29 遗留的
 * finalize/工程 worktree）；other：独立的远端推送方（模拟其他 Run 推进 origin/main）。
 */
function setup(t: { after: (fn: () => void) => void }): { root: string; peer: string; other: string } {
  const dir = mkdtempSync(join(tmpdir(), "rondo-finalize-convergence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, "remote.git");
  const root = join(dir, "root");
  const peer = join(dir, "peer");
  const other = join(dir, "other");
  assert.equal(git(dir, ["init", "--bare", "-b", "main", bare]).status, 0, "init bare");
  assert.equal(git(dir, ["init", "-b", "main", root]).status, 0, "init root");
  configure(root);
  writeFileSync(join(root, "base.txt"), "base");
  gitOk(root, ["add", "-A"], "add");
  gitOk(root, ["commit", "-m", "base"], "commit");
  gitOk(root, ["remote", "add", "origin", bare], "remote add");
  gitOk(root, ["push", "origin", "main"], "push main");
  gitOk(root, ["checkout", "-b", "agent/x"], "checkout agent/x");
  gitOk(root, ["worktree", "add", peer, "main"], "worktree add peer main");
  gitOk(dir, ["clone", bare, other], "clone other");
  configure(other);
  return { root, peer, other };
}

test("MULT-30 回归：收敛分支被其他 worktree 占用 + 远端已推进 → 仍切换并快进到 origin tip", (t) => {
  const { root, other } = setup(t);
  const tip = commitOn(other, "advance.txt", "a", "advance");
  gitOk(other, ["push", "origin", "main"], "push advance");

  // 普通 git switch 此处会报 "'main' is already used by worktree at <peer>"。
  ensureOnConvergenceBranch(root, "main");

  assert.equal(gitOk(root, ["symbolic-ref", "--short", "HEAD"], "branch"), "main");
  assert.equal(gitOk(root, ["rev-parse", "HEAD"], "head"), tip);
});

test("真分叉（本地领先且落后）→ UNKNOWN 停手，不改写历史", (t) => {
  const { root, peer, other } = setup(t);
  const local = commitOn(peer, "peer.txt", "p", "peer local");
  const remote = commitOn(other, "other.txt", "o", "other remote");
  gitOk(other, ["push", "origin", "main"], "push other");

  assert.throws(() => ensureOnConvergenceBranch(root, "main"), /分叉/);
  assert.equal(gitOk(root, ["rev-parse", "main"], "local main"), local, "本地提交保留，不被改写");
  assert.equal(gitOk(root, ["rev-parse", "origin/main"], "origin main"), remote, "远端未被覆盖");
});
