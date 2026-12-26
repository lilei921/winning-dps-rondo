/**
 * analysis repos —— 只读紧凑仓库身份清单（M4-2）。
 *
 * 用法: rondo analysis repos --config <repo-registry.json> [--help]
 * 输出 registry 的紧凑 JSON 数组 [{repo_id, repo_path, tfs_project}]（按 repo_id 排序），
 * 不含 repo_url / 凭据；只读零写入。stdout 仅 JSON。
 * 退出码：0 PASS、2 FAIL（配置缺失/非法）、64 用法错误。
 */
import { existsSync, readFileSync } from "node:fs";
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { helpText, wantsHelp } from "./contract.js";

export interface CompactRepoIdentity {
  repo_id: string;
  repo_path: string;
  tfs_project: string;
}

export function compactRepoIdentities(raw: unknown): CompactRepoIdentity[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("配置根不是 JSON 对象");
  }
  const registry = (raw as { registry?: unknown }).registry;
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) {
    throw new Error("配置缺少 registry 对象");
  }
  const out: CompactRepoIdentity[] = [];
  for (const [repoId, entryRaw] of Object.entries(registry as Record<string, unknown>)) {
    if (!entryRaw || typeof entryRaw !== "object" || Array.isArray(entryRaw)) {
      throw new Error(`registry.${repoId} 不是对象`);
    }
    const entry = entryRaw as Record<string, unknown>;
    const repoPath = typeof entry.repo_path === "string" ? entry.repo_path.trim() : "";
    if (!repoPath) throw new Error(`registry.${repoId}.repo_path 缺失`);
    const tfsProject =
      typeof entry.tfs_project === "string" && entry.tfs_project.trim() !== ""
        ? entry.tfs_project.trim()
        : typeof entry.tfs_repo === "string"
          ? entry.tfs_repo.trim()
          : "";
    out.push({ repo_id: repoId, repo_path: repoPath, tfs_project: tfsProject });
  }
  out.sort((a, b) => (a.repo_id < b.repo_id ? -1 : a.repo_id > b.repo_id ? 1 : 0));
  return out;
}

export function main(argv: string[]): number {
  if (wantsHelp(argv)) {
    process.stdout.write(helpText("analysis repos"));
    return 0;
  }
  let config = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config") {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) {
        process.stderr.write(`--config 需要文件路径\n${helpText("analysis repos")}`);
        return 64;
      }
      config = next.trim();
      continue;
    }
    if (arg === "--json") continue;
    if (arg.startsWith("--")) {
      process.stderr.write(`未知参数: ${arg}\n${helpText("analysis repos")}`);
      return 64;
    }
    process.stderr.write(`未知位置参数: ${arg}\n${helpText("analysis repos")}`);
    return 64;
  }
  if (!config) {
    process.stderr.write(helpText("analysis repos"));
    return 64;
  }
  if (!existsSync(config)) {
    process.stdout.write(JSON.stringify({
      result: "FAIL",
      code: "config_missing",
      reason: `--config 指定的配置文件不存在: ${config}`,
    }) + "\n");
    return 2;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(config, "utf8"));
  } catch (exc) {
    process.stdout.write(JSON.stringify({
      result: "FAIL",
      code: "config_invalid",
      reason: `无法解析配置: ${exc instanceof Error ? exc.message : String(exc)}`,
    }) + "\n");
    return 2;
  }
  try {
    process.stdout.write(JSON.stringify(compactRepoIdentities(raw)) + "\n");
    return 0;
  } catch (exc) {
    process.stdout.write(JSON.stringify({
      result: "FAIL",
      code: "config_invalid",
      reason: exc instanceof Error ? exc.message : String(exc),
    }) + "\n");
    return 2;
  }
}

export function registerAnalysisRepos(group: Command): void {
  group
    .command("repos")
    .description("只读输出仓库身份紧凑清单（[{repo_id, repo_path, tfs_project}]；不含 URL/凭据）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
