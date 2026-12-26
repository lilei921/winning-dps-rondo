/**
 * pr-request.ts — PR 送审（共享工作区bot自动跑-PR送审落地方案 v1.0，2026-12-03）。
 *
 *   rondo tfs pr-request --id <tfs-id> --config <sync-config> [--dry-run]
 *
 * 把「PR 待审」正式纳入 bot 自动跑状态机：pr materialize 全部 PASS 后内置调用
 * （主触发，仿 finalize 内置 release——关键路径动作代码强制，不经 agent 判断）；
 * 本命令同时是手动入口（在途恢复/补送）。动作序列（每步独立幂等，中断重跑续接）：
 *
 *   ① 打 multica:pr_review 标（D1 原语，幂等回读）；
 *   ② 回派 metadata tfs.assignee 记载的人类 owner（D5 原语，同值重写幂等）；
 *   ③ TFS 评论【bot 待审】（PR 列表 + 审核/退回方式；查重闸 = updates History
 *      已存在【bot 待审】块且 PR 编号集合一致 → 不重发；PR 重新物化编号变化 → 新送审）。
 *
 * 出口全部复用既有机制：PR completed → PR Status Sync → finalize → release（摘 running+pr_review
 * 双标）；PR abandoned → escalate 升级路由（显式摘 pr_review）；人接管 → takeover 摘标四连。
 * 不做关键词桥/pr-scan——PR 自带批准通道（approve/complete/abandon），PR 状态是唯一事实源。
 *
 * 门控：sync.service_account 缺省（个人工作区）→ full NOOP skipped（人自己跑需求不送审）。
 * bot 语境前置校验：需求路径须有 active dev.dispatch；独立 Bug 路径（2026-12-09）以其修复事实
 * bug.delivery 非空替代（Bug 不写 dev.dispatch），且 current_pr 非空数组（pr materialize 产物），
 * 缺任一 → FAIL 停手不猜；current_pr 空数组 = 免 PR 路由（root@ 直付）→ skipped 不送审。
 *
 * 退出码：0 成功（含全幂等 NOOP / 个人工作区 skipped / 免 PR 路由 skipped）/
 *         2 业务失败（含前置校验不符、回读确认不符）/ 3 UNKNOWN / 64 用法错误。
 * 输出：stdout 仅一个 JSON 对象，日志走 stderr。
 */

import { Command } from "commander";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { UnknownError as CliUnknownError } from "../../cli/errors.js";
import {
  TfsClient,
  FailError as TfsFailError,
  UnknownError as TfsUnknownError,
} from "../../tfs/client.js";
import {
  assigneeMatches,
  cmdWorkItemComment,
  cmdWorkItemSetAssignee,
  cmdWorkItemTags,
  getWorkItemUpdates,
  splitTags,
} from "../../tfs/api/workitem.js";
import { loadConfig, MulticaClient } from "./reconcile-workitem.js";
import { resolveReturnAddress } from "./release.js";
import { HOLD_TAG } from "./approval-bridge.js";
import { isDirectBugDelivery } from "../bug/finalize-facts.js";

/** PR 待审标（方案 §4：D12 镜像 pr_review → pr_review 自定义栏；WIQL CONTAINS 整标匹配 A16，
 *  与 multica:review 互不命中——真机前置验证项，翻车则改名 multica:pr）。 */
export const PR_REVIEW_TAG = "multica:pr_review";

/** 【bot 待审】评论块标记（送审查重闸锚，与【bot 待批】同法走 updates History 增量）。 */
export const PR_REQUEST_MARK = "【bot 待审】";

/** current_pr 条目的最小消费形态（materialize 产物；repo_key/pr_url 只用于评论展示）。 */
export interface PrEntry {
  repo_key?: string;
  pr_id: number;
  pr_url?: string;
}

/** 送审判定（纯函数）：打标/回派/评论三动作各自幂等判定。
 *  评论查重闸：historyBlocks 中某块含【bot 待审】且其 PR 编号集合与本次完全一致 → 不重发；
 *  PR 重新物化（abandoned 后 rematerialize 新 PR）编号变化 → 查重不命中 → 新送审（旧评论留史）。 */
