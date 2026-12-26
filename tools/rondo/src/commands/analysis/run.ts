/**
 * analysis run —— 分析阶段复合命令（轮次优化重构方案 §6.2 / 任务卡 D22）。
 *
 *   rondo analysis run --issue <key> --facts <file> --workspace-id <id>
 *     --openspec-root <path> [--registry-config <repo-registry.json>]
 *     [--multica <cli>] [--root-repo <path>] [--summary-parent <评论ID>]
 *     [--summary <file> | --no-summary] [--dry-run] [--verbose]
 *
 * 配置缺省走固定候选自动发现（.claude/skills/{engineering,delivery,analysis}/config/repo-registry.json）。
 *
 * `--summary-parent`：comment-triggered Run 的摘要回复父评论（平台每轮提示的 `--parent`），
 * 与 `delivery finalize --summary-parent` 同规；未传=顶层评论；与 `--no-summary` 互斥（exit 64）。
 *
 * 内部（全部复用既有叶子命令，语义不变）：
 *   stage → Gate（validate，结果落 Change 的 logs/analysis-gate-result.json）
 *   →（Gate PASS 才）complete →（可选）发布分析摘要评论。
 *
 * 关键确定性衔接：validate 以 `--out` 落 Gate 结果文件；complete 需要 facts 带
 * `gate.result=PASS` 与 `gate.reasons_ref`。复合命令在临时 facts 副本上补该段，
 * 不改动调用方传入的 facts 文件（stage 仍只接受 draft 形态）。
 *
 * 退出码：0 PASS / 2 FAIL（Gate/收口/摘要明确失败）/ 3 UNKNOWN / 64 用法错误。
 */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { parseFlags, runChain, type ChainOutcome, type ChainStep, type StepResult } from "../../cli/chain.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { resolveRepoRegistryConfig } from "../../clients/config-discovery.js";
import { MulticaClient } from "../../clients/multica.js";
import { buildAnalysisSummary } from "./summary.js";
import { hasBotState, shadowNoopPayload, shadowNoopReason } from "./guard.js";
import { helpText, wantsHelp } from "./contract.js";

const USAGE = helpText("analysis run");

function gateReasonsRef(changeRef: string): string {
  return `openspec/changes/${changeRef}/logs/analysis-gate-result.json`;
}

/** 在 facts 副本上补 gate 段（complete 的确定性输入；不修改原文件）。 */
export function withGateFacts(
  facts: Record<string, unknown>,
  changeRef: string,
): Record<string, unknown> {
  return { ...facts, gate: { result: "PASS", reasons_ref: gateReasonsRef(changeRef) } };
}

