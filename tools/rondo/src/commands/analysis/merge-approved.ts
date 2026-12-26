/**
 * merge-approved.ts — 已批准分析收敛规格根仓收敛分支（master-convergence-plan 第一次合并；
 * 2026-11-19 参数化：收敛分支 = 配置 root_target_branch，缺省 master——方案 D2 行为零变化）。
 *
 * 定位：Lead 在投影 analysis.human_approval 之后、dev materialize 之前执行。
 * 收敛分支语义 = 已批准事实——未投影人工批准的分析禁止上主干；合并后
 * analysis.source 的固定 commit 锚在收敛分支祖先链，agent 分支成为可删耗材，
 * 后续 per-task Run（基于收敛分支检出）可在工作树直接看到已批准分析。
 *
 * 合并策略（clients/git mergeToBranch）：ff 优先；收敛分支并发推进时 merge commit
 * 保住固定 commit 原样；禁止 rebase（pin 完整性优先）；真冲突 UNKNOWN 交人工。
 *
 * 幂等：analysis.master_merge 在位且其 master_commit 仍在 origin/<收敛分支> 祖先链 → NOOP。
 * 退出码：0 PASS / 2 FAIL（前置违反，零副作用）/ 3 UNKNOWN（环境/并发/冲突）。
 * stdout 只出 JSON；日志走 stderr。
 */

import { existsSync } from "node:fs";
import { Command } from "commander";
import { FailError, UnknownError } from "../../cli/errors.js";
import { markLeafExecuted } from "../../cli/output.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { git, gitOk, mergeToBranch, resolveRootTargetBranch } from "../../clients/git.js";
import { MulticaClient } from "../../clients/multica.js";
import {
  absInputPath,
  resolveRuntimePaths,
  rootRepoErrorFields,
  RootRepoError,
} from "../../clients/runtime-paths.js";
import { devHelp, wantsHelp } from "../dev/contract.js";
import { readAnalysisSource } from "./source.js";

const MERGE_KEY = "analysis.master_merge";

interface MasterMergeRecord {
  strategy?: unknown;
  master_commit?: unknown;
  source_commit?: unknown;
  merged_at?: unknown;
}

/** 已落账的合并记录：master_commit 仍在 origin/<收敛分支> 祖先链 → 幂等 NOOP；否则事实冲突。 */
function checkExistingMerge(root: string, raw: unknown, targetBranch: string): { noop: true; record: MasterMergeRecord } | null {
  if (typeof raw !== "string" || raw === "") return null;
  let record: MasterMergeRecord;
  try { record = JSON.parse(raw) as MasterMergeRecord; }
  catch { throw new UnknownError(`${MERGE_KEY} 不是合法 JSON（合并事实不可确认，交人工核对）`); }
  const commit = typeof record.master_commit === "string" ? record.master_commit : "";
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    throw new UnknownError(`${MERGE_KEY}.master_commit 缺失或非法（合并事实不可确认，交人工核对）`);
  }
  gitOk(root, ["fetch", "origin"], "核对既有合并记录：同步远端");
  const remoteRef = `origin/${targetBranch}`;
  const probe = git(root, ["merge-base", "--is-ancestor", commit, remoteRef]);
  if (probe.status === 0) return { noop: true, record };
  if (probe.status === 1) {
    throw new UnknownError(`${MERGE_KEY} 记录的 master_commit(${commit.slice(0, 12)}) 已不在 ${remoteRef} 祖先链——${targetBranch} 历史被改写，交人工核对`);
  }
  throw new UnknownError(`核对既有合并记录失败: ${probe.stderr.trim() || probe.stdout.trim()}`);
}

/** 人工批准投影的最低事实：合法 JSON 且含 comment_ref；评论须真实存在于 Issue。 */
function assertHumanApproval(client: MulticaClient, issueKey: string, issueId: string, raw: unknown): string {
  if (typeof raw !== "string" || raw === "") {
    throw new FailError("缺少 analysis.human_approval——人工批准未投影，未审核分析禁止合入收敛分支");
  }
  let approval: { comment_ref?: unknown };
  try { approval = JSON.parse(raw) as typeof approval; }
  catch { throw new UnknownError("analysis.human_approval 不是合法 JSON（批准事实不可确认，交 Lead 核对）"); }
  const commentRef = typeof approval.comment_ref === "string" ? approval.comment_ref : "";
  if (!commentRef) throw new UnknownError("analysis.human_approval 缺少 comment_ref（批准事实不可确认，交 Lead 核对）");
  if (!client.listComments(issueKey).some((c) => c.id === commentRef)) {
    throw new FailError(`analysis.human_approval.comment_ref ${commentRef} 不在 Issue ${issueKey} 的评论列表中（批准来源不可确认）`);
  }
  return commentRef;
}

