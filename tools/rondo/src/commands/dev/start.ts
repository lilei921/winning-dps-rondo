/**
 * dev start —— 开发开工复合命令（轮次优化重构方案 §6.2 / 任务卡 D23；BE-1 韧性/可观测性）。
 *
 *   rondo dev start [--config <repo-registry>] --issue <key> --task-refs <a,b> --engineer-id <id>
 *     [--change-ref <ref>] [--dry-run] [--verbose] [--help]
 *
 * 配置缺省走固定候选自动发现（.claude/skills/{engineering,delivery,analysis}/config/repo-registry.json）。
 *
 * 内部：check-dispatch（派发事实开工预检）→（bot 工作区）claim-check（持有确认）。
 * 两者均为只读，无写入副作用；输出 steps[].duration_ms / retries、总 duration_ms、
 * 绝对路径解析结果 root_repo 与缺失根仓时的 next_command。
 *
 * 平台只读 issue get 使用有界重试/超时（ISSUE_READ_LIMITS），首次读取的 Issue 事实在本命令内复用
 * （不重复 loadConfig / getIssue）。
 *
 * 分支准备（--prepare-branches）按方案 §13#2 暂不开放：涉及 git 状态与 worktree 选择，
 * P2b 单独评审。显式传入即用法错误 64，避免静默忽略。
 *
 * 退出码：0 PASS / 2 FAIL（派发不可用 / 持有失败 / 输入配置缺失）/ 3 UNKNOWN / 64 用法错误。
 */

import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { parseFlags, runChain, exitOf, type ChainStep } from "../../cli/chain.js";
import { type BaseRegistryConfig } from "../../clients/config.js";
import { resolveRepoRegistryConfig } from "../../clients/config-discovery.js";
import { MulticaClient, type IssueRecord } from "../../clients/multica.js";
import {
  resolveRuntimePaths,
  rootRepoErrorFields,
  type RuntimePaths,
} from "../../clients/runtime-paths.js";
import { devHelp, wantsHelp } from "./contract.js";

const USAGE =
  "用法: rondo dev start [--config <repo-registry.json>] --issue <key> --task-refs <a,b> --engineer-id <id>\n" +
  "  [--change-ref <ref>] [--dry-run] [--verbose] [--help]\n" +
  "内部只读执行 check-dispatch →（bot）claim-check；输出 steps[].duration_ms / retries、\n" +
  "root_repo 解析（缺失时 code=missing_root_repo + next_command）；配置缺省自动发现，输出 config_path/config_source。\n" +
  "退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n";

/** 平台只读 issue get 的有界参数（BE-1）：最多 2 次重试、短退避、单次 12s 超时。 */
export const ISSUE_READ_LIMITS = { retries: 2, retryDelayMs: 500, timeoutMs: 12_000 } as const;

interface StartConfig extends BaseRegistryConfig {
  sync?: { service_account?: string };
}

function isBotConfig(cfg: StartConfig): boolean {
  return typeof cfg.sync?.service_account === "string" && cfg.sync.service_account.trim() !== "";
}

function writeOutput(payload: Record<string, unknown>, exitCode: number): number {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  return exitCode;
}

function resolveRootInfo(cfg: StartConfig, issue: IssueRecord | null): Record<string, unknown> {
  try {
    const paths: RuntimePaths = resolveRuntimePaths(cfg, {
      issue: issue ? { project_id: issue.project_id } : undefined,
      need: [],
    });
    return { ok: true, source: paths.source, root_repo: paths.rootRepo, openspec_root: paths.openspecRoot };
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    return { ok: false, ...rootRepoErrorFields(exc), reason: message };
  }
}

