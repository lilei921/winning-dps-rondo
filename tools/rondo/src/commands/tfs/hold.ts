/**
 * hold.ts — multica:hold 人工刹车入口（docs/plans/bot-auto-run/共享工作区bot自动跑-hold刹车语义落地方案.md Drop 2 / D4，2026-12-07）。
 *
 *   rondo tfs hold --id <tfs-id> [--off] [--project <p>] [--dry-run]
 *
 * 人工作区 Owner Agent 用本人 PAT 执行（凭据/项目走环境 TFS_*，与 workitem 原语同口径）：
 * 不要求 AssignedTo 是自己——运行期项在 service account 名下时仍可刹车。打/摘 multica:hold
 * （幂等回读）；hold 只停 bot 后续自动动作（送批/裁决/认领/恢复等命令各自读 hold），
 * 不终止在飞 Run——立即停止仍用 `multica issue cancel-task`。
 *
 * 退出码：0 成功（含幂等 NOOP）/ 2 工作项不可读等业务失败 / 3 UNKNOWN（身份或环境不可确认）/
 *         64 用法错误。输出：stdout 仅一个 JSON 对象，日志走 stderr。
 */

import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import {
  TfsClient,
  FailError as TfsFailError,
  UnknownError as TfsUnknownError,
} from "../../tfs/client.js";
import { cmdWorkItemTags, getWorkItemR, splitTags } from "../../tfs/api/workitem.js";
import { HOLD_TAG } from "./approval-bridge.js";

export { HOLD_TAG };

export interface HoldPlan {
  action: "hold" | "resume";
  changed: boolean;
  reason: string;
}

/** 打/摘判定（纯函数）：hold 已在位再打 = 幂等 NOOP；不在位再摘 = 幂等 NOOP。 */
export function planHold(input: { tags: readonly string[]; off: boolean }): HoldPlan {
  const inPlace = input.tags.some((t) => t.toLowerCase() === HOLD_TAG);
  if (input.off) {
    return {
      action: "resume",
      changed: inPlace,
      reason: inPlace ? `摘除 ${HOLD_TAG}（恢复 bot 处理）` : `${HOLD_TAG} 不在位，恢复指令幂等 NOOP`,
    };
  }
  return {
    action: "hold",
    changed: !inPlace,
    reason: inPlace ? `${HOLD_TAG} 已在位，幂等 NOOP` : `打 ${HOLD_TAG}（暂停 bot 后续自动动作）`,
  };
}

async function cmdHold(opts: { id: number; off: boolean; dryRun: boolean; project?: string }): Promise<Record<string, unknown>> {
  const client = new TfsClient();
  const wi = await getWorkItemR(client, opts.id, ["System.Tags", "System.AssignedTo"], null, opts.project);
  if (!wi?.id) throw new TfsFailError(`工作项 ${opts.id} 不存在`);
  const tags = splitTags(wi.fields?.["System.Tags"] as string | null);
  const assignedTo = (wi.fields?.["System.AssignedTo"] as string | null) ?? null;
  const plan = planHold({ tags, off: opts.off });
  const base: Record<string, unknown> = { id: opts.id, action: plan.action, changed: plan.changed, reason: plan.reason, tags, assigned_to: assignedTo };
  if (opts.dryRun) return { dry_run: true, ...base };
  if (!plan.changed) return base;
  const r = await cmdWorkItemTags({
    id: opts.id,
    add: opts.off ? [] : [HOLD_TAG],
    remove: opts.off ? [HOLD_TAG] : [],
    project: opts.project,
  }) as Record<string, unknown>;
  return { ...base, ...r, changed: true };
}

function getArg(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(`--${key}`);
  return i !== -1 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

/** commander 注册：group=tfs；参数解析沿用同组手写约定。 */
export function registerTfsHold(group: Command): void {
  group
    .command("hold")
    .description("人工刹车(打/摘 multica:hold;人工作区本人 PAT 可用,不要求 AssignedTo 是自己;--off 恢复;幂等;--dry-run 预演;不终止在飞 Run,cancel-task 才立即停)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      const argv = cmd.args as string[];
      const rawId = getArg(argv, "id");
      if (!rawId || !Number.isInteger(Number(rawId)) || Number(rawId) <= 0) {
        process.stderr.write("用法: rondo tfs hold --id <tfs-id> [--off] [--project <p>] [--dry-run]\n");
        process.exit(64);
      }
      try {
        const result = await cmdHold({ id: Number(rawId), off: argv.includes("--off"), dryRun: argv.includes("--dry-run"), project: getArg(argv, "project") });
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        throw new ExitSignal(0);
      } catch (e) {
        if (e instanceof ExitSignal) throw e;
        if (e instanceof TfsFailError) {
          process.stderr.write(`FAIL: ${e.message}\n`);
          process.stdout.write(JSON.stringify({ result: "FAIL", reason: e.message }) + "\n");
          throw new ExitSignal(2);
        }
        if (e instanceof TfsUnknownError) {
          process.stderr.write(`UNKNOWN: ${e.message}\n`);
          process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: e.message }) + "\n");
          throw new ExitSignal(3);
        }
        throw e;
      }
    });
}