function readJsonObject(path: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (exc) {
    throw new UnknownError(`无法读取 facts 文件 ${path}: ${exc}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UnknownError(`facts 文件不是 JSON 对象: ${path}`);
  }
  return raw as Record<string, unknown>;
}

export function planAnalysisSteps(opts: {
  issue: string;
  facts: string;
  workspaceId: string;
  openspecRoot: string;
  registryConfig: string;
  changeRef: string;
  multica?: string;
  rootRepo?: string;
  gateFactsPath: string;
  dryRun: boolean;
}): ChainStep[] {
  const common = ["--issue", opts.issue, "--workspace-id", opts.workspaceId];
  const multica = opts.multica ? ["--multica", opts.multica] : [];
  const validateArgs = [
    "analysis", "validate", ...common,
    "--openspec-root", opts.openspecRoot,
    ...multica,
  ];
  if (!opts.dryRun) {
    // Gate 结果必须落 Change 内的固定路径，complete 据此核验证据快照。
    validateArgs.push("--out", gateReasonsRef(opts.changeRef));
  } else {
    // dry-run 不写 draft metadata：以只读投影预览 Gate（零写入，避免必然假 FAIL）。
    validateArgs.push("--preview-facts", opts.facts);
  }
  const completeArgs = [
    "analysis", "complete", ...common,
    "--facts", opts.gateFactsPath,
    "--registry-config", opts.registryConfig,
    ...multica,
  ];
  if (opts.rootRepo) completeArgs.push("--root-repo", opts.rootRepo);
  return [
    {
      name: "stage",
      args: ["analysis", "stage", ...common, "--facts", opts.facts, ...multica],
      write: true,
      counts: ["metadata_keys"],
    },
    {
      name: "validate",
      args: validateArgs,
      dependsOn: ["stage"],
      exposeDataOnFail: true,
      counts: ["checks"],
    },
    {
      name: "complete",
      args: completeArgs,
      dependsOn: ["validate"],
      write: true,
      counts: ["metadata_keys"],
    },
  ];
}

export interface SummaryCommentClient {
  addCommentContent(issue: string, content: string, opts?: { parent?: string }): string;
}

/** 校验 `--summary-parent` 与 `--no-summary` 组合（fail-fast、零副作用；非法返回 exit 64）。 */
export function parseSummaryParentArg(
  values: Record<string, string | undefined>,
  flags: Set<string>,
  noSummary: boolean,
): { ok: true; parent?: string } | { ok: false; message: string } {
  const raw = values["summary-parent"];
  if (raw === undefined && !flags.has("summary-parent")) return { ok: true };
  const parent = (raw ?? "").trim();
  if (!parent) return { ok: false, message: "--summary-parent 需要非空评论 ID" };
  if (noSummary) return { ok: false, message: "--summary-parent 与 --no-summary 不能同时使用" };
  return { ok: true, parent };
}

export async function publishSummary(
  registryConfig: string,
  issue: string,
  facts: Record<string, unknown>,
  summaryFile: string | undefined,
  summaryParent?: string,
  clientFactory?: (runtime: BaseRegistryConfig["runtime"]) => SummaryCommentClient,
): Promise<{ status: "PASS" | "FAIL" | "UNKNOWN"; detail?: string; data?: unknown }> {
  try {
    const cfg = loadConfig<BaseRegistryConfig>(registryConfig, { requireRegistry: false });
    const content = summaryFile
      ? readFileSync(summaryFile, "utf8")
      : buildAnalysisSummary(facts);
    const client = clientFactory ? clientFactory(cfg.runtime) : new MulticaClient(cfg.runtime);
    const id = client.addCommentContent(
      issue,
      content,
      summaryParent ? { parent: summaryParent } : undefined,
    );
    return { status: "PASS", detail: `comment_id=${id}` };
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    return exc instanceof UnknownError
      ? { status: "UNKNOWN", detail: message }
      : { status: "FAIL", detail: message };
  }
}

export async function main(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(USAGE);
    return 0;
  }
  const { values, flags } = parseFlags(argv);
  const issue = values.issue;
  const factsPath = values.facts;
  const workspaceId = values["workspace-id"];
  const openspecRoot = values["openspec-root"];
  const registryConfigRaw = values["registry-config"];
  if (!issue || !factsPath || !workspaceId || !openspecRoot) {
    process.stderr.write(USAGE);
    return 64;
  }
  if (flags.has("registry-config") && !registryConfigRaw?.trim()) {
    process.stderr.write(USAGE);
    return 64;
  }
  if (values.summary && !existsSync(values.summary)) {
    process.stderr.write(`--summary 文件不存在: ${values.summary}\n`);
    return 64;
  }
  const dryRun = flags.has("dry-run");
  const verbose = flags.has("verbose");
  const noSummary = flags.has("no-summary");
  const summaryFile = values.summary;
  const summaryParentArg = parseSummaryParentArg(values, flags, noSummary);
  if (!summaryParentArg.ok) {
    process.stderr.write(`${summaryParentArg.message}\n${USAGE}`);
    return 64;
  }
  const summaryParent = summaryParentArg.parent;
  const resolvedConfig = resolveRepoRegistryConfig(registryConfigRaw);
  if (!resolvedConfig.ok || !resolvedConfig.cfg || !resolvedConfig.configPath) {
    process.stdout.write(JSON.stringify({
      result: "FAIL",
      issue,
      code: resolvedConfig.code ?? "config_missing",
      reason: resolvedConfig.reason ?? "配置不可用",
      config_source: resolvedConfig.source,
      ...(resolvedConfig.configPath ? { config_path: resolvedConfig.configPath } : {}),
      ...(resolvedConfig.probes ? { probes: resolvedConfig.probes.slice(0, 8) } : {}),
    }, null, 2) + "\n");
    return 2;
  }
  const registryConfig = resolvedConfig.configPath;
  const configSource = resolvedConfig.source;

  // 影子闸先于 facts 读取、临时文件与 stage/Gate/complete：即使模型误把评论触发
  // 路由到正式分析，也只能得到 PASS noop，不能产生任何后续写入。
  let shadowMeta: Record<string, unknown>;
  try {
    const runtime: BaseRegistryConfig["runtime"] = {
      ...(resolvedConfig.cfg.runtime ?? {}),
      multica_cli: values.multica ?? resolvedConfig.cfg.runtime.multica_cli ?? "multica",
      workspace_id: workspaceId,
      multica_profile: values.profile ?? resolvedConfig.cfg.runtime.multica_profile,
    };
    const client = new MulticaClient(runtime);
    const currentIssue = client.getIssue(issue) as unknown as Record<string, unknown>;
    shadowMeta = client.listMetadata(String(currentIssue.id)) as Record<string, unknown>;
  } catch (exc) {
    const reason = exc instanceof Error ? exc.message : String(exc);
    process.stdout.write(JSON.stringify({ result: "UNKNOWN", issue, reason }, null, 2) + "\n");
    process.stderr.write(`UNKNOWN: ${reason}\n`);
    return 3;
  }
  if (hasBotState(shadowMeta)) {
    const reason = shadowNoopReason(shadowMeta);
    process.stdout.write(JSON.stringify(shadowNoopPayload(issue, shadowMeta, {
      dry_run: dryRun,
      changed: false,
      config_path: registryConfig,
      config_source: configSource,
      steps: { shadow: { status: "NOOP", detail: reason } },
      failed: [],
      unknown: [],
    }), null, 2) + "\n");
    return 0;
  }

  let draft: Record<string, unknown>;
  try {
    draft = readJsonObject(factsPath);
  } catch (exc) {
    process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: (exc as Error).message }, null, 2) + "\n");
    return 3;
  }
  const changeRef = typeof draft.change_ref === "string" ? draft.change_ref : "";
  if (!changeRef) {
    process.stdout.write(JSON.stringify({ result: "FAIL", reason: "facts 缺少 change_ref" }, null, 2) + "\n");
    return 2;
  }

  const gateFactsPath = join(tmpdir(), `rondo-analysis-facts-${process.pid}-${Date.now()}.json`);
  let outcome: ChainOutcome;
  try {
    if (!dryRun) {
      writeFileSync(gateFactsPath, JSON.stringify(withGateFacts(draft, changeRef), null, 2), "utf8");
    }
    const steps = planAnalysisSteps({
      issue,
      facts: factsPath,
      workspaceId,
      openspecRoot,
      registryConfig,
      changeRef,
      multica: values.multica,
      rootRepo: values["root-repo"],
      gateFactsPath,
      dryRun,
    });
    outcome = runChain(steps, { dryRun, verbose });
  } finally {
    if (existsSync(gateFactsPath)) {
      try { unlinkSync(gateFactsPath); } catch { /* 临时文件清理失败不影响结果 */ }
    }
  }

  // 摘要：complete PASS 且未禁用时发布；dry-run 零写入。
  const summaryStep: StepResult = dryRun
    ? { status: "SKIPPED", detail: "dry-run：零写入" }
    : noSummary
      ? { status: "SKIPPED", detail: "--no-summary" }
      : outcome.steps.complete?.status === "PASS"
        ? await publishSummary(registryConfig, issue, draft, summaryFile, summaryParent)
        : { status: "SKIPPED", detail: "complete 未 PASS，不发布摘要" };
  const steps = { ...outcome.steps, summary: summaryStep };

  let result = outcome.result;
  const failed = [...outcome.failed];
  const unknown = [...outcome.unknown];
  if (summaryStep.status === "FAIL") {
    failed.push("summary");
    result = "FAIL";
  } else if (summaryStep.status === "UNKNOWN" && result === "PASS") {
    unknown.push("summary");
    result = "UNKNOWN";
  }

  const payload = {
    result,
    issue,
    change_ref: changeRef,
    dry_run: dryRun,
    changed: outcome.changed || summaryStep.status === "PASS",
    config_path: registryConfig,
    config_source: configSource,
    steps,
    failed,
    unknown,
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  if (failed.length > 0) process.stderr.write(`FAIL: ${failed.join(", ")}\n`);
  if (result === "UNKNOWN") process.stderr.write(`UNKNOWN: ${unknown.join(", ")}\n`);
  return result === "FAIL" ? 2 : result === "UNKNOWN" ? 3 : 0;
}

/** commander 注册：group=analysis。 */
export function registerAnalysisRun(group: Command): void {
  group
    .command("run")
    .description("分析阶段单入口（stage → Gate → complete → 摘要；Gate FAIL 返回 checks 明细）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
