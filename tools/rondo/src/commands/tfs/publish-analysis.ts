/**
 * publish-analysis.ts — D15 高层原语（方案 §10-D15-次选，2026-11-30 定稿）。
 *
 *   rondo tfs publish-analysis --id <tfs-id> --facts <json>
 *        [--config <sync-config>] [--service-account <s>]
 *        [--field Winning.Demand.Analysis] [--dry-run] [--project <p>]
 *
 * 行为：
 * - facts 六字段结论 → 强制 bot 标识块（标识缺失绝不写）；
 * - 需求类型且字段在位 → 字段模式：块外逐字节不动、同 source+同 hash 幂等、
 *   同 source 异 hash（人工编辑/旧版产物）→ UNKNOWN 停手、异 source 仅替换块区间；
 * - 字段不存在（Bug 等）→ 评论模式：同一标识块落 System.History，updates API 增量判重；
 * - **P4 实证：该端点无 ETag/条件写**（伪 If-Match 仍 200）→ 写后立即回读校验；
 *   字段模式不一致时重读重算一次，二次不一致 → UNKNOWN [write-mismatch]。
 *
 * 退出码：0 成功（含 noop）/ 2 facts 非法或字段/工作项不可用 / 3 UNKNOWN / 64 用法错误。
 * 输出：stdout 仅一个 JSON 对象；日志走 stderr。
 */

import * as fs from "node:fs";
import { Command } from "commander";
import { UnknownError as CliUnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import {
  TfsClient,
  FailError as TfsFailError,
  UnknownError as TfsUnknownError,
} from "../../tfs/client.js";
import { getWorkItemR, getWorkItemUpdates, patchWorkItem } from "../../tfs/api/workitem.js";
import {
  ANALYSIS_START,
  analysisTextHash,
  buildAnalysisBlock,
  conclusionViolations,
  DEFAULT_ANALYSIS_FIELD,
  parseAnalysisBlock,
  parseAnalysisFacts,
  planAnalysisBlockWrite,
  type AnalysisFacts,
  type BuiltAnalysisBlock,
} from "../../tfs/analysis-block.js";
import { loadConfig } from "./reconcile-workitem.js";

export interface PublishAnalysisCoreOpts {
  id: number;
  config?: string;
  serviceAccount?: string;
  field?: string;
  dryRun?: boolean;
  project?: string;
}

export interface PublishAnalysisOpts extends PublishAnalysisCoreOpts {
  factsFile: string;
}

function readFacts(opts: PublishAnalysisOpts): AnalysisFacts {
  let raw: string;
  try {
    raw = fs.readFileSync(opts.factsFile, "utf-8");
  } catch (e) {
    throw new TfsFailError(JSON.stringify({ id: opts.id, changed: false, reason: "facts_read_failed", detail: (e as Error).message }));
  }
  let parsed;
  try {
    parsed = parseAnalysisFacts(raw);
  } catch (e) {
    throw new TfsFailError(JSON.stringify({ id: opts.id, changed: false, reason: "invalid_facts", detail: (e as Error).message }));
  }
  let configSa: string | undefined;
  if (opts.config) {
    try {
      configSa = loadConfig(opts.config).sync?.service_account;
    } catch (e) {
      throw new TfsUnknownError(`读取 --config 失败: ${(e as Error).message}`);
    }
  }
  const serviceAccount = (opts.serviceAccount ?? parsed.serviceAccount ?? configSa ?? "").trim();
  if (!serviceAccount) {
    throw new TfsFailError(
      JSON.stringify({ id: opts.id, changed: false, reason: "service_account_missing", detail: "标识块强制项：需要 facts.serviceAccount / --service-account / --config 的 sync.service_account 任一" }),
    );
  }
  return { ...parsed, serviceAccount };
}

export async function cmdPublishAnalysis(opts: PublishAnalysisOpts): Promise<Record<string, unknown>> {
  return cmdPublishAnalysisWithFacts(readFacts(opts), opts);
}

/**
 * 内存入参接缝（审批桥等进程内调用方直接传入已解析 facts，避免落临时文件）；
 * CLI 仍走 cmdPublishAnalysis（文件读取 + 严格 parseAnalysisFacts）。
 * 软契约调用方的 conclusion 已由 normalizeConclusion 归一为六字段字符串。
 */
export async function cmdPublishAnalysisWithFacts(
  facts: AnalysisFacts,
  opts: PublishAnalysisCoreOpts,
): Promise<Record<string, unknown>> {
  const serviceAccount = (opts.serviceAccount ?? facts.serviceAccount ?? "").trim();
  if (!serviceAccount) {
    throw new TfsFailError(
      JSON.stringify({ id: opts.id, changed: false, reason: "service_account_missing", detail: "标识块强制项：需要 facts.serviceAccount / --service-account / --config 的 sync.service_account 任一" }),
    );
  }
  const violations = conclusionViolations(facts.conclusion);
  if (!facts.source?.repo?.trim() || !facts.source?.commit?.trim() || violations.length > 0) {
    throw new TfsFailError(
      JSON.stringify({ id: opts.id, changed: false, reason: "invalid_facts", detail: violations.length > 0 ? violations.join("; ") : "source.repo / source.commit 不能为空" }),
    );
  }
  const resolved: AnalysisFacts = { ...facts, serviceAccount };
  const field = opts.field || DEFAULT_ANALYSIS_FIELD;
  if (!/^[A-Za-z0-9_.]+$/.test(field)) {
    throw new TfsFailError(JSON.stringify({ id: opts.id, changed: false, reason: "invalid_field", detail: `字段引用名非法: ${field}` }));
  }
  const block = buildAnalysisBlock(resolved, { id: opts.id });
  const client = new TfsClient();

  const base = {
    id: opts.id,
    hash: block.hash,
    source: block.source,
    blockChars: block.chars,
    truncated: block.truncated,
  };

  const wi = await getWorkItemR(client, opts.id, null, "All", opts.project);
  if (!wi?.id) throw new TfsFailError(`工作项 ${opts.id} 不存在`);

  const current = wi.fields?.[field];
  if (typeof current !== "string") {
    return publishComment(client, opts, block, base);
  }

  let wrote = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const fresh = attempt === 0 ? wi : await getWorkItemR(client, opts.id, null, "All", opts.project);
    const value = fresh?.fields?.[field];
    if (typeof value !== "string") {
      // 字段在重读间隙被移除（模板变更/人工操作）——不猜，交人工
      throw new TfsUnknownError(`[field-disappeared] 工作项 ${opts.id} 字段 ${field} 在读取间隙消失`);
    }
    const plan = planAnalysisBlockWrite(value, block);
    if (plan.action === "noop") {
      return { ...base, mode: "field", field, changed: wrote, action: "noop" };
    }
    if (plan.action === "conflict") {
      throw new TfsUnknownError(`[analysis-block-conflict] ${plan.reason}`);
    }
    if (opts.dryRun) {
      return { ...base, mode: "field", field, dryRun: true, changed: false, wouldChange: true, action: plan.action };
    }

    await patchWorkItem(client, opts.id, [{ op: "add", path: `/fields/${field}`, value: plan.next }]);
    wrote = true;
    const post = await getWorkItemR(client, opts.id, [field], null, opts.project);
    const now = post?.fields?.[field];
    if (now === plan.next) {
      return { ...base, mode: "field", field, changed: true, action: plan.action };
    }
    console.error(
      `[rondo] publish-analysis 写后回读不一致（rev=${post?.fields?.["System.Rev"] ?? "?"}），重读重算一次`,
    );
  }

  throw new TfsUnknownError(
    `[write-mismatch] 工作项 ${opts.id} 字段 ${field} 两次写入后回读均不一致——不重试，交人工核对（人工并发编辑或服务端改写）`,
  );
}