export function registerAnalysisMergeApproved(group: Command): void {
  group.command("merge-approved").description("已批准分析收敛根仓收敛分支（ff 优先 / 非 ff merge commit；禁 rebase）")
    .option("--config <path>", "工作区配置")
    .option("--issue <key>", "Delivery Issue")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      if (wantsHelp(cmd.args)) {
        process.stdout.write(devHelp("analysis merge-approved"));
        return;
      }
      const startedAt = Date.now();
      const opts = cmd.opts() as { config?: string; issue?: string };
      const usage = "用法: rondo analysis merge-approved --config <repo-registry.json> --issue <KEY> [--help]\n";
      if (!opts.config || !opts.issue) {
        process.stderr.write(usage);
        process.exitCode = 64;
        return;
      }
      const config = absInputPath(opts.config);
      const issueArg = opts.issue;
      const durationMs = () => Date.now() - startedAt;
      let sourceBranch: string | null = null;
      try {
        if (!existsSync(config)) {
          process.stdout.write(JSON.stringify({
            result: "FAIL", issue: issueArg, code: "config_missing",
            reason: `--config 指定的配置文件不存在: ${config}`, duration_ms: durationMs(),
          }, null, 2) + "\n");
          process.exitCode = 2;
          return;
        }
        let cfg: BaseRegistryConfig;
        try {
          cfg = loadConfig<BaseRegistryConfig>(config, { requireRegistry: false, requireTfs: false });
        } catch (exc) {
          process.stdout.write(JSON.stringify({
            result: "FAIL", issue: issueArg, code: "config_invalid",
            reason: exc instanceof Error ? exc.message : String(exc), duration_ms: durationMs(),
          }, null, 2) + "\n");
          process.exitCode = 2;
          return;
        }
        if (!cfg.runtime.workspace_id) throw new UnknownError("配置缺少 runtime.workspace_id，不能使用默认工作区");
        const client = new MulticaClient(cfg.runtime);
        const issue = client.getIssue(issueArg);
        const md = issue.metadata ?? {};
        const issueKey = issue.identifier ?? issue.id;

        const source = readAnalysisSource(md); // 缺 analysis.source → UnknownError（complete 未收口，事实不可确认）
        sourceBranch = source.branch;
        const commentRef = assertHumanApproval(client, issueKey, issue.id, md["analysis.human_approval"]);

        const paths = resolveRuntimePaths(cfg, { issue, need: ["openspec"] });
        const root = paths.rootRepo;
        const targetBranch = resolveRootTargetBranch(cfg.root_target_branch);

        const existing = checkExistingMerge(root, md[MERGE_KEY], targetBranch);
        if (existing) {
          process.stdout.write(JSON.stringify({
            result: "PASS", noop: true, issue: issueKey,
            master_merge: { strategy: existing.record.strategy ?? null, master_commit: existing.record.master_commit },
            duration_ms: durationMs(),
          }, null, 2) + "\n");
          return;
        }

        gitOk(root, ["fetch", "origin"], "合并前同步远端");
        if (git(root, ["cat-file", "-t", source.commit]).status !== 0) {
          throw new UnknownError(`固定 commit ${source.commit.slice(0, 12)} 在根仓对象库不可读（fetch 后仍缺失——agent 分支已删且未收敛，交人工恢复）`);
        }

        const merged = mergeToBranch(root, source.commit, targetBranch, `分析收敛 ${targetBranch}(${issueKey})`);
        const record = {
          strategy: merged.strategy,
          master_commit: merged.master_commit,
          source_commit: source.commit,
          source_branch: source.branch,
          approved_comment_ref: commentRef,
          merged_at: new Date().toISOString(),
        };
        client.setMetadata(issue.id, MERGE_KEY, JSON.stringify(record));
        process.stdout.write(JSON.stringify({
          result: "PASS", noop: false, issue: issueKey, master_merge: record, duration_ms: durationMs(),
        }, null, 2) + "\n");
      } catch (exc) {
        const fields = rootRepoErrorFields(exc);
        const code = typeof fields.code === "string" ? fields.code : "";
        // 根仓未检出/非法属可恢复前置：FAIL + 唯一恢复命令；其余根仓解析失败仍 UNKNOWN。
        const recoverableRoot = exc instanceof RootRepoError && (code === "missing_root_repo" || code === "invalid_root_repo");
        // missing_root_repo：仅当清单 URL 与分析分支 ref 均可得时给唯一 checkout 命令，否则不猜（只给原因）。
        let nextCommand: string | null = null;
        delete fields.next_command;
        if (recoverableRoot && code === "missing_root_repo" && exc instanceof RootRepoError) {
          const url = exc.checkoutUrl?.trim() ?? "";
          if (url && sourceBranch && !/[\s\x00-\x1f]/.test(url)) {
            nextCommand = `multica repo checkout ${url} --ref ${sourceBranch}`;
          }
        }
        const failed = exc instanceof FailError || recoverableRoot;
        process.stdout.write(JSON.stringify({
          result: failed ? "FAIL" : "UNKNOWN",
          issue: issueArg,
          ...(failed ? { code: recoverableRoot ? code : "precondition_failed" } : (code ? { code } : {})),
          reason: exc instanceof Error ? exc.message : String(exc),
          ...fields,
          ...(nextCommand ? { next_command: nextCommand } : {}),
          ...(exc instanceof FailError ? { input_errors: [{ field: "precondition", code: "precondition_failed", reason: exc.message }] } : {}),
          duration_ms: durationMs(),
        }, null, 2) + "\n");
        process.exitCode = failed ? 2 : 3;
      }
    });
}
