/**
 * release.ts — 收口/升级回派原语（共享工作区 bot 自动跑方案 §10-D6 + 开发计划阶段 2.3）。
 *
 * 两个子命令（均幂等、均走「回寄地址唯一依据 = issue metadata tfs.assignee」）：
 *
 *   rondo tfs release --id <tfs-id> --config <sync-config> [--dry-run]
 *     收口回派（法定出口①）：writeback 置「已解决」成功后由 finalize 链调用。
 *     摘 multica:running + multica:pr_review 双标（D1；PR 送审方案 2026-12-03：pr_review 随收口摘除）
 *     → 回派人类 owner（D5）→ 回读确认。不摘 review（审批桥自有收梢）、
 *     不动 hold/准入标。不写评论（writeback 已有收口评论；回派本身即待办归口通知，v1.6）。
 *
 *   rondo tfs escalate --id <tfs-id> --config <sync-config> --comment-file <md> [--dry-run]
 *     升级回派（法定出口②）：确定性失败时调用。打 multica:blocked + 显式摘 multica:pr_review
 *     （PR 送审方案 §5：升级即 PR 待审终结，不靠 D12 优先级遮蔽，保持标语义干净）→
 *     回派人类 owner → 诊断包评论（--comment-file 全文，D8 统一模板由调用方填写；
 *     仅打标/回派有实际变化时才写，全幂等 NOOP 不留痕——与 takeover 同约定）。
 *     Issue 侧置 blocked 归执行链 skill 纪律，本命令只写 TFS 侧。
 *
 * 门控：sync.service_account 缺省（个人工作区）→ multica:* 标记语义不适用，full NOOP skipped。
 * 地址缺失（issue 未同步 / tfs.assignee 空）→ FAIL 停手不猜（方案 §3.2：不允许猜回寄地址）。
 *
 * 退出码：0 成功（含全幂等 NOOP / 个人工作区 skipped）/ 2 业务失败（含回读确认不符）/
 *         3 UNKNOWN（身份/环境/写未确认）/ 64 用法错误。
 * 输出：stdout 仅一个 JSON 对象，日志走 stderr。
 */

import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { UnknownError as CliUnknownError } from "../../cli/errors.js";
import {
  TfsClient,
  FailError as TfsFailError,
  UnknownError as TfsUnknownError,
} from "../../tfs/client.js";
import {
  assigneeMatches,
  cmdWorkItemCommentText,
  cmdWorkItemSetAssignee,
  cmdWorkItemTags,
  splitTags,
} from "../../tfs/api/workitem.js";
import { loadConfig, MulticaClient, type SyncConfig } from "./reconcile-workitem.js";
import * as fs from "node:fs";

/** 回寄地址解析（两命令共用）：config 门控 + issue 查找 + tfs.assignee 读取。
 *  返回 null = 个人工作区 skipped；否则 { returnTo }；地址不可考 → TfsFailError（停手不猜）。 */
export function resolveReturnAddress(cfg: SyncConfig, tfsId: number): { returnTo: string } | null {
  if (!cfg.sync.service_account) return null; // 个人工作区：multica:* 标语义不适用
  const client = new MulticaClient(cfg);
  const issue = client.findByTfsId(String(tfsId));
  if (!issue) throw new TfsFailError(`tfs.id=${tfsId} 在本工作区未同步出 Issue，回寄地址不可考，停手不猜`);
  const returnTo = (issue.metadata ?? {})["tfs.assignee"];
  if (typeof returnTo !== "string" || !returnTo.trim()) {
    throw new TfsFailError(`Issue ${String(issue.id)} metadata tfs.assignee 缺失/为空——回寄地址缺失，宁可停手不猜（方案 §3.2）`);
  }
  return { returnTo };
}

/** 收口回派判定（纯函数）：看 TFS 侧 tags 与 AssignedTo，算三步各自要不要动。
 *  PR 送审方案 §5：收口摘 running + pr_review 双标（pr_review 不在位则无事）。 */
export function planRelease(currentTags: readonly string[], currentAssignedTo: string | null | undefined, returnTo: string): { removeRunning: boolean; removePrReview: boolean; reassign: boolean; changed: boolean } {
  const tagSet = new Set(currentTags.map((t) => t.toLowerCase()));
  const removeRunning = tagSet.has("multica:running");
  const removePrReview = tagSet.has("multica:pr_review");
  const reassign = !assigneeMatches(currentAssignedTo, returnTo);
  return { removeRunning, removePrReview, reassign, changed: removeRunning || removePrReview || reassign };
}

/** 升级回派判定（纯函数）：打 blocked + 摘 pr_review + 回派各自要不要动。
 *  评论闸只看 addBlocked || reassign（升级事件动作）——仅摘 pr_review 的补扫不重写诊断评论。 */
