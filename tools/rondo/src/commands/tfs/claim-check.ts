/**
 * claim-check.ts — 长阶段前持有确认（共享工作区 bot 自动跑方案 §4 护栏 + 开发计划阶段 2.4）。
 *
 *   rondo tfs claim-check --id <tfs-id>
 *
 * 纯读命令（零写入）：读 TFS 工作项 tags，判定本 bot 是否仍持有该工作项。
 * 用途：bot 工作区语境下，长阶段入口（开发启动前 / 建 PR 前）由执行链 skill 调用——
 * 人按了刹车（hold）、升级中（blocked）、或已被接管/收回（running 不在位）时，
 * bot 必须立即阶段边界退出：不推送、不建 PR。
 *
 * 判定（planClaimCheck 纯函数，tags 全量即输入）：
 *   hold 在位    → holding=false（人按了刹车，最高权威）
 *   blocked 在位 → holding=false（升级中，执行链已交回）
 *   running 不在 → holding=false（已被人工接管/收回，或从未认领）
 *   否则         → holding=true（running 在位且无 hold/blocked）
 *
 * 退出码：0 持有 / 2 未持有（holding=false，业务信号非错误）/ 3 UNKNOWN（环境/读取不可确认）/ 64 用法错误。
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
import { splitTags } from "../../tfs/api/workitem.js";

/** 持有判定（纯函数）。优先级：hold > blocked > running 缺失（前者信号对人更有信息量）。 */
export function planClaimCheck(tags: readonly string[]): { holding: boolean; reason?: string } {
  const tagSet = new Set(tags.map((t) => t.toLowerCase()));
  if (tagSet.has("multica:hold")) {
    return { holding: false, reason: "multica:hold 在位（人按了刹车），立即阶段边界退出" };
  }
  if (tagSet.has("multica:blocked")) {
    return { holding: false, reason: "multica:blocked 在位（升级中/已交回），立即阶段边界退出" };
  }
  if (!tagSet.has("multica:running")) {
    return { holding: false, reason: "multica:running 不在位（已被接管/收回，或从未认领），立即阶段边界退出" };
  }
  return { holding: true };
}

async function cmdClaimCheck(opts: { id: number }): Promise<Record<string, unknown>> {
  const tfs = new TfsClient();
  const wi = await (await tfs.getWitApi()).getWorkItem(opts.id, ["System.Tags"], null, null, tfs.config.project);
  if (!wi?.id) throw new TfsFailError(`工作项 ${opts.id} 不存在`);
  const tags = splitTags(wi.fields?.["System.Tags"] as string | null);
  const plan = planClaimCheck(tags);
  return { id: opts.id, holding: plan.holding, ...(plan.reason ? { reason: plan.reason } : {}), tags };
}

/** commander 注册：group=tfs；参数解析沿用同组手写约定。 */
export function registerTfsClaimCheck(group: Command): void {
  group
    .command("claim-check")
    .description("长阶段前持有确认(纯读 tags;running 在位且无 hold/blocked → exit 0,否则 exit 2;bot 工作区长阶段入口护栏)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      const argv = cmd.args as string[];
      const i = argv.indexOf("--id");
      const raw = i !== -1 && i + 1 < argv.length ? argv[i + 1] : "";
      if (!raw || !Number.isInteger(Number(raw)) || Number(raw) <= 0) {
        process.stderr.write("用法: rondo tfs claim-check --id <tfs-id>\n");
        process.exit(64);
      }
      try {
        const result = await cmdClaimCheck({ id: Number(raw) });
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        throw new ExitSignal(result.holding ? 0 : 2);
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
