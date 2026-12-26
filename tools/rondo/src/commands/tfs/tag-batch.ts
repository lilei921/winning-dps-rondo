/**
 * tag-batch.ts — D11（共享工作区 bot 自动跑方案 §10-D11）：批量打标/摘标薄命令。
 *
 * `rondo tfs tag-batch --ids 1,2,3 [--add <t;t,...>] [--remove <t;t,...>] [--project <p>] [--dry-run]`
 *
 * 封装 D1（workitem tags）逐项执行：每项先读并集再整体覆盖写、幂等回读确认。
 * 单项失败不中断其余项（与 reconcile 同纪律）；identity 类错误（UnknownError）整体停止。
 *
 * 退出码：
 *   0 = 全部成功（含全部幂等 NOOP / 空命中由调用方兜底，本命令 ids 必填非空）
 *   2 = 存在单项失败（failed 非空）
 *   3 = UNKNOWN（环境/配置不可用或写未确认，整体停止禁自动重试）
 *   64 = 用法错误（ids 非法 / add∩remove 重叠 / add、remove 全缺）
 *
 * 输出：stdout 仅一个 JSON 对象，日志走 stderr。
 */

import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import {
  TfsClient,
  FailError as TfsFailError,
  UnknownError as TfsUnknownError,
} from "../../tfs/client.js";
import {
  cmdWorkItemTags,
  planTagChange,
  splitTags,
} from "../../tfs/api/workitem.js";

/** 解析 --ids：逗号/分号分隔的正整数清单，去重保序；非法输入抛 UsageError 语义（调用方映射 64）。 */
export function parseIds(raw: string): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const part of raw.split(/[;,]/)) {
    const t = part.trim();
    if (!t) continue;
    const n = Number(t);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--ids 含非法工作项 ID: ${JSON.stringify(t)}`);
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  if (out.length === 0) throw new Error("--ids 不能为空");
  return out;
}

/** 解析 --add/--remove 标记清单（逗号/分号分隔）；两集交叠（大小写不敏感）= 用法错误。 */
export function parseTagArgs(addRaw: string | undefined, removeRaw: string | undefined): { add: string[]; remove: string[] } {
  const split = (s: string | undefined): string[] =>
    s ? s.split(/[;,]/).map((x) => x.trim()).filter(Boolean) : [];
  const add = split(addRaw);
  const remove = split(removeRaw);
  if (add.length === 0 && remove.length === 0) throw new Error("需要 --add 或 --remove 至少其一");
  const removeKeys = new Set(remove.map((t) => t.toLowerCase()));
  const overlap = add.filter((t) => removeKeys.has(t.toLowerCase()));
  if (overlap.length > 0) throw new Error(`--add 与 --remove 含相同标记: ${overlap.join(", ")}`);
  return { add, remove };
}

interface ItemResult {
  id: number;
  changed: boolean;
  added?: string[];
  removed?: string[];
  tags?: string[];
}

interface BatchResult {
  dry_run?: boolean;
  add: string[];
  remove: string[];
  total: number;
  changed_count: number;
  noop_count: number;
  results: ItemResult[];
  failed: Array<{ id: number; error: string }>;
}

async function cmdTagBatch(opts: { ids: number[]; add: string[]; remove: string[]; project?: string; dryRun: boolean }): Promise<BatchResult> {
  const result: BatchResult = {
    add: opts.add, remove: opts.remove,
    total: opts.ids.length, changed_count: 0, noop_count: 0,
    results: [], failed: [],
  };
  const client = opts.dryRun ? new TfsClient() : null;
  for (const id of opts.ids) {
    try {
      if (opts.dryRun) {
        // dry-run：只读 + planTagChange 预演目标态，零写入
        const wi = await (await (client as TfsClient).getWitApi()).getWorkItem(id, ["System.Tags"], null, null, opts.project || (client as TfsClient).config.project);
        if (!wi?.id) throw new TfsFailError("工作项不存在");
        const current = splitTags(wi.fields?.["System.Tags"]);
        const plan = planTagChange(current, opts.add, opts.remove);
        result.results.push({ id, changed: plan.changed, added: plan.added, removed: plan.removed, tags: plan.next });
      } else {
        const r = (await cmdWorkItemTags({ id, add: opts.add, remove: opts.remove, project: opts.project })) as { changed: boolean; added?: string[]; removed?: string[]; tags?: string[] };
        result.results.push({ id, changed: r.changed, added: r.added, removed: r.removed, tags: r.tags });
      }
      const last = result.results[result.results.length - 1];
      if (last.changed) result.changed_count += 1; else result.noop_count += 1;
    } catch (exc) {
      if (exc instanceof TfsUnknownError) throw exc; // 写未确认/环境不可用：整体停止，禁自动重试
      result.failed.push({ id, error: exc instanceof Error ? exc.message : String(exc) });
    }
  }
  return result;
}

function parseArgs2(argv: string[]): { ids: number[]; add: string[]; remove: string[]; project?: string; dryRun: boolean } {
  const get = (key: string): string | undefined => {
    const i = argv.indexOf(`--${key}`);
    return i !== -1 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
  };
  try {
    const idsRaw = get("ids");
    if (!idsRaw) throw new Error("缺少必需参数 --ids");
    const { add, remove } = parseTagArgs(get("add"), get("remove"));
    return { ids: parseIds(idsRaw), add, remove, project: get("project"), dryRun: argv.includes("--dry-run") };
  } catch (e) {
    process.stderr.write(`用法错误: ${(e as Error).message}\n用法: rondo tfs tag-batch --ids 1,2,3 [--add <t;t,...>] [--remove <t;t,...>] [--project <p>] [--dry-run]\n`);
    process.exit(64);
  }
}

function main(rawArgs: string[]): Promise<number> {
  const args = parseArgs2(rawArgs);
  return cmdTagBatch(args).then(
    (result) => {
      if (args.dryRun) (result as BatchResult).dry_run = true;
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return result.failed.length === 0 ? 0 : 2;
    },
    (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`UNKNOWN: ${msg}\n`);
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: msg }) + "\n");
      return 3;
    },
  );
}

/** commander 注册：group=tfs；参数解析沿用同组手写约定。 */
export function registerTfsTagBatch(group: Command): void {
  group
    .command("tag-batch")
    .description("批量打标/摘标(封装 D1 逐项幂等回读;单项失败不中断;--dry-run 只读预演)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