export function planPrRequest(input: {
  tags: readonly string[];
  assignedTo: string | null | undefined;
  returnTo: string;
  historyBlocks: readonly string[];
  prIds: readonly number[];
}): { addTag: boolean; reassign: boolean; needComment: boolean; changed: boolean } {
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  const addTag = !tagSet.has(PR_REVIEW_TAG);
  const reassign = !assigneeMatches(input.assignedTo, input.returnTo);
  const want = [...input.prIds].sort((a, b) => a - b).join(",");
  const needComment = !input.historyBlocks.some((h) => {
    if (!h.includes(PR_REQUEST_MARK)) return false;
    const ids = [...h.matchAll(/PR #(\d+)/g)].map((m) => Number(m[1])).sort((a, b) => a - b).join(",");
    return ids === want;
  });
  return { addTag, reassign, needComment, changed: addTag || reassign || needComment };
}

/** 【bot 待审】评论模板：PR 列表 + 审核方式 + 退回方式（只走 PR abandon，单一事实源）。 */
export function buildPrRequestComment(input: { tfsId: number; prs: readonly PrEntry[]; returnTo: string }): string {
  const lines = [
    PR_REQUEST_MARK,
    `- 工作项：TFS ${input.tfsId} 交付已物化 ${input.prs.length} 个 PR，待人工审核。`,
    "- PR 列表：",
    ...input.prs.map((p) => `  - PR #${p.pr_id}${p.repo_key ? `（${p.repo_key}）` : ""}${p.pr_url ? ` ${p.pr_url}` : ""}`),
    `- 审核方式：在 TFS PR 页 Approve 并 Complete；全部 PR 合并后由 PR Status Sync 自动收口。`,
    "- 退回方式：在 PR 页 Abandon；不要在本工作项评论退回——PR 状态是本环唯一事实源。",
    `- 处置：已打 ${PR_REVIEW_TAG} 标并回派 ${input.returnTo}。`,
  ];
  return lines.join("\n");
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

/** 前置校验①（纯函数）：送审语境判定。
 *  需求等既有路径：须有 active dev.dispatch（bot 执行中派发态，语义不变）；
 *  独立 Bug 路径（2026-12-09）：Bug 链路只写 bug.delivery 修复事实、不写 dev.dispatch，
 *  以 bug.delivery 非空替代——Bug 同样走 PR 人审门（人侧影子可见【bot 待审】）。 */
export function planPrRequestPrecondition(
  md: Record<string, string>, issueKey: string,
): { action: "ok" } | { action: "fail"; reason: string } {
  if (isDirectBugDelivery(md)) {
    let entries: unknown;
    try {
      entries = JSON.parse(md["bug.delivery"] ?? "");
    } catch {
      return { action: "fail", reason: `Issue ${issueKey} metadata bug.delivery 不可解析，PR 送审停手不猜` };
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      return { action: "fail", reason: `Issue ${issueKey} bug.delivery 为空（修复未准备），PR 送审停手` };
    }
    return { action: "ok" };
  }
  let dispatches: Array<{ active?: boolean }>;
  try {
    dispatches = JSON.parse(md["dev.dispatch"] ?? "[]") as Array<{ active?: boolean }>;
  } catch {
    return { action: "fail", reason: `Issue ${issueKey} metadata dev.dispatch 不可解析，PR 送审前置校验失败，停手不猜` };
  }
  if (!Array.isArray(dispatches) || !dispatches.some((d) => d && d.active === true)) {
    return { action: "fail", reason: `Issue ${issueKey} 无 active dev.dispatch（非 bot 执行中派发态），PR 送审停手` };
  }
  return { action: "ok" };
}

/** 导出供 pr materialize 内置送审复用（方案 §3.1 主触发）。 */
export async function cmdPrRequest(opts: { id: number; config: string; dryRun: boolean }): Promise<Record<string, unknown>> {
  const cfg = loadConfig(opts.config);
  if (!cfg.sync.service_account) {
    return { id: opts.id, action: "pr-request", skipped: "个人工作区（无 sync.service_account），PR 送审不适用", changed: false };
  }
  // 回寄地址唯一依据 = issue metadata tfs.assignee；Issue 未同步/地址缺失 → FAIL 停手不猜
  const addr = resolveReturnAddress(cfg, opts.id);
  if (!addr) throw new TfsFailError("service_account 在场但回寄地址解析返回 skipped，实现矛盾，停手");
  const client = new MulticaClient(cfg);
  const issue = client.findByTfsId(String(opts.id));
  const meta = (issue?.metadata ?? {}) as Record<string, string>;
  // 前置校验①：送审语境（需求=active dev.dispatch；独立 Bug=bug.delivery 修复事实；缺失停手不猜）
  const pre = planPrRequestPrecondition(meta, String(issue?.identifier ?? issue?.id ?? opts.id));
  if (pre.action === "fail") throw new TfsFailError(pre.reason);
  // 前置校验②：current_pr 非空（pr materialize 产物）；空数组 = 免 PR 路由 → skipped
  const rawPrs = meta["current_pr"];
  if (rawPrs === undefined) {
    throw new TfsFailError(`Issue ${String(issue?.id)} metadata current_pr 缺失（pr materialize 未产出），PR 送审停手`);
  }
  let prs: PrEntry[];
  try {
    prs = JSON.parse(rawPrs) as PrEntry[];
  } catch {
    throw new TfsFailError(`Issue ${String(issue?.id)} metadata current_pr 不是合法 JSON，PR 送审停手`);
  }
  if (!Array.isArray(prs) || prs.length === 0) {
    return { id: opts.id, action: "pr-request", skipped: "免 PR 路由（current_pr 为空，root@ 直付无 PR 可审）", changed: false };
  }
  for (const p of prs) {
    if (!p || !Number.isInteger(p.pr_id) || p.pr_id <= 0) {
      throw new TfsFailError(`Issue ${String(issue?.id)} current_pr 条目缺合法 pr_id，PR 送审停手`);
    }
  }

  const tfs = new TfsClient();
  const before = await readTfsSide(tfs, opts.id);
  // hold 刹车（hold 落地方案 2026-12-07 D5）：在位不送审；PR 状态仍是唯一事实源，
  // 已合并 PR 的收口（finalize/release）不读 hold、不受影响。
  if (before.tags.some((t) => t.toLowerCase() === HOLD_TAG)) {
    return { id: opts.id, action: "pr-request", skipped: "multica:hold 在位（人的刹车），不送审", changed: false, previous_assigned_to: before.assignedTo };
  }
  // 送审评论查重闸：System.History 只含最近一次修订（2026-11-27 实证），必须走 updates API 增量
  const updates = await getWorkItemUpdates(tfs, opts.id);
  const historyBlocks = updates.map((u) => u.historyNew ?? "").filter((h) => h !== "");
  const plan = planPrRequest({
    tags: before.tags,
    assignedTo: before.assignedTo,
    returnTo: addr.returnTo,
    historyBlocks,
    prIds: prs.map((p) => p.pr_id),
  });
  const result: Record<string, unknown> = {
    id: opts.id, action: "pr-request", return_to: addr.returnTo,
    tag_added: plan.addTag, reassigned: plan.reassign, comment_added: false,
    previous_assigned_to: before.assignedTo, prs: prs.map((p) => p.pr_id), changed: plan.changed,
  };
  if (opts.dryRun) return { dry_run: true, ...result };
  if (!plan.changed) return result;
  // 顺序固定：打标 → 回派 → 评论（中断重跑各步幂等续接）
  if (plan.addTag) await cmdWorkItemTags({ id: opts.id, add: [PR_REVIEW_TAG], remove: [] });
  if (plan.reassign) await cmdWorkItemSetAssignee({ id: opts.id, to: addr.returnTo });
  if (plan.needComment) {
    const tmp = path.join(os.tmpdir(), `rondo-pr-request-${process.pid}-${opts.id}.md`);
    fs.writeFileSync(tmp, buildPrRequestComment({ tfsId: opts.id, prs, returnTo: addr.returnTo }), "utf8");
    try {
      await cmdWorkItemComment({ id: opts.id, textFile: tmp });
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    }
    result.comment_added = true;
  }
  const after = await readTfsSide(tfs, opts.id);
  const ok = after.tags.some((t) => t.toLowerCase() === PR_REVIEW_TAG) && assigneeMatches(after.assignedTo, addr.returnTo);
  if (!ok) throw new TfsFailError(`PR 送审回读确认失败（pr_review 未打上或 AssignedTo 未回派），需人工核对 TFS ${opts.id}`);
  return result;
}

function getArg(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(`--${key}`);
  return i !== -1 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

/** commander 注册：group=tfs；参数解析沿用同组手写约定。 */
export function registerTfsPrRequest(group: Command): void {
  group
    .command("pr-request")
    .description("PR 送审(打 multica:pr_review + 回派 tfs.assignee + 【bot 待审】评论;幂等;bot 工作区语境;--dry-run 预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      const argv = cmd.args;
      try {
        const config = getArg(argv, "config");
        const rawId = getArg(argv, "id");
        if (!config || !rawId || !Number.isInteger(Number(rawId)) || Number(rawId) <= 0) {
          process.stderr.write("用法: rondo tfs pr-request --id <tfs-id> --config <sync-config> [--dry-run]\n");
          process.exit(64);
        }
        const result = await cmdPrRequest({ id: Number(rawId), config, dryRun: argv.includes("--dry-run") });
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
    });
}
