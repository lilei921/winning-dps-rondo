/**
 * bug deliver —— 独立 Bug 交付复合命令（轮次优化重构方案 §6.2 / 任务卡 D24）。
 *
 *   rondo bug deliver --config <repo-registry.json> --issue <KEY> --evidence <evidence.json>
 *     [--repos <json|file>] [--root-repo <path>] [--dry-run] [--verbose]
 *
 * 内部：逐仓 `bug prepare-pr`（Bug 完成检查 + pr_prep 落账）→ `pr materialize`
 * （内置 pr-request 送审，TFS PR 创建/幂等核对）。
 *
 * 恢复语义：
 *   - 已有 `current_pr` 且未提供 --repos 时跳过逐仓准备，materialize 幂等重跑；
 *   - 已有 `current_pr` 且提供 --repos 时，对同一 PR 的同仓同分支候选做受控刷新
 *     （prepare-pr --refresh-existing-pr；新证据伴随新提交，PR 身份与范围不变）；
 *   - `bug.required_repos` 已固定时，--repos 必须与其一致（范围扩大/收缩交 Human）；
 *   - 逐仓结果独立返回，任一仓准备失败 → materialize 因依赖 FAIL 而 SKIPPED。
 *
 * 退出码：0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。
 */

import { existsSync } from "node:fs";
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { parseFlags, runChain, exitOf, type ChainStep } from "../../cli/chain.js";
import { parseRepoSpecs, type RepoPrepSpec } from "../../cli/repo-spec.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { MulticaClient } from "../../clients/multica.js";

const USAGE =
  "用法: rondo bug deliver --config <repo-registry.json> --issue <KEY> --evidence <evidence.json>\n" +
  "  [--repos <json|file>] [--root-repo <path>] [--dry-run] [--verbose]\n";

function parseCurrentPr(md: Record<string, string> | undefined): unknown[] | null {
  const raw = md?.current_pr;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function main(argv: string[]): Promise<number> {
  const { values, flags } = parseFlags(argv);
  const config = values.config;
  const issue = values.issue;
  const evidence = values.evidence;
  if (!config || !issue || !evidence) {
    process.stderr.write(USAGE);
    return 64;
  }
  if (!existsSync(evidence)) {
    process.stderr.write(`--evidence 文件不存在: ${evidence}\n`);
    return 64;
  }
  let repos: RepoPrepSpec[] = [];
  if (values.repos) {
    try {
      repos = parseRepoSpecs(values.repos);
    } catch (exc) {
      process.stderr.write(`--repos 解析失败: ${(exc as Error).message}\n`);
      return 64;
    }
  }
  const dryRun = flags.has("dry-run");
  const verbose = flags.has("verbose");

  let currentPr: unknown[] | null;
  try {
    const cfg = loadConfig<BaseRegistryConfig>(config, { requireRegistry: false });
    const record = new MulticaClient(cfg.runtime).getIssue(issue);
    currentPr = parseCurrentPr(record.metadata);
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    process.stdout.write(JSON.stringify({ result: "UNKNOWN", issue, reason: message }, null, 2) + "\n");
    process.stderr.write(`UNKNOWN: ${message}\n`);
    return 3;
  }
  if (currentPr === null) {
    process.stdout.write(JSON.stringify({ result: "UNKNOWN", issue, reason: "metadata current_pr 不是合法 JSON 数组" }, null, 2) + "\n");
    process.stderr.write("UNKNOWN: metadata current_pr 不是合法 JSON 数组\n");
    return 3;
  }
  const hasPr = currentPr.length > 0;

  const rootRepo = values["root-repo"];
  const required = repos.map((r) => r.repo).join(",");
  const prepareNames: string[] = [];
  const steps: ChainStep[] = [];
  if (repos.length === 0) {
    steps.push({
      name: "prepare",
      args: [],
      skipReason: hasPr ? "已有 current_pr 且未提供 --repos：跳过准备，仅幂等重跑 materialize" : "未提供 --repos：无仓可准备",
    });
  } else {
    for (const entry of repos) {
      const name = `prepare:${entry.repo}`;
      prepareNames.push(name);
      const args: string[] = [
        "bug", "prepare-pr",
        "--config", config,
        "--issue", issue,
        "--repo", entry.repo,
        "--candidate-commit", entry.candidate_commit,
        "--evidence", evidence,
        "--title", entry.title,
        "--required-repos", required,
      ];
      if (entry.description) args.push("--description", entry.description);
      if (entry.source_branch) args.push("--source-branch", entry.source_branch);
      if (entry.target_branch) args.push("--target-branch", entry.target_branch);
      if (rootRepo) args.push("--root-repo", rootRepo);
      if (hasPr) args.push("--refresh-existing-pr");
      steps.push({
        name,
        args,
        write: true,
        exposeDataOnFail: true,
      });
    }
  }
  steps.push({
    name: "materialize",
    args: ["pr", "materialize", "--issue", issue, "--config", config],
    dependsOn: prepareNames,
    write: true,
    exposeDataOnFail: true,
    exposeDataOnPass: true,
    counts: ["created", "reused", "skipped", "failed"],
  });

  const outcome = runChain(steps, { dryRun, verbose });
  const repoResults = Object.keys(outcome.steps)
    .filter((name) => name.startsWith("prepare:"))
    .map((name) => ({
      repo: name.slice("prepare:".length),
      status: outcome.steps[name].status,
      ...(outcome.steps[name].detail ? { detail: outcome.steps[name].detail } : {}),
      ...(outcome.steps[name].data !== undefined && outcome.steps[name].status !== "PASS"
        ? { data: outcome.steps[name].data }
        : {}),
    }));

  const payload = {
    result: outcome.result,
    issue,
    dry_run: dryRun,
    already_prepared: hasPr,
    changed: outcome.changed,
    steps: outcome.steps,
    repos: repoResults,
    failed: outcome.failed,
    unknown: outcome.unknown,
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  if (outcome.failed.length > 0) process.stderr.write(`FAIL: ${outcome.failed.join(", ")}\n`);
  if (outcome.result === "UNKNOWN") process.stderr.write(`UNKNOWN: ${outcome.unknown.join(", ")}\n`);
  return exitOf(outcome);
}

/** commander 注册：group=bug。 */
export function registerBugDeliver(group: Command): void {
  group
    .command("deliver")
    .description("独立 Bug 交付单入口（逐仓 prepare-pr → pr materialize；已有 PR 且有 --repos 时受控刷新候选）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