export function planEscalate(currentTags: readonly string[], currentAssignedTo: string | null | undefined, returnTo: string): { addBlocked: boolean; removePrReview: boolean; reassign: boolean; changed: boolean } {
  const tagSet = new Set(currentTags.map((t) => t.toLowerCase()));
  const addBlocked = !tagSet.has("multica:blocked");
  const removePrReview = tagSet.has("multica:pr_review");
  const reassign = !assigneeMatches(currentAssignedTo, returnTo);
  return { addBlocked, removePrReview, reassign, changed: addBlocked || removePrReview || reassign };
}

interface TfsSide { tags: string[]; assignedTo: string | null }

async function readTfsSide(client: TfsClient, id: number): Promise<TfsSide> {
  const wi = await (await client.getWitApi()).getWorkItem(id, ["System.Tags", "System.AssignedTo"], null, null, client.config.project);
  if (!wi?.id) throw new TfsFailError(`工作项 ${id} 不存在`);
  return {
    tags: splitTags(wi.fields?.["System.Tags"] as string | null),
    assignedTo: (wi.fields?.["System.AssignedTo"] as string | null) ?? null,
  };
}

/** 导出供 delivery finalize 内置收口回派复用（2026-11-30 autopilot 环境缺口修复）。 */
export async function cmdRelease(opts: { id: number; config: string; dryRun: boolean }): Promise<Record<string, unknown>> {
  const cfg = loadConfig(opts.config);
  const addr = resolveReturnAddress(cfg, opts.id);
  if (!addr) return { id: opts.id, action: "release", skipped: "个人工作区（无 sync.service_account），multica:* 标记语义不适用", changed: false };
  const tfs = new TfsClient();
  const before = await readTfsSide(tfs, opts.id);
  const plan = planRelease(before.tags, before.assignedTo, addr.returnTo);
  const result: Record<string, unknown> = {
    id: opts.id, action: "release", return_to: addr.returnTo,
    remove_running: plan.removeRunning, remove_pr_review: plan.removePrReview, reassigned: plan.reassign,
    previous_assigned_to: before.assignedTo, changed: plan.changed,
  };
  if (opts.dryRun) return { dry_run: true, ...result };
  if (!plan.changed) return result;
  // 顺序固定：先摘标后回派（中断重跑幂等续接；双标摘除合并一次写）
  const removeTags = [...(plan.removeRunning ? ["multica:running"] : []), ...(plan.removePrReview ? ["multica:pr_review"] : [])];
  if (removeTags.length > 0) await cmdWorkItemTags({ id: opts.id, add: [], remove: removeTags });
  if (plan.reassign) await cmdWorkItemSetAssignee({ id: opts.id, to: addr.returnTo });
  const after = await readTfsSide(tfs, opts.id);
  const ok = !after.tags.some((t) => t.toLowerCase() === "multica:running" || t.toLowerCase() === "multica:pr_review") && assigneeMatches(after.assignedTo, addr.returnTo);
  if (!ok) throw new TfsFailError(`收口回派回读确认失败（running/pr_review 未摘净或 AssignedTo 未回派），需人工核对 TFS ${opts.id}`);
  return result;
}

async function cmdEscalate(opts: { id: number; config: string; commentFile: string; dryRun: boolean }): Promise<Record<string, unknown>> {
  const cfg = loadConfig(opts.config);
  if (!fs.existsSync(opts.commentFile)) {
    process.stderr.write(`用法错误: --comment-file 不存在: ${opts.commentFile}\n`);
    process.exit(64);
  }
  const addr = resolveReturnAddress(cfg, opts.id);
  if (!addr) return { id: opts.id, action: "escalate", skipped: "个人工作区（无 sync.service_account），multica:* 标记语义不适用", changed: false };
  return escalateWorkItem({
    id: opts.id,
    returnTo: addr.returnTo,
    comment: fs.readFileSync(opts.commentFile, "utf-8"),
    dryRun: opts.dryRun,
  });
}

/** History 探针：判断升级评论是否已写入（HTML 编码不影响中文正文与全角标点的字面匹配）。 */
async function historyHasMarker(client: TfsClient, id: number, marker: string): Promise<boolean> {
  const wi = await (await client.getWitApi()).getWorkItem(id, ["System.History"], null, null, client.config.project);
  return String(wi?.fields?.["System.History"] ?? "").includes(marker);
}

/**
 * 升级回派核心（进程内可复用；`rondo tfs escalate` 与 pr-status-sync abandoned 自动升级共用）。
 * 顺序固定：打/摘标（合并一次写）→ 回派 → 评论 → 回读。幂等：全收敛时零写入。
 * 评论闸：升级事件（addBlocked || reassign）必写；`ensureComment`（仅自动恢复路径开启）额外
 * 以 `commentMarker` 探针补写「写标成功但评论失败」的中断缺口，避免幂等 NO-OP 永久漏评论。
 */
