import { Command } from "commander";

import { resolveRepoRegistryConfig, skillLayoutFields } from "../../clients/config-discovery.js";
import type { BaseRegistryConfig } from "../../clients/config.js";
import { MulticaClient, type IssueRecord } from "../../clients/multica.js";
import { readRunHealth } from "../../clients/run-health.js";
import { resolveRuntimePaths } from "../../clients/runtime-paths.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { isDirectBugDelivery } from "../bug/finalize-facts.js";
import { planDeliveryNext } from "../delivery/next.js";
import { resolveChangeDir } from "../delivery/finalize.js";
import { projectRecovery } from "../delivery/recovery-projection.js";

export const ISSUE_STATUS_SCHEMA_VERSION = "issue-status/v1";

export const ISSUE_STATUS_HELP = `用法: rondo issue status --issue <KEY> [--config <repo-registry.json>] [--compact|--summary] [--help]

只读输出 Issue/Owner、planner 下一动作、pending Facts（blocked_by）、Candidate/PR/TFS/Evidence、
active Run 健康观察与恢复信息。复用 delivery next 的 planDeliveryNext，不执行其动作。
当前实时 heartbeat/recent terminal/messages 未接入：active health=UNKNOWN，recent_terminal_runs=null，
messages/last_tool_result=unsupported；可选来源读取失败才标记 partial。
退出码 0 查询完成（可选来源失败时 partial=true）/ 2 配置错误 / 3 Issue 或 planner 事实 UNKNOWN / 64 用法错误。
`;

interface StatusConfig extends BaseRegistryConfig {
  registry?: Record<string, { repo_path?: string; repo_type?: string; validation?: unknown }>;
}

function writeOut(payload: Record<string, unknown>, code: number): number {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  return code;
}

export function compactIssueStatusPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const recovery = payload.recovery as Record<string, unknown> | undefined;
  return {
    ...payload,
    recovery: recovery ? { last_successful_stage: recovery.last_successful_stage } : undefined,
    compact: true,
  };
}

function main(argv: string[]): number {
  const startedAt = Date.now();
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(ISSUE_STATUS_HELP);
    return 0;
  }
  let configRaw = "";
  let configSeen = false;
  let issueArg = "";
  let compact = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config") { configSeen = true; configRaw = argv[++i] ?? ""; continue; }
    if (arg === "--issue") { issueArg = argv[++i] ?? ""; continue; }
    if (arg === "--compact" || arg === "--summary") { compact = true; continue; }
    process.stderr.write(`未知参数: ${arg}\n${ISSUE_STATUS_HELP}`);
    return 64;
  }
  if (!issueArg.trim() || (configSeen && !configRaw.trim())) {
    process.stderr.write(ISSUE_STATUS_HELP);
    return 64;
  }

  const resolved = resolveRepoRegistryConfig(configRaw || undefined);
  if (!resolved.ok || !resolved.cfg || !resolved.configPath) {
    return writeOut({
      result: "FAIL",
      schema_version: ISSUE_STATUS_SCHEMA_VERSION,
      issue: issueArg,
      code: resolved.code ?? "config_missing",
      reason: resolved.reason ?? "配置不可用",
      config_source: resolved.source,
      duration_ms: Date.now() - startedAt,
    }, 2);
  }

  const cfg = resolved.cfg as StatusConfig;
  const client = new MulticaClient(cfg.runtime);
  let issue: IssueRecord;
  try {
    issue = client.getIssue(issueArg);
  } catch {
    return writeOut({
      result: "UNKNOWN",
      schema_version: ISSUE_STATUS_SCHEMA_VERSION,
      issue: issueArg,
      read_only: true,
      sources: { issue: { status: "unavailable" } },
      reason: "主 Issue 读取失败；请检查 Multica 配置与只读来源",
      duration_ms: Date.now() - startedAt,
    }, 3);
  }

  const issueKey = issue.identifier ?? issueArg;
  const metadata = issue.metadata ?? {};
  const base = {
    schema_version: ISSUE_STATUS_SCHEMA_VERSION,
    issue: issueKey,
    issue_id: issue.id,
    read_only: true,
    status: issue.status ?? null,
    owner: {
      assignee_id: issue.assignee_id ?? null,
      assignee_type: issue.assignee_type ?? null,
    },
    config_path: resolved.configPath,
    config_source: resolved.source,
    ...skillLayoutFields(resolved.configPath, "delivery"),
  };

  let plan: ReturnType<typeof planDeliveryNext>;
  try {
    plan = planDeliveryNext({
      issueKey,
      status: String(issue.status ?? ""),
      metadata,
      configPath: resolved.configPath,
    });
  } catch (exc) {
    return writeOut({
      result: "UNKNOWN",
      ...base,
      sources: { issue: { status: "available" } },
      reason: exc instanceof Error ? exc.message : String(exc),
      duration_ms: Date.now() - startedAt,
    }, 3);
  }

  const registry = cfg.registry ?? {};
  let rootRepo: string | null = null;
  let changeDir: string | null = null;
  const changeRef = metadata["analysis.change_ref"] ?? null;
  if (!isDirectBugDelivery(metadata)) {
    try {
      const paths = resolveRuntimePaths(cfg, { issue: { project_id: issue.project_id }, need: ["openspec"] });
      rootRepo = paths.rootRepo;
      if (changeRef) changeDir = resolveChangeDir(paths, changeRef).dir;
    } catch {
      // 本地恢复上下文是可选来源；Issue/planner 主事实仍可查询。
    }
  }
  const recovery = projectRecovery({
    metadata,
    issueStatus: issue.status,
    registry,
    rootRepo,
    changeDir,
    changeRef,
    issueKey,
    configPath: resolved.configPath,
  });
  const health = readRunHealth(client, issue.id);
  const { sources: healthSources, ...healthFacts } = health;
  const payload: Record<string, unknown> = {
    result: "PASS",
    ...base,
    ...plan,
    recovery,
    run_health: healthFacts,
    sources: {
      issue: { status: "available" },
      ...healthSources,
    },
    last_tool_result: {
      status: "unsupported",
      reason: "当前实时适配器未接入 live run-message reader；Run.result 不冒充最后工具结果",
    },
    partial: health.partial,
    duration_ms: Date.now() - startedAt,
  };
  return writeOut(compact ? compactIssueStatusPayload(payload) : payload, 0);
}

export function registerIssueStatus(group: Command): void {
  group
    .command("status")
    .description("Issue/Facts/active Run 的确定性只读状态查询")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
