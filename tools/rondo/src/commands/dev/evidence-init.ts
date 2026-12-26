/**
 * dev evidence-init —— Evidence 骨架单条确定性生成（MULT-7 P1-2）。
 *
 * 背景：Engineer 每轮收口需从 Skill 模板手写 evidence JSON（字段名/嵌套/contract_files
 * 哈希手工拼装，6 次 finish FAIL 消耗 772,290 tokens）。本命令把纯机械部分收敛：
 *   change_ref/task_refs + contract_files（调用 computeContractFiles 现算）
 *   + commits 预填（已检出仓的绝对 repo_path / 当前分支 / HEAD）
 *   + 空骨架（local_validation/code_review/pr_preparation/blockers 由 Engineer 按事实填写）。
 *
 * 红线：结果/摘要/审查结论/PR 必填判定一律留空由 Engineer 填写（绝不预填 PASS）；
 * contract_files 由当前变更文件实算；默认不覆盖既有 Evidence（存在 FAIL，--force 才覆盖）；
 * --dry-run 零写入只输出目标路径与内容。
 *
 * 用法: rondo dev evidence-init --issue <KEY> --change-ref <ref> --task-refs <a,b>
 *        [--config <repo-registry.json>] [--repos <key,...>] [--out <evidence.json>]
 *        [--force] [--dry-run] [--help]
 * 退出码：0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。stdout 仅 JSON，日志走 stderr。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { Command } from "commander";
import { parseFlags } from "../../cli/chain.js";
import { logLine as log, markLeafExecuted } from "../../cli/output.js";
import type { BaseRegistryConfig } from "../../clients/config.js";
import { resolveRepoRegistryConfig } from "../../clients/config-discovery.js";
import { git } from "../../clients/git.js";
import { MulticaClient, type IssueRecord } from "../../clients/multica.js";
import {
  absInputPath,
  resolveRuntimePaths,
  rootRepoErrorFields,
  RootRepoError,
} from "../../clients/runtime-paths.js";
import { resolveChangeDir } from "../delivery/finalize.js";
import { computeContractFiles, type ContractFiles } from "../delivery/contract-files.js";
import { devHelp, wantsHelp } from "./contract.js";
import { ISSUE_READ_LIMITS } from "./start.js";

const USAGE =
  "用法: rondo dev evidence-init --issue <KEY> --change-ref <ref> --task-refs <a,b>\n" +
  "  [--config <repo-registry.json>] [--repos <key,...>] [--out <evidence.json>]\n" +
  "  [--force] [--dry-run] [--help]\n";

const CHANGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface RegistryRepo {
  repo_path?: string;
}

interface EvidenceRepoConfig extends BaseRegistryConfig {
  registry?: Record<string, RegistryRepo>;
}

export interface EvidenceCommit {
  repo_path: string;
  branch: string;
  sha: string;
}

export interface EvidenceScaffold {
  change_ref: string;
  task_refs: string[];
  local_validation: { result: string; summary: string; evidence_refs: string[] };
  code_review: { result: string; findings: string[] };
  commits: EvidenceCommit[];
  contract_files: ContractFiles;
  pr_preparation: { required: boolean; title: string; description_ref: string; reason_if_not_required?: string };
  blockers: string[];
}

/** 默认 Evidence 路径：changeDir/evidence-<tfsId>.json；--repos 恰一个仓时加 -<repo> 后缀。 */
export function defaultEvidencePath(changeDir: string, tfsId: string, repoNames: string[]): string {
  const suffix = repoNames.length === 1 ? `-${repoNames[0]}` : "";
  return join(changeDir, `evidence-${tfsId}${suffix}.json`);
}

/**
 * 组装 Evidence 骨架（纯函数，便于单测）：语义字段全部留空，仅机械事实预填。
 * pr_preparation.required 用 true 占位——Engineer 按实际路由改写（免 PR 路由须给 reason_if_not_required）。
 */
export function buildEvidenceScaffold(input: {
  changeRef: string;
  taskRefs: string[];
  commits: EvidenceCommit[];
  contractFiles: ContractFiles;
}): EvidenceScaffold {
  return {
    change_ref: input.changeRef,
    task_refs: [...input.taskRefs],
    local_validation: { result: "", summary: "", evidence_refs: [] },
    code_review: { result: "", findings: [] },
    commits: input.commits.map((c) => ({ repo_path: c.repo_path, branch: c.branch, sha: c.sha })),
    contract_files: {
      algorithm: input.contractFiles.algorithm,
      files: { ...input.contractFiles.files },
    },
    pr_preparation: { required: true, title: "", description_ref: "" },
    blockers: [],
  };
}

