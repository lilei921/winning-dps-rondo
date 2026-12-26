/**
 * runtime resolve-root-repo — workitem-analysis 根目录解析入口（multi-daemon-root-repo-resolution-plan §7）。
 *
 * （rondo 收编：实现位置为 @winning/skill-flow 包内 commands/runtime/resolve-root-repo.ts，
 * 原 projects/multica/workspace-skills/workitem-analysis/scripts/resolve-root-repo.ts
 * 在迁移窗口期保持有效。）
 *
 * 职责：Analysis 定位候选业务仓前，先解析根仓（docs/config/repo-context.yaml 所在仓）路径。
 * 根仓唯一事实源 = Run 清单（平台注入的 .multica/project/resources.json，github_repo 检出，
 * 硬切换 v1.1 §0 决议②）；不再读取其他 Skill 配置中的静态路径。
 *
 * 用法：rondo runtime resolve-root-repo --config <repo-registry.json>
 *   (--issue <KEY> | --project-id <id> | --root-repo <path>（仅本地测试/人工应急）)
 * 输出（stdout JSON）：{ root_repo, openspec_root, repo_context, project_id, source }
 * 退出码：0 成功 / 3 UNKNOWN（含 repo-context.yaml 缺失）/ 64 用法错误。stdout 只出 JSON；日志走 stderr。
 */

import { multicaPrefix } from "../../clients/multica-environment.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, logLine, markLeafExecuted } from "../../cli/output.js";
import { runJson } from "../../clients/spawn.js";
import type { BaseRegistryConfig } from "../../clients/config.js";
import { resolveRuntimePaths } from "../../clients/runtime-paths.js";

interface RegistryConfig extends BaseRegistryConfig {}

function log(msg: string): void { logLine(msg); }

function loadConfig(path: string): RegistryConfig {
  let cfg: RegistryConfig;
  try {
    cfg = JSON.parse(readFileSync(path, "utf8")) as RegistryConfig;
  } catch (exc) {
    throw new UnknownError(`无法读取配置 ${path}: ${exc}`);
  }
  if (!cfg.runtime?.multica_cli) {
    throw new UnknownError("配置缺少 runtime.multica_cli");
  }
  return cfg;
}

const USAGE = "用法: rondo runtime resolve-root-repo --config <repo-registry.json> (--issue <KEY> | --project-id <id> | --root-repo <path>)";

export const RUNTIME_RESOLVE_ROOT_REPO_HELP = `${USAGE}

只读解析根仓路径并输出 JSON：
- --config <repo-registry.json>：rondo 配置（必须）
- --issue <KEY> | --project-id <id> | --root-repo <path>：三选一（--root-repo 仅本地测试/人工应急）
- --help / -h：输出本用法并 exit 0

stdout 仅输出 JSON（--help 除外）；日志走 stderr。
退出码：0 成功 / 3 UNKNOWN（含 repo-context.yaml 缺失）/ 64 用法错误。
`;

// --- main ---

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new UnknownError(`无法识别的参数: ${a}`);
    const key = a.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) throw new UnknownError(`参数 --${key} 缺少值`);
    out[key] = val;
    i++;
  }
  return out;
}

function main(rawArgs: string[]): void {
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    process.stdout.write(RUNTIME_RESOLVE_ROOT_REPO_HELP);
    return;
  }
  const args = parseArgs(rawArgs);
  const configPath = args.config;
  if (!configPath || (!args.issue && !args["project-id"] && !args["root-repo"])) {
    log(USAGE);
    throw new ExitSignal(64);
  }
  const cfg = loadConfig(configPath);
  let issueCtx: { project_id?: string | null } | undefined;
  if (args.issue && !args["root-repo"] && !args["project-id"]) {
    if (!cfg.runtime.workspace_id) {
      throw new UnknownError("配置缺少 runtime.workspace_id——平台调用必须显式携带工作区（§4.3 规则 1）");
    }
    const out = runJson(
      [...multicaPrefix(cfg.runtime), "issue", "get", args.issue, "--workspace-id", cfg.runtime.workspace_id, "--output", "json"],
      `读取 Issue ${args.issue}`,
      undefined,
      { transient: true },
    ) as { id?: string; project_id?: string | null };
    if (!out?.id) throw new UnknownError(`读取 Issue ${args.issue} 返回缺少 id`);
    issueCtx = { project_id: out.project_id };
  }
  // repo-context.yaml 不消费 openspec/ 子目录 → need 为空
  const paths = resolveRuntimePaths(cfg, {
    issue: issueCtx,
    projectId: args["project-id"],
    rootRepoArg: args["root-repo"],
    need: [],
  });
  const repoContext = join(paths.rootRepo, "docs", "config", "repo-context.yaml");
  if (!existsSync(repoContext)) {
    throw new UnknownError(`根仓缺少 docs/config/repo-context.yaml（仓库语义与路径映射权威数据）: ${repoContext}`);
  }
  process.stdout.write(JSON.stringify({
    root_repo: paths.rootRepo,
    openspec_root: paths.openspecRoot,
    repo_context: repoContext,
    project_id: paths.projectId,
    source: paths.source,
  }, null, 2) + "\n");
}

/** commander 注册：group=runtime；参数解析沿用原脚本实现以保证契约逐字节等价。
 *  原脚本顶层 try/catch 的 UnknownError → exit 3 映射在此原样保留。 */
export function registerRuntimeResolveRootRepo(group: Command): void {
  group
    .command("resolve-root-repo")
    .description("根仓路径运行时解析（multi-daemon-root-repo-resolution-plan §4/§7）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      try {
        main(cmd.args);
      } catch (exc) {
        if (exc instanceof UnknownError) {
          process.stdout.write(JSON.stringify({ unknown: true, reason: exc.message }, null, 2) + "\n");
          throw new ExitSignal(3);
        }
        throw exc;
      }
    });
}
