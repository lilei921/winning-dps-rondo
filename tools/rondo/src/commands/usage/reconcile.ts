/**
 * usage reconcile — 既有 Run 导出与本地 pi-session 的离线只读对账。
 *
 * 不调用平台、不启动模型、不写工作区；stdout 仅输出脱敏 JSON。
 * 退出码：0 PASS / 2 MISMATCH 或 INVALID / 3 UNKNOWN 或 UNAVAILABLE / 64 用法错误。
 */

import { Command } from "commander";
import { ExitSignal, emitJson, logLine, markLeafExecuted } from "../../cli/output.js";
import {
  UsageInputError,
  reconcileUsageFiles,
  type Reconciliation,
  type UsageReconciliationBatch,
} from "../../usage/pi-session.js";

interface CliArgs {
  runsPath: string;
  sessionMapPath: string;
  runId?: string;
  includeCalls: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let runsPath = "";
  let sessionMapPath = "";
  let runId: string | undefined;
  let includeCalls = false;
  let output = "json";
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (seen.has(arg)) {
      logLine(`参数重复: ${arg}`);
      throw new ExitSignal(64);
    }
    seen.add(arg);
    if (arg === "--events") {
      includeCalls = true;
      continue;
    }
    if (!["--runs", "--session-map", "--run-id", "--output"].includes(arg)) {
      logLine(`无法识别的参数: ${arg}`);
      throw new ExitSignal(64);
    }
    const value = argv[++i];
    if (!value || value.startsWith("--")) {
      logLine(`参数缺少值: ${arg}`);
      throw new ExitSignal(64);
    }
    if (arg === "--runs") runsPath = value;
    else if (arg === "--session-map") sessionMapPath = value;
    else if (arg === "--run-id") runId = value;
    else output = value;
  }
  if (!runsPath || !sessionMapPath || output !== "json") {
    logLine("用法: rondo usage reconcile --runs <exported-runs.json> --session-map <map.json> [--run-id <id>] [--events] [--output json]");
    throw new ExitSignal(64);
  }
  return { runsPath, sessionMapPath, runId, includeCalls };
}

export function reconciliationExitCode(result: Reconciliation): number {
  if (result === "PASS") return 0;
  if (result === "MISMATCH" || result === "INVALID") return 2;
  return 3;
}

function inputErrorBatch(exc: UsageInputError): UsageReconciliationBatch & { coverage_warnings: string[] } {
  return {
    schema_version: "usage-reconciliation/v1",
    result: exc.result,
    run_count: 0,
    call_count: 0,
    zero_usage_call_count: 0,
    runs: [],
    coverage_warnings: [exc.reason],
  };
}

export async function runUsageReconcile(argv: string[]): Promise<never> {
  const args = parseArgs(argv);
  let batch: UsageReconciliationBatch & { coverage_warnings?: string[] };
  try {
    batch = await reconcileUsageFiles(args);
  } catch (exc) {
    if (exc instanceof UsageInputError) batch = inputErrorBatch(exc);
    else throw exc;
  }
  emitJson(batch, reconciliationExitCode(batch.result));
}

export function registerUsageReconcile(group: Command): void {
  group
    .command("reconcile")
    .description("既有 Run 与本地 session 的离线 usage 对账（只读）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      return runUsageReconcile(cmd.args);
    });
}
