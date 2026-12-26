/**
 * clients/git.ts — 根仓/枢纽仓直接 git 操作的共享封装。
 *
 * 收敛自 finalize.ts / worktree.ts 内逐份复制的 git/gitOk/porcelainPaths（历史两份并存，
 * worktree.ts 已删）；finalize.ts 仍持私有 git/gitOk 副本（控制回归面，后续再收敛）。
 * 身份注入不在本层：所有 git 子进程的凭据由 spawn.ts childEnv() 统一注入
 * （docs/plans/git推送身份注入方案.md），本层不感知。
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnknownError } from "../cli/errors.js";
import { runCommand } from "./spawn.js";

export function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  return runCommand(["git", ...args], cwd);
}

export function gitOk(cwd: string, args: string[], what: string): string {
  const r = git(cwd, args);
  if (r.status !== 0) throw new UnknownError(`${what} 失败: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout.trim();
}

/** 未推送提交计数：远端跟踪引用 origin/<branch> 不存在（首推分支）时 rev-list 区间
 * 不可解析——按"全部未推送"处理，返回非 "0" 哨兵，调用方据此走 push 路径；
 * 引用存在时才用 rev-list 精确计数（"0" = 幂等成功，无需 push）。 */
export function unpushedCount(cwd: string, branch: string): string {
  const probe = git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
  if (probe.status !== 0 || !probe.stdout.trim()) return "all";
  return gitOk(cwd, ["rev-list", `origin/${branch}..HEAD`, "--count"], "核对未推送提交");
}

/** merge-base --is-ancestor 判定：0=是祖先；1=否；其他=命令失败（UNKNOWN）。 */
function isAncestor(cwd: string, older: string, newer: string): boolean {
  const r = git(cwd, ["merge-base", "--is-ancestor", older, newer]);
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  throw new UnknownError(`祖先关系判定失败(${older} → ${newer}): ${r.stderr.trim() || r.stdout.trim()}`);
}

export interface MergeToBranchResult {
  /** already=目标已在收敛分支祖先链（幂等）；ff=fast-forward 直推；merge=临时工作树 merge commit */
  strategy: "already" | "ff" | "merge";
  /** 合并完成后 origin/<收敛分支> 顶端 commit。
   * 字段名保留 master_commit：analysis.master_merge / delivery.master_merge 既有落账记录
   * 以此键回读做幂等判定，改名即破坏存量记录兼容（语义已泛化为"收敛分支顶端"）。 */
  master_commit: string;
}

/** 规格根仓收敛分支缺省值（根仓地址与分支变更适配方案 D2）：配置缺失时行为与硬切换前一致。 */
export const DEFAULT_ROOT_TARGET_BRANCH = "master";

/** 解析收敛分支：trim 后非空用配置值，否则回落 master；拒绝非法分支名（进入 refspec，防注入）。 */
export function resolveRootTargetBranch(configured?: string): string {
  const branch = configured?.trim() || DEFAULT_ROOT_TARGET_BRANCH;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes("..") || branch.endsWith("/") || branch.endsWith(".lock")) {
    throw new UnknownError(`root_target_branch 非法分支名: ${branch}`);
  }
  return branch;
}

/**
 * 收敛分支合并原语（master-convergence-plan；2026-11-19 参数化，方案 D3）：把指定 commit
 * 合入远端 targetBranch（规格根仓收敛分支，缺省 master）。
 * 硬约束：禁止 rebase——调用方（analysis.source 等）钉死 commit id，rebase 改写 id
 * 即打破"审的就是批的"。ff 优先；收敛分支已被并发推进时用临时 worktree 产生
 * merge commit 保住目标 commit 原样；真冲突 UNKNOWN 交人工（清理现场，不自动解）。
 * push 非 ff 被拒（并发合并）时 fetch 后重评估，有界重试 ≤3。
 */
export function mergeToBranch(root: string, targetCommit: string, targetBranch: string, what: string): MergeToBranchResult {
  const remoteRef = `origin/${targetBranch}`;
  for (let attempt = 1; ; attempt++) {
    gitOk(root, ["fetch", "origin"], `${what}：同步远端`);
    const branchTip = gitOk(root, ["rev-parse", remoteRef], `${what}：读取 ${targetBranch} 顶端`);
    if (isAncestor(root, targetCommit, remoteRef)) {
      return { strategy: "already", master_commit: branchTip };
    }
    if (isAncestor(root, remoteRef, targetCommit)) {
      const push = git(root, ["push", "origin", `${targetCommit}:refs/heads/${targetBranch}`]);
      if (push.status === 0) return { strategy: "ff", master_commit: targetCommit };
      if (attempt >= 3) {
        throw new UnknownError(`${what}：fast-forward 推送 ${targetBranch} 失败（已重试 ${attempt} 次）: ${push.stderr.trim().slice(0, 300)}`);
      }
      continue; // 并发推进导致非 ff：重 fetch 重评估
    }
    const tmp = join(tmpdir(), `rondo-merge-branch-${process.pid}-${attempt}`);
    try {
      gitOk(root, ["worktree", "add", "--detach", tmp, remoteRef], `${what}：建立临时合并工作树`);
      const merge = git(tmp, ["merge", "--no-ff", "--no-edit", targetCommit]);
      if (merge.status !== 0) {
        git(tmp, ["merge", "--abort"]);
        throw new UnknownError(`${what}：与 ${targetBranch} 合并冲突（已清理临时工作树，交人工处理）: ${merge.stdout.trim().slice(0, 300)}`);
      }
      const mergeTip = gitOk(tmp, ["rev-parse", "HEAD"], `${what}：读取合并提交`);
      const push = git(tmp, ["push", "origin", `HEAD:refs/heads/${targetBranch}`]);
      if (push.status === 0) return { strategy: "merge", master_commit: mergeTip };
      if (attempt >= 3) {
        throw new UnknownError(`${what}：合并推送 ${targetBranch} 失败（已重试 ${attempt} 次）: ${push.stderr.trim().slice(0, 300)}`);
      }
    } finally {
      const rm = git(root, ["worktree", "remove", "--force", tmp]);
      if (rm.status !== 0) git(root, ["worktree", "prune"]); // 中断残留兜底：prune 失效登记
    }
  }
}

/** porcelain 解析（-c core.quotepath=false；rename 取两侧路径）。
 * 注意：不得对整体 stdout 做 trim()——porcelain 首列是状态位，首行可能以空格开头（" D"），
 * trim 会吃掉该空格导致 slice(3) 错位（实测 F1 踩坑：" D openspec/…" → "penspec/…"）。 */
export function porcelainPaths(cwd: string): string[] {
  const r = git(cwd, ["-c", "core.quotepath=false", "status", "--porcelain"]);
  if (r.status !== 0) throw new UnknownError(`读取根仓工作区状态失败: ${r.stderr.trim()}`);
  const paths: string[] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const p = line.slice(3);
    for (const part of p.split(" -> ")) paths.push(part.trim());
  }
  return paths;
}