async function publishComment(
  client: TfsClient,
  opts: PublishAnalysisCoreOpts,
  block: BuiltAnalysisBlock,
  base: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const updates = await getWorkItemUpdates(client, opts.id);
  // 去重双通道：① 新算法令牌精确命中（sha256t）；② 跨算法兜底——历史评论里的存量 sha256:
  // 字节级块按文本级哈希复算比对（算法切换后同结论重发不产生重复评论）。
  const hashToken = `sha256t:${block.hash}`;
  const newTextHash = analysisTextHash(block.source, block.inner);
  const dup = updates.find((u) => {
    const h = u.historyNew ?? "";
    if (h.includes(hashToken)) return true;
    if (!h.includes(ANALYSIS_START)) return false;
    const p = parseAnalysisBlock(h);
    return (
      p.kind === "ok" &&
      p.block.source === block.source &&
      p.block.hash !== null &&
      analysisTextHash(p.block.source, p.block.inner) === newTextHash
    );
  });
  if (dup) {
    return { ...base, mode: "comment", changed: false, commentRev: dup.rev };
  }
  if (opts.dryRun) {
    return { ...base, mode: "comment", dryRun: true, changed: false, wouldChange: true };
  }

  await patchWorkItem(client, opts.id, [{ op: "add", path: "/fields/System.History", value: block.html }]);
  const after = await getWorkItemUpdates(client, opts.id);
  const applied = after.find((u) => {
    const h = u.historyNew ?? "";
    return h.includes(block.marker);
  });
  if (!applied) {
    throw new TfsUnknownError(
      `[write-mismatch] 工作项 ${opts.id} 评论写入后 updates API 未见标识块——不重试，交人工核对`,
    );
  }
  return { ...base, mode: "comment", changed: true, commentRev: applied.rev };
}

// ---------------------------------------------------------------------------
// CLI 注册（沿用 release / approval-bridge 的 wrap 形态）
// ---------------------------------------------------------------------------

function getArg(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(`--${key}`);
  return i !== -1 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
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

export function registerTfsPublishAnalysis(group: Command): void {
  const usage =
    "用法: rondo tfs publish-analysis --id <tfs-id> --facts <json> [--config <sync-config>] [--service-account <s>] [--field <ref>] [--dry-run] [--project <p>]\n";
  group
    .command("publish-analysis")
    .description("D15:分析结论落 TFS(需求→Winning.Demand.Analysis 字段+强制 bot 标识块;无字段→评论兜底;幂等,写后回读)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(wrap(async (argv) => {
      const idRaw = getArg(argv, "id");
      const id = Number(idRaw);
      if (!idRaw || !Number.isInteger(id) || id <= 0) {
        process.stderr.write(usage);
        process.exit(64);
      }
      const facts = getArg(argv, "facts");
      if (!facts) {
        process.stderr.write(usage);
        process.exit(64);
      }
      return cmdPublishAnalysis({
        id,
        factsFile: facts,
        config: getArg(argv, "config"),
        serviceAccount: getArg(argv, "service-account"),
        field: getArg(argv, "field"),
        dryRun: argv.includes("--dry-run"),
        project: getArg(argv, "project"),
      });
    }));
}