export async function escalateWorkItem(opts: {
  id: number;
  returnTo: string;
  comment: string;
  dryRun?: boolean;
  ensureComment?: boolean;
  commentMarker?: string;
}): Promise<Record<string, unknown>> {
  const tfs = new TfsClient();
  const before = await readTfsSide(tfs, opts.id);
  const plan = planEscalate(before.tags, before.assignedTo, opts.returnTo);
  const result: Record<string, unknown> = {
    id: opts.id, action: "escalate", return_to: opts.returnTo,
    blocked_added: plan.addBlocked, remove_pr_review: plan.removePrReview, reassigned: plan.reassign,
    comment_added: false, changed: plan.changed,
  };
  if (opts.dryRun) return { dry_run: true, ...result };
  const needComment = plan.addBlocked || plan.reassign
    || (opts.ensureComment === true && !!opts.commentMarker
      && !(await historyHasMarker(tfs, opts.id, opts.commentMarker)));
  if (!plan.changed && !needComment) return result; // 全幂等 NOOP：不重复写诊断评论
  // 顺序固定：打/摘标（合并一次写）→ 回派 → 评论（中断重跑幂等续接；
  // 评论闸 = 升级事件动作 addBlocked || reassign，或 ensureComment 探针发现评论中断缺口——
  // 仅摘 pr_review 的补扫不重写评论）
  const addTags = plan.addBlocked ? ["multica:blocked"] : [];
  const removeTags = plan.removePrReview ? ["multica:pr_review"] : [];
  if (addTags.length > 0 || removeTags.length > 0) await cmdWorkItemTags({ id: opts.id, add: addTags, remove: removeTags });
  if (plan.reassign) await cmdWorkItemSetAssignee({ id: opts.id, to: opts.returnTo });
  if (needComment) {
    await cmdWorkItemCommentText({ id: opts.id, text: opts.comment });
    result.comment_added = true;
  }
  const after = await readTfsSide(tfs, opts.id);
  const ok = after.tags.some((t) => t.toLowerCase() === "multica:blocked")
    && !after.tags.some((t) => t.toLowerCase() === "multica:pr_review")
    && assigneeMatches(after.assignedTo, opts.returnTo);
  if (!ok) throw new TfsFailError(`升级回派回读确认失败（blocked 未打上 / pr_review 未摘净 / AssignedTo 未回派），需人工核对 TFS ${opts.id}`);
  return result;
}

function getArg(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(`--${key}`);
  return i !== -1 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

function parseId(argv: string[]): number {
  const raw = getArg(argv, "id");
  if (!raw || !Number.isInteger(Number(raw)) || Number(raw) <= 0) {
    process.stderr.write("用法: rondo tfs <release|escalate> --id <tfs-id> --config <sync-config> [--comment-file <md>] [--dry-run]\n");
    process.exit(64);
  }
  return Number(raw);
}

function wrap(mainFn: (argv: string[]) => Promise<Record<string, unknown>>) {
  return async (...cbArgs: unknown[]) => {
    markLeafExecuted();
    const cmd = cbArgs[cbArgs.length - 1] as Command;
    try {
      const result = await mainFn(cmd.args);
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      throw new ExitSignal(0);
    } catch (e) {
      if (e instanceof ExitSignal) throw e;
      if (e instanceof TfsFailError) {
        process.stderr.write(`FAIL: ${e.message}\n`);
        process.stdout.write(JSON.stringify({ result: "FAIL", reason: e.message }) + "\n");
        throw new ExitSignal(2);
      }
      if (e instanceof CliUnknownError || e instanceof TfsUnknownError) {
        process.stderr.write(`UNKNOWN: ${e.message}\n`);
        process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: e.message }) + "\n");
        throw new ExitSignal(3);
      }
      throw e;
    }
  };
}

/** commander 注册：group=tfs；参数解析沿用同组手写约定。 */
export function registerTfsRelease(group: Command): void {
  group
    .command("release")
    .description("收口回派(摘 running+pr_review 双标 + 回派 tfs.assignee 人类 owner + 回读;幂等;bot 工作区语境;--dry-run 预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(wrap(async (argv) => {
      const config = getArg(argv, "config");
      if (!config) { process.stderr.write("用法: rondo tfs release --id <tfs-id> --config <sync-config> [--dry-run]\n"); process.exit(64); }
      return cmdRelease({ id: parseId(argv), config, dryRun: argv.includes("--dry-run") });
    }));
}

/** commander 注册：group=tfs。 */
export function registerTfsEscalate(group: Command): void {
  group
    .command("escalate")
    .description("升级回派(打 multica:blocked + 摘 pr_review + 回派 + D8 诊断评论(--comment-file);全幂等 NOOP 不留痕;bot 工作区语境;--dry-run 预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(wrap(async (argv) => {
      const config = getArg(argv, "config");
      const commentFile = getArg(argv, "comment-file");
      if (!config || !commentFile) {
        process.stderr.write("用法: rondo tfs escalate --id <tfs-id> --config <sync-config> --comment-file <md> [--dry-run]\n");
        process.exit(64);
      }
      return cmdEscalate({ id: parseId(argv), config, commentFile, dryRun: argv.includes("--dry-run") });
    }));
}