async function main(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(devHelp("dev start"));
    return 0;
  }
  const startedAt = Date.now();
  const { values, flags } = parseFlags(argv);
  const config = values.config;
  const issue = values.issue;
  const taskRefs = values["task-refs"];
  const engineerId = values["engineer-id"];
  if (!issue || !taskRefs || !engineerId) {
    process.stderr.write(USAGE);
    return 64;
  }
  if (flags.has("config") && !config?.trim()) {
    process.stderr.write("--config 缺少路径值\n" + USAGE);
    return 64;
  }
  if (flags.has("prepare-branches")) {
    process.stderr.write("--prepare-branches 未开放（方案 §13#2：分支准备属 P2b，单独评审后再启用）\n");
    return 64;
  }
  const dryRun = flags.has("dry-run");
  const verbose = flags.has("verbose");

  // DL-3：入口路径绝对化，内部一致使用同一解析结果；配置显式优先、缺省自动发现。
  const resolvedConfig = resolveRepoRegistryConfig(config);
  if (!resolvedConfig.ok || !resolvedConfig.cfg || !resolvedConfig.configPath) {
    const reason = resolvedConfig.reason ?? "配置不可用";
    process.stderr.write(`FAIL: ${reason}\n`);
    return writeOutput({
      result: "FAIL", issue, code: resolvedConfig.code ?? "config_missing", reasons: [reason],
      config_source: resolvedConfig.source,
      ...(resolvedConfig.configPath ? { config_path: resolvedConfig.configPath } : {}),
      ...(resolvedConfig.probes ? { probes: resolvedConfig.probes.slice(0, 8) } : {}),
      duration_ms: Date.now() - startedAt,
    }, 2);
  }
  const configAbs = resolvedConfig.configPath;
  const configSource = resolvedConfig.source;
  const cfg = resolvedConfig.cfg as StartConfig;

  const bot = isBotConfig(cfg);
  let issueRecord: IssueRecord | null = null;
  let tfsId: string | null = null;
  try {
    if (bot) {
      issueRecord = new MulticaClient(cfg.runtime).getIssue(issue, ISSUE_READ_LIMITS);
      const id = issueRecord.metadata?.["tfs.id"];
      tfsId = typeof id === "string" && id.trim() !== "" ? id.trim() : null;
    }
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    const payload = {
      result: "UNKNOWN",
      issue,
      code: "issue_read",
      reason: message,
      config_path: configAbs,
      side_effects: { written: false, note: "Issue 读取阶段未执行任何写操作" },
      duration_ms: Date.now() - startedAt,
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    process.stderr.write(`UNKNOWN: ${message}\n`);
    return 3;
  }

  const rootInfo = resolveRootInfo(cfg, issueRecord);

  const dispatchArgs = ["dev", "check-dispatch", "--config", configAbs, "--issue", issue, "--task-refs", taskRefs];
  if (values["change-ref"]) dispatchArgs.push("--change-ref", values["change-ref"]);
  dispatchArgs.push("--engineer-id", engineerId);

  const steps: ChainStep[] = [
    { name: "check_dispatch", args: dispatchArgs, counts: ["dispatches"] },
  ];
  if (!bot) {
    steps.push({
      name: "claim_check",
      args: [],
      skipReason: "人工作区（无 sync.service_account），持有确认不适用",
    });
  } else if (!tfsId) {
    steps.push({
      name: "claim_check",
      args: [],
      skipReason: "Issue 无 tfs.id（原生 Issue），无 TFS 持有事实可核",
    });
  } else {
    steps.push({
      name: "claim_check",
      args: ["tfs", "claim-check", "--id", tfsId],
      dependsOn: ["check_dispatch"],
      exposeDataOnFail: true,
      counts: ["tags"],
    });
  }

  const outcome = runChain(steps, { dryRun, verbose });
  const executed = Object.entries(outcome.steps)
    .filter(([, step]) => step.status !== "SKIPPED")
    .map(([name]) => name);
  const payload = {
    result: outcome.result,
    issue,
    role: bot ? "bot" : "human",
    dry_run: dryRun,
    changed: outcome.changed,
    steps: outcome.steps,
    failed: outcome.failed,
    unknown: outcome.unknown,
    duration_ms: Date.now() - startedAt,
    side_effects: {
      written: false,
      steps_executed: executed,
      note: "check_dispatch / claim_check 均为只读检查，无元数据/状态写入",
    },
    config_path: configAbs,
    config_source: configSource,
    ...rootInfo,
    ...(rootInfo.next_command ? { next_command: rootInfo.next_command } : {}),
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  if (outcome.failed.length > 0) process.stderr.write(`FAIL: ${outcome.failed.join(", ")}\n`);
  if (outcome.result === "UNKNOWN") process.stderr.write(`UNKNOWN: ${outcome.unknown.join(", ")}\n`);
  return exitOf(outcome);
}

/** commander 注册：group=dev。 */
export function registerDevStart(group: Command): void {
  group
    .command("start")
    .description("开发开工单入口（check-dispatch → bot 区 claim-check；--prepare-branches 未开放）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
