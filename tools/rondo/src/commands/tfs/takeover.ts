/**
 * takeover.ts — D14（共享工作区 bot 自动跑方案 §10-D14）L0：人工接管平台层入口。
 *
 * `rondo tfs takeover --id <tfs-id> [--to <uniqueName|显示名>] [--project <p>] [--dry-run]`
 *
 * 确定性三连（纯封装阶段 1 原语，零新机制；PR 送审方案 2026-12-03：摘除标扩为四连含 pr_review）：
 *   ① 摘 `multica:running` + `multica:review` + `multica:pr_review`（D1，在位才摘，幂等）；
 *   ② 确认/改派 AssignedTo 回本人（D5；本人 = PAT 属主，经 _apis/connectionData 解析，
 *      可被 --to 覆盖——代别人接管/脚本场景）；
 *   ③ 留"人工接管"现场评论（D8 统一模板；仅 ① 或 ② 有实际变化时才写——全幂等 NOOP 不留痕）。
 *
 * 不动 `multica:hold`（人的刹车，语义独立于接管）；不动准入标（摘准入标只挡当轮认领，
 * 接管后若仍在补标名单内，当轮无碍、下轮回本人名下的项由人自行决定去留）。
 *
 * 退出码：0 成功（含全幂等 NOOP）/ 2 工作项不可读等业务失败 / 3 UNKNOWN（身份或环境不可确认）/ 64 用法错误。
 * 输出：stdout 仅一个 JSON 对象，日志走 stderr。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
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
  splitTags,
} from "../../tfs/api/workitem.js";

/** 接管摘除的 bot 持有标（大小写不敏感匹配）；hold/准入标不在接管语义内，不动。
 *  pr_review（PR 送审方案 2026-12-03）：PR 待审期接管 = 人接手自己审 PR，bot 停手，标随接管摘除。 */
export const TAKEOVER_TAGS = ["multica:running", "multica:review", "multica:pr_review"] as const;

export interface TakeoverPlan {
  /** 实际在位的待摘除标（输出规范名） */
  tagsToRemove: string[];
  /** AssignedTo 需改派回本人 */
  reassign: boolean;
  /** 有实际变化（决定要不要写现场评论） */
  changed: boolean;
}

/** 接管判定纯函数：看 TFS 侧当前 tags 与 AssignedTo，算三连各自要不要动。 */
export function planTakeover(currentTags: readonly string[], currentAssignedTo: string | null | undefined, me: string): TakeoverPlan {
  const tagSet = new Set(currentTags.map((t) => t.toLowerCase()));
  const tagsToRemove = TAKEOVER_TAGS.filter((t) => tagSet.has(t));
  const reassign = !assigneeMatches(currentAssignedTo, me);
  return { tagsToRemove, reassign, changed: tagsToRemove.length > 0 || reassign };
}

/** 阶段描述：按摘除的标推断 bot 持有进度（L0 纯 TFS 视角，只知道标）。
 *  pr_review 优先于 running 判定——PR 待审是更靠后的阶段（PR 送审方案）。 */
export function takeoverStage(removedTags: readonly string[]): string {
  const has = (t: string) => removedTags.some((x) => x.toLowerCase() === t);
  if (has("multica:pr_review")) return "PR 待审（pr_review 标在位）";
  if (has("multica:running") && has("multica:review")) return "分析待批（running+review 标在位）";
  if (has("multica:review")) return "分析待批（review 标在位）";
  if (has("multica:running")) return "执行中（running 标在位）";
  return "无 bot 持有标（仅经办人校正/幂等确认）";
}

/** D8「接管 / 升级现场评论统一模板」接管实例；L0 无 bot 运行现场上下文，未知字段写"无"。 */
export function buildTakeoverComment(id: number, removedTags: readonly string[], me: string): string {
  return [
    "【bot 现场交接】接管",
    `- 工作项：TFS ${id}；当前阶段：${takeoverStage(removedTags)}`,
    "- 已完成 task_refs：无",
    `- 分支：feat/${id}（如已建则原地保留续用）；PR：无`,
    "- Run：无；bot Issue：无",
    "- 类别：接管",
    `- 原因 / 待确认事项：人工接管（rondo tfs takeover，执行人 ${me}）；需要人做什么：无——项已回本人名下，bot 在阶段边界读到 running 标消失即停手退出`,
    `- 建议接续跑法：剩尾巴 → 人工短路 fetch feat/${id} 续干 | 剩大段 → @Wayfinder 重准入（分析工件已在收敛分支）`,
  ].join("\n");
}

interface TakeoverResult {
  id: number;
  dry_run?: boolean;
  me: string;
  stage: string;
  tags_removed: string[];
  reassigned: boolean;
  previous_assigned_to: string | null;
  comment_added: boolean;
  changed: boolean;
}

/** PAT 属主身份（_apis/connectionData，TFS 2018 实测不带 api-version 返回 200）。
 *  只取 providerDisplayName（显示名形态，A20：set-assignee 写入接受）；解析不出 → UNKNOWN。 */