function writeOut(payload: Record<string, unknown>, exitCode: number): number {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  return exitCode;
}

async function main(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(devHelp("dev evidence-init"));
    return 0;
  }
  const startedAt = Date.now();
  const { values, flags } = parseFlags(argv);
  const issue = (values.issue ?? "").trim();
  const changeRef = (values["change-ref"] ?? "").trim();
  const taskRefs = (values["task-refs"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!issue || !changeRef || taskRefs.length === 0) {
    process.stderr.write(USAGE);
    return 64;
  }
  if (flags.has("config") && !values.config) {
    process.stderr.write("--config 缺少路径值\n" + USAGE);
    return 64;
  }
  if (!CHANGE_REF_RE.test(changeRef)) {
    return writeOut({ result: "FAIL", issue, code: "invalid_change_ref", reasons: [`--change-ref 非法: ${changeRef}`] }, 2);
  }
  const dryRun = flags.has("dry-run");
  const force = flags.has("force");
  const repoNames = values.repos !== undefined
    ? values.repos.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  if (values.repos !== undefined && repoNames.length === 0) {
    process.stderr.write("--repos 不能为空\n" + USAGE);
    return 64;
  }

  // 1. 配置（显式优先，缺省固定候选发现）。
  const resolved = resolveRepoRegistryConfig(values.config);
  if (!resolved.ok || !resolved.cfg || !resolved.configPath) {
    const payload: Record<string, unknown> = {
      result: "FAIL",
      issue,
      code: resolved.code ?? "config_missing",
      reasons: [resolved.reason ?? "配置不可用"],
      config_source: resolved.source,
    };
    if (resolved.configPath) payload.config_path = resolved.configPath;
    if (resolved.probes) payload.probes = resolved.probes.slice(0, 8);
    return writeOut(payload, 2);
  }
  const cfg = resolved.cfg as EvidenceRepoConfig;
  const configPath = resolved.configPath;

  // 2. Issue 事实（取 tfs.id）。
  let issueRec: IssueRecord;
  try {
    issueRec = new MulticaClient(cfg.runtime).getIssue(issue, ISSUE_READ_LIMITS);
  } catch (exc) {
    return writeOut({
      result: "UNKNOWN",
      issue,
      code: "issue_read",
      reasons: [exc instanceof Error ? exc.message : String(exc)],
    }, 3);
  }
  const tfsId = ((issueRec.metadata ?? {})["tfs.id"] ?? "").trim();
  if (!/^\d+$/.test(tfsId)) {
    return writeOut({
      result: "FAIL",
      issue,
      code: "tfs_id_missing",
      reasons: ["Issue metadata 缺少合法 tfs.id（原生 Issue 无 TFS 父工作项，不适用 evidence-init 默认命名）"],
    }, 2);
  }

  // 3. 根仓 / openspec。
  let paths;
  try {
    paths = resolveRuntimePaths(cfg, {
      issue: { project_id: issueRec.project_id },
      need: ["openspec"],
    });
  } catch (exc) {
    if (exc instanceof RootRepoError) {
      const fields = rootRepoErrorFields(exc);
      return writeOut({
        result: "FAIL",
        issue,
        code: exc.code,
        reasons: [exc.message],
        ...fields,
      }, 2);
    }
    return writeOut({
      result: "UNKNOWN",
      issue,
      code: "root_repo_unconfirmed",
      reasons: [exc instanceof Error ? exc.message : String(exc)],
    }, 3);
  }

  // 4. Change 目录。
  let changeDir: string;
  try {
    changeDir = resolveChangeDir(paths, changeRef).dir;
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    if (/身份不唯一/.test(message)) {
      return writeOut({ result: "UNKNOWN", issue, change_ref: changeRef, code: "change_ambiguous", reasons: [message] }, 3);
    }
    return writeOut({ result: "FAIL", issue, change_ref: changeRef, code: "change_missing", reasons: [message] }, 2);
  }

  // 5. 仓库清单校验与 commits 预填。
  const registry = cfg.registry ?? {};
  const checkoutOf = (key: string): string | null => {
    if (key === "root") return paths.rootRepo;
    const repoPath = registry[key]?.repo_path;
    if (typeof repoPath !== "string" || repoPath.trim() === "") return null;
    return join(dirname(paths.rootRepo), repoPath);
  };
  for (const key of repoNames) {
    if (checkoutOf(key) === null) {
      return writeOut({
        result: "FAIL",
        issue,
        change_ref: changeRef,
        code: "repo_key_not_in_registry",
        reasons: [`--repos ${key} 不在 ${configPath} 的 registry 中（根仓用 root）`],
      }, 2);
    }
  }
  const commits: EvidenceCommit[] = [];
  const missingCheckouts: string[] = [];
  for (const key of repoNames) {
    const checkout = checkoutOf(key) as string;
    if (!existsSync(join(checkout, ".git"))) {
      missingCheckouts.push(`${key}=${checkout}`);
      continue;
    }
    const br = git(checkout, ["branch", "--show-current"]);
    const branch = br.status === 0 ? br.stdout.trim() : "";
    const hd = git(checkout, ["rev-parse", "HEAD"]);
    const sha = hd.status === 0 && /^[0-9a-f]{7,40}$/i.test(hd.stdout.trim()) ? hd.stdout.trim() : "";
    commits.push({ repo_path: checkout, branch, sha });
  }
  if (missingCheckouts.length > 0) {
    return writeOut({
      result: "FAIL",
      issue,
      change_ref: changeRef,
      code: "repo_not_checked_out",
      reasons: missingCheckouts.map((m) => `仓库未检出或不是 git 仓: ${m}`),
    }, 2);
  }

  // 6. contract_files 现算（禁止手填哈希）。
  let contractFiles: ContractFiles;
  try {
    contractFiles = computeContractFiles(changeDir);
  } catch (exc) {
    return writeOut({
      result: "UNKNOWN",
      issue,
      change_ref: changeRef,
      code: "contract_files_compute",
      reasons: [`计算 contract_files 失败: ${exc instanceof Error ? exc.message : String(exc)}`],
    }, 3);
  }

  const scaffold = buildEvidenceScaffold({ changeRef, taskRefs, commits, contractFiles });
  const content = JSON.stringify(scaffold, null, 2) + "\n";
  const outPath = values.out ? absInputPath(values.out) : defaultEvidencePath(changeDir, tfsId, repoNames);
  if (!isAbsolute(outPath)) {
    return writeOut({ result: "FAIL", issue, code: "invalid_out_path", reasons: [`--out 路径非法: ${values.out ?? ""}`] }, 2);
  }
  if (existsSync(outPath) && !force) {
    return writeOut({
      result: "FAIL",
      issue,
      change_ref: changeRef,
      path: outPath,
      code: "evidence_exists",
      reasons: [`Evidence 文件已存在，默认不覆盖: ${outPath}（确需覆盖加 --force）`],
      written: false,
      dry_run: dryRun,
    }, 2);
  }
  if (dryRun) {
    return writeOut({
      result: "PASS",
      issue,
      change_ref: changeRef,
      path: outPath,
      written: false,
      dry_run: true,
      repos: repoNames,
      commits_count: commits.length,
      contract_files_count: Object.keys(contractFiles.files).length,
      content: scaffold,
      duration_ms: Date.now() - startedAt,
    }, 0);
  }
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, content, "utf8");
  } catch (exc) {
    return writeOut({
      result: "UNKNOWN",
      issue,
      change_ref: changeRef,
      path: outPath,
      code: "evidence_write_failed",
      reasons: [`写入失败: ${exc instanceof Error ? exc.message : String(exc)}`],
      written: false,
      dry_run: false,
    }, 3);
  }
  const readBack = readFileSync(outPath, "utf8");
  if (readBack !== content) {
    return writeOut({
      result: "UNKNOWN",
      issue,
      change_ref: changeRef,
      path: outPath,
      code: "evidence_write_unconfirmed",
      reasons: ["回读内容与写入不一致，停止交人工核对"],
      written: true,
      dry_run: false,
    }, 3);
  }
  log(`Evidence 骨架已写入 ${outPath}（contract_files ${Object.keys(contractFiles.files).length} 份，commits ${commits.length} 条）`);
  return writeOut({
    result: "PASS",
    issue,
    change_ref: changeRef,
    path: outPath,
    written: true,
    dry_run: false,
    repos: repoNames,
    commits_count: commits.length,
    contract_files_count: Object.keys(contractFiles.files).length,
    duration_ms: Date.now() - startedAt,
  }, 0);
}

export function registerDevEvidenceInit(group: Command): void {
  group
    .command("evidence-init")
    .description("Evidence 骨架单条确定性生成（contract_files 现算 + commits 预填，语义字段留空）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      main(cmd.args).then((code) => {
        process.exitCode = code;
      }, (exc) => {
        log(`UNKNOWN: ${exc instanceof Error ? exc.stack ?? exc.message : String(exc)}`);
        process.stdout.write(JSON.stringify({
          result: "UNKNOWN",
          reasons: [exc instanceof Error ? exc.message : String(exc)],
        }, null, 2) + "\n");
        process.exitCode = 3;
      });
    });
}