export async function resolveMe(client: TfsClient): Promise<string> {
  const res = await client.rawRequest(`${client.config.serverUrl}/_apis/connectionData`, "GET");
  if (res.statusCode !== 200) {
    throw new TfsUnknownError(`确认 PAT 属主身份失败: HTTP ${res.statusCode}`);
  }
  let name: unknown;
  try {
    name = (JSON.parse(res.body) as { authenticatedUser?: { providerDisplayName?: unknown } }).authenticatedUser?.providerDisplayName;
  } catch { /* fallthrough */ }
  if (typeof name !== "string" || !name.trim()) {
    throw new TfsUnknownError("PAT 属主身份不可解析（connectionData 缺 authenticatedUser.providerDisplayName），用 --to 显式指定");
  }
  return name;
}

async function cmdTakeover(opts: { id: number; to?: string; project?: string; dryRun: boolean }): Promise<TakeoverResult> {
  const client = new TfsClient();
  const me = opts.to ?? (await resolveMe(client));
  const wi = await (async () => {
    try {
      return await (await client.getWitApi()).getWorkItem(opts.id, ["System.Tags", "System.AssignedTo"], null, null, opts.project || client.config.project);
    } catch (e) {
      throw new TfsFailError(JSON.stringify({ id: opts.id, changed: false, reason: `工作项不可读: ${(e as Error).message}` }));
    }
  })();
  if (!wi?.id) throw new TfsFailError(JSON.stringify({ id: opts.id, changed: false, reason: "工作项不存在" }));

  const currentTags = splitTags(wi.fields?.["System.Tags"]);
  const currentAssignedTo: string | null = wi.fields?.["System.AssignedTo"] ?? null;
  const plan = planTakeover(currentTags, currentAssignedTo, me);
  const result: TakeoverResult = {
    id: opts.id,
    me,
    stage: takeoverStage(plan.tagsToRemove),
    tags_removed: plan.tagsToRemove,
    reassigned: plan.reassign,
    previous_assigned_to: currentAssignedTo,
    comment_added: false,
    changed: plan.changed,
  };
  if (opts.dryRun) {
    return { dry_run: true, ...result };
  }
  if (!plan.changed) return result; // 全幂等 NOOP：不留评论

  // 顺序固定（先摘标后改派再评论）：任何一步中断后重跑幂等续接
  if (plan.tagsToRemove.length > 0) {
    await cmdWorkItemTags({ id: opts.id, add: [], remove: [...plan.tagsToRemove], project: opts.project });
  }
  if (plan.reassign) {
    await cmdWorkItemSetAssignee({ id: opts.id, to: me, project: opts.project });
  }
  // 评论原语走 --text-file 契约：落临时文件（uid+pid 防撞）
  const tmp = path.join(os.tmpdir(), `rondo-takeover-${process.pid}-${opts.id}.md`);
  fs.writeFileSync(tmp, buildTakeoverComment(opts.id, plan.tagsToRemove, me), "utf8");
  try {
    await cmdWorkItemComment({ id: opts.id, textFile: tmp, project: opts.project });
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
  }
  result.comment_added = true;
  return result;
}

function parseArgs2(argv: string[]): { id: number; to?: string; project?: string; dryRun: boolean } {
  const get = (key: string): string | undefined => {
    const i = argv.indexOf(`--${key}`);
    return i !== -1 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
  };
  const idRaw = get("id");
  if (!idRaw || !Number.isInteger(Number(idRaw)) || Number(idRaw) <= 0) {
    process.stderr.write("用法: rondo tfs takeover --id <tfs-id> [--to <uniqueName|显示名>] [--project <p>] [--dry-run]\n");
    process.exit(64);
  }
  return { id: Number(idRaw), to: get("to"), project: get("project"), dryRun: argv.includes("--dry-run") };
}

function main(rawArgs: string[]): Promise<number> {
  const args = parseArgs2(rawArgs);
  return cmdTakeover(args).then(
    (result) => {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return 0;
    },
    (e: unknown) => {
      if (e instanceof TfsFailError) {
        try { process.stdout.write(JSON.stringify(JSON.parse((e as Error).message), null, 2) + "\n"); }
        catch { process.stdout.write(JSON.stringify({ error: (e as Error).message }, null, 2) + "\n"); }
        process.stderr.write(`FAIL: ${(e as Error).message}\n`);
        return 2;
      }
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`UNKNOWN: ${msg}\n`);
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: msg }) + "\n");
      return 3;
    },
  );
}

/** commander 注册：group=tfs；参数解析沿用同组手写约定（契约逐字节等价）。 */
export function registerTfsTakeover(group: Command): void {
  group
    .command("takeover")
    .description("人工接管(摘 running+review+pr_review 标 → 改派回本人(PAT 属主,可 --to 覆盖) → 留 D8 接管现场评论;幂等;--dry-run 预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
