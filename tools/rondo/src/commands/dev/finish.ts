/**
 * dev finish —— 开发收尾复合命令（轮次优化重构方案 §6.2 / 任务卡 D23）。
 *
 *   rondo dev finish [--config <repo-registry.json>] --issue <KEY> --openspec-root <path>
 *     --change-ref <ref> --task-refs <1.1,1.2> --evidence <evidence.json>
 *     [--repos <json|file> | --repos-file <path> | --repos-from-evidence]
 *     [--root-repo <path>] [--no-verify-commits] [--no-progress] [--no-pr-prep]
 *     [--dry-run] [--verbose]
 *
 * 配置缺省走固定候选自动发现（.claude/skills/{engineering,delivery,analysis}/config/repo-registry.json）。
 *
 * 内部顺序（复用既有叶子，语义不变）：
 *   contract-hash →（合并 contract_files 到临时 evidence 副本）→ check-completion
 *   →（PASS 才）update-progress →（PASS 才）逐仓 pr-prep
 *
 * 约束（方案 §6.2 D23）：
 *   - Completion FAIL 不勾选、不写 pr_prep，返回失败项（依赖未 PASS 的步骤 SKIPPED）；
 *   - 各仓 pr-prep 结果独立返回，部分成功时退出 2 并列出 repos[].status；
 *   - dry-run 零写入：contract-hash / check-completion 为只读照常执行，
 *     update-progress 与 pr-prep 跳过并在 detail 说明。
 *
 * `--repos` 形如 `[{"repo":"<repo_key>","candidate_commit":"<40位SHA>","title":"<PR 标题>",
 * "source_branch":"…","target_branch":"…","description":"<描述文件路径>"}]`；也可传 JSON 文件路径。
 * `--repos-file <path>` 只读 JSON 文件（与 `--repos` 互斥）；`--repos-from-evidence` 仅在证据能
 * 无歧义覆盖唯一业务仓（已填 pr_preparation.title/description_ref；候选 commit = 远端 source
 * branch HEAD 且该 HEAD 出现在该仓 evidence.commits[] 中——不按数组顺序/时间戳猜最新）时机械派生，
 * 否则 FAIL exit 2（远端查询失败 UNKNOWN exit 3）；显式 `--repos`/`--repos-file` 优先。
 * 每个条目独立 --repo 执行一次 pr-prep，与 Engineer 逐仓登记口径一致。
 *
 * 退出码：0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。
 */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import {
  parseFlags,
  runChain,
  runLeaf,
  exitOf,
  type ChainOutcome,
  type ChainStep,
  type StepResult,
} from "../../cli/chain.js";
import {
  parseRepoSpecs,
  parseRepoSpecsFile,
  REPO_SPEC_FILE_HINT,
  type RepoPrepSpec,
} from "../../cli/repo-spec.js";
import { git } from "../../clients/git.js";
import { resolveRepoRegistryConfig } from "../../clients/config-discovery.js";
import type { BaseRegistryConfig } from "../../clients/config.js";
import {
  absInputPath,
  resolveOpenspecRootDir,
  resolveRuntimePaths,
  rootRepoErrorFields,
  RootRepoError,
} from "../../clients/runtime-paths.js";
import { resolveDescriptionFile } from "./pr-prep.js";
import { devHelp, wantsHelp } from "./contract.js";

const USAGE =
  "用法: rondo dev finish [--config <repo-registry.json>] --issue <KEY> --openspec-root <path>\n" +
  "  --change-ref <ref> --task-refs <1.1,1.2> --evidence <evidence.json>\n" +
  "  [--repos <json|file> | --repos-file <path> | --repos-from-evidence]\n" +
  "  [--root-repo <path>] [--no-verify-commits] [--no-progress] [--no-pr-prep]\n" +
  "  [--dry-run] [--verbose] [--help]\n" +
  "配置缺省自动发现；--repos 与 --repos-file 互斥；--repos-from-evidence 仅唯一业务仓可派生。\n";

interface FinishRegistryRepo {
  repo_path?: string;
  default_target_branch?: string;
}

interface FinishConfig extends BaseRegistryConfig {
  registry?: Record<string, FinishRegistryRepo>;
}

/** 远端 source branch HEAD 查询（与 dev pr-prep 校验口径一致）；命令失败抛 UnknownError。 */
export function lsRemoteSourceHead(checkout: string, branch: string): { found: boolean; head: string | null } {
  const cp = git(checkout, ["ls-remote", "origin", `refs/heads/${branch}`]);
  if (cp.status !== 0) {
    throw new UnknownError(`git ls-remote 失败 rc=${cp.status}: ${cp.stderr.trim() || cp.stdout.trim()}`);
  }
  const line = cp.stdout.split(/\r?\n/).find((l) => l.trim() !== "");
  if (!line) return { found: false, head: null };
  return { found: true, head: line.split(/\s+/)[0] };
}

export type EvidenceReposDerivation =
  | { ok: true; specs: RepoPrepSpec[] }
  | { ok: false; code: string; reason: string; unknown?: true };

/** 从 evidence 机械派生 PR 准备清单（唯一业务仓；多 commit 取远端 source branch HEAD 且在 commits[] 中；否则 fail-closed）。 */
export function deriveRepoSpecsFromEvidence(input: {
  evidence: Record<string, unknown>;
  registry: Record<string, FinishRegistryRepo>;
  rootRepo: string;
  openspecRoot: string;
  issue: string;
  changeRef: string;
  resolveRemoteHead?: (checkout: string, branch: string) => { found: boolean; head: string | null };
}): EvidenceReposDerivation {
  const hint = "可改用显式 --repos-file <path> 或 --repos <json>（勿手改 SHA/title）。";
  const pr = input.evidence.pr_preparation;
  if (!pr || typeof pr !== "object" || Array.isArray(pr)) {
    return { ok: false, code: "evidence_pr_preparation_missing", reason: `evidence 缺少 pr_preparation 段；${hint}` };
  }
  const prObj = pr as Record<string, unknown>;
  if (prObj.required === false) {
    return { ok: false, code: "evidence_pr_not_required", reason: `evidence.pr_preparation.required=false（无独立 PR 交付）；${hint}` };
  }
  const title = typeof prObj.title === "string" ? prObj.title.trim() : "";
  if (!title) {
    return { ok: false, code: "evidence_pr_title_missing", reason: `evidence.pr_preparation.title 为空（须由 Engineer 按事实填写）；${hint}` };
  }
  const descRefRaw = typeof prObj.description_ref === "string" ? prObj.description_ref.trim() : "";
  if (!descRefRaw) {
    return { ok: false, code: "evidence_pr_description_missing", reason: `evidence.pr_preparation.description_ref 为空（须由 Engineer 按事实填写）；${hint}` };
  }
  const descPath = descRefRaw.startsWith("file:") ? descRefRaw.slice("file:".length).trim() : descRefRaw;
  if (!descPath) {
    return { ok: false, code: "evidence_pr_description_missing", reason: `evidence.pr_preparation.description_ref 缺少文件路径；${hint}` };
  }
  let descAbs: string;
  try {
    descAbs = absInputPath(descPath);
  } catch {
    descAbs = descPath;
  }

  const registered = new Map<string, { key: string; entry: FinishRegistryRepo }>();
  const rootBase = basename(input.rootRepo.replace(/[\\/]+$/, "")).toLowerCase();
  for (const [key, entry] of Object.entries(input.registry)) {
    if (key === "root" || !entry || typeof entry.repo_path !== "string" || !entry.repo_path.trim()) continue;
    const b = basename(entry.repo_path.replace(/[\\/]+$/, "")).toLowerCase();
    registered.set(b, { key, entry });
  }
  const rootNorm = input.rootRepo.replace(/[\\/]+$/, "").toLowerCase();

  const commitsRaw = input.evidence.commits;
  if (!Array.isArray(commitsRaw) || commitsRaw.length === 0) {
    return { ok: false, code: "evidence_commits_missing", reason: `evidence.commits 为空，无法派生仓登记；${hint}` };
  }
  const matched: Array<{ key: string; entry: FinishRegistryRepo; sha: string; branch: string }> = [];
  for (const raw of commitsRaw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, code: "evidence_commits_invalid", reason: `evidence.commits 含非对象条目；${hint}` };
    }
    const c = raw as Record<string, unknown>;
    const repoPath = typeof c.repo_path === "string" ? c.repo_path.trim() : "";
    if (!repoPath) {
      return { ok: false, code: "evidence_commits_invalid", reason: `evidence.commits[] 缺少 repo_path；${hint}` };
    }
    const norm = repoPath.replace(/[\\/]+$/, "").toLowerCase();
    const base = basename(norm);
    const entry = registered.get(base);
    if (norm === rootNorm || (base === rootBase && !entry)) continue; // 根仓自身 commit 不参与业务仓派生
    if (!entry) {
      return { ok: false, code: "evidence_commit_unknown_repo", reason: `evidence.commits[] 的 repo_path 未匹配 registry 业务仓: ${repoPath}；${hint}` };
    }
    const sha = typeof c.sha === "string" ? c.sha.trim() : "";
    if (!/^[0-9a-f]{40}$/i.test(sha)) {
      return { ok: false, code: "evidence_commit_sha_invalid", reason: `evidence.commits[]（${entry.key}）sha 必须是 40 位完整 SHA；${hint}` };
    }
    const branch = typeof c.branch === "string" ? c.branch.trim() : "";
    if (!branch) {
      return { ok: false, code: "evidence_commit_branch_missing", reason: `evidence.commits[]（${entry.key}）缺少 branch；${hint}` };
    }
    matched.push({ key: entry.key, entry: entry.entry, sha, branch });
  }
  if (matched.length === 0) {
    return { ok: false, code: "evidence_no_business_commit", reason: `evidence.commits[] 未含已登记业务仓 commit（仅根仓或为空）；${hint}` };
  }
  const repoKeys = [...new Set(matched.map((m) => m.key))];
  if (repoKeys.length > 1) {
    return { ok: false, code: "evidence_repos_ambiguous", reason: `evidence 含多个业务仓 commit（${repoKeys.join(", ")}），无法唯一派生；${hint}` };
  }
  const branches = [...new Set(matched.map((m) => m.branch))];
  if (branches.length > 1) {
    return { ok: false, code: "evidence_branches_ambiguous", reason: `evidence 含同一业务仓 ${repoKeys[0]} 的多个 source branch（${branches.join(", ")}），无法唯一派生；${hint}` };
  }
  const one = matched[0];
  const branch = branches[0];
  const checkout = join(dirname(input.rootRepo), (one.entry.repo_path as string));
  const resolveGov = input.resolveRemoteHead ?? lsRemoteSourceHead;
  let remote: { found: boolean; head: string | null };
  try {
    remote = resolveGov(checkout, branch);
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    return {
      ok: false,
      unknown: true,
      code: "evidence_remote_head_unavailable",
      reason: `无法确认远端分支 ${branch} HEAD（${message}）；未派生仓登记，可改用显式 --repos-file <path>`,
    };
  }
  if (!remote.found || !remote.head) {
    return { ok: false, code: "evidence_source_branch_not_found", reason: `远端 source branch ${branch} 不存在（经 ${checkout} 查询 origin）；${hint}` };
  }
  const evidenceShas = new Set(matched.map((m) => m.sha.toLowerCase()));
  if (!evidenceShas.has(remote.head.toLowerCase())) {
    return {
      ok: false,
      code: "evidence_remote_head_not_in_commits",
      reason: `远端分支 ${branch} HEAD(${remote.head}) 不在 evidence.commits[]（${[...evidenceShas].join(", ")}）中——无法按证据确认候选提交（不按数组顺序/时间戳猜最新）；${hint}`,
    };
  }
  const desc = resolveDescriptionFile(
    { description: descAbs, title, issue: input.issue, changeRef: input.changeRef },
    input.openspecRoot,
    one.key,
    {
      repoLabel: one.key,
      sourceBranch: branch,
      targetBranch: one.entry.default_target_branch ?? "（未登记默认目标分支）",
      tfsId: "",
    },
  );
  if ("code" in desc) {
    return { ok: false, code: desc.code, reason: `${desc.reason}（提示：description_ref 须指向存在的非空 .md 文件，${REPO_SPEC_FILE_HINT}）` };
  }
  const spec: RepoPrepSpec = {
    repo: one.key,
    candidate_commit: remote.head,
    title,
    source_branch: branch,
    description: desc.path,
  };
  if (one.entry.default_target_branch) spec.target_branch = one.entry.default_target_branch;
  return { ok: true, specs: [spec] };
}

function readJsonObject(path: string): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`不是 JSON 对象: ${path}`);
  }
  return raw as Record<string, unknown>;
}

export interface ContractFilesData {
  algorithm: "sha256";
  files: Record<string, string>;
}

/**
 * 校验 contract-hash 叶子输出形态（P0-1 不变量）。
 * PASS 但 data 缺失或 files 非合法 sha256 映射时返回 null，调用方须 fail-closed UNKNOWN，
 * 不得把 undefined 合入临时 evidence 造成 check-completion 误报缺 contract_files。
 */
export function extractContractFiles(data: unknown): ContractFilesData | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.algorithm !== "sha256") return null;
  const files = record.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return null;
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length === 0) return null;
  if (!entries.every(([, v]) => typeof v === "string" && v.length > 0)) return null;
  return { algorithm: "sha256", files: Object.fromEntries(entries) as Record<string, string> };
}

/** 合并两次 runChain 结果（contract-hash 需先跑出哈希，才能构造 completion 的 evidence）。 */
function mergeOutcomes(first: ChainOutcome, second: ChainOutcome): ChainOutcome {
  const steps: Record<string, StepResult> = { ...first.steps, ...second.steps };
  const failed = [...first.failed, ...second.failed];
  const unknown = [...first.unknown, ...second.unknown];
  const result: ChainOutcome["result"] = failed.length > 0 ? "FAIL" : unknown.length > 0 ? "UNKNOWN" : "PASS";
  return {
    result,
    changed: first.changed || second.changed,
    steps,
    failed,
    unknown,
    duration_ms: (first.duration_ms ?? 0) + (second.duration_ms ?? 0),
  };
}

interface InputError {
  field: string;
  code: string;
  reason: string;
  hint?: string;
  next_command?: string;
}

async function main(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(devHelp("dev finish"));
    return 0;
  }
  const startedAt = Date.now();
  const { values, flags } = parseFlags(argv);
  const configRaw = values.config;
  const issue = values.issue;
  const openspecRaw = values["openspec-root"];
  const changeRef = values["change-ref"];
  const taskRefsRaw = values["task-refs"];
  const evidenceRaw = values.evidence;
  if (!issue || !openspecRaw || !changeRef || !taskRefsRaw || !evidenceRaw) {
    process.stderr.write(USAGE);
    return 64;
  }
  if (flags.has("config") && !configRaw?.trim()) {
    process.stderr.write("--config 缺少路径值\n" + USAGE);
    return 64;
  }
  const taskRefs = taskRefsRaw.split(",").map((s) => s.trim()).filter(Boolean);
  if (taskRefs.length === 0) {
    process.stderr.write("--task-refs 为空\n");
    return 64;
  }
  const dryRun = flags.has("dry-run");
  const verbose = flags.has("verbose");
  const progress = !flags.has("no-progress");
  const prPrep = !flags.has("no-pr-prep");
  const verifyCommits = !flags.has("no-verify-commits");

  // P1-1：配置显式优先、缺省自动发现；缺失/非法 fail-closed（不猜全局路径）。
  const configResolved = resolveRepoRegistryConfig(configRaw || undefined);
  if (!configResolved.ok || !configResolved.cfg || !configResolved.configPath) {
    const code = configResolved.code ?? "config_missing";
    const reason = configResolved.reason ?? "配置不可用";
    const inputError: InputError = { field: "config", code, reason };
    if (configResolved.probes) inputError.hint = "未发现固定候选 repo-registry.json；可在工作区确认 --config 路径或 cwd 向上存在 .claude/skills/{engineering,delivery,analysis}/config/repo-registry.json";
    const payload: Record<string, unknown> = {
      result: "FAIL",
      issue,
      change_ref: changeRef,
      dry_run: dryRun,
      code,
      reason,
      config_source: configResolved.source,
      changed: false,
      steps: {},
      repos: [],
      failed: ["input_precheck"],
      unknown: [],
      input_errors: [inputError],
      duration_ms: Date.now() - startedAt,
    };
    if (configResolved.configPath) payload.config_path = configResolved.configPath;
    if (configResolved.probes) payload.probes = configResolved.probes.slice(0, 8);
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    process.stderr.write(`FAIL: 输入校验未通过（input_precheck）\n`);
    return 2;
  }

  // DL-3/BE-2：入口一次完成路径绝对化与输入/前置校验，缺失或非法输入一次返回（不落 UNKNOWN）。
  const config = configResolved.configPath;
  const configSource = configResolved.source;
  const evidencePath = absInputPath(evidenceRaw);
  const openspecInput = absInputPath(openspecRaw);
  const rootRepoInput = values["root-repo"] ? absInputPath(values["root-repo"]) : null;
  const inputErrors: InputError[] = [];

  const cfg = configResolved.cfg as FinishConfig;

  let openspecRoot: string | null = null;
  try {
    openspecRoot = resolveOpenspecRootDir(openspecInput);
  } catch (exc) {
    inputErrors.push({ field: "openspec_root", code: "openspec_root_invalid", reason: exc instanceof Error ? exc.message : String(exc) });
  }

  let evidenceData: Record<string, unknown> | null = null;
  if (!existsSync(evidencePath)) {
    inputErrors.push({ field: "evidence", code: "evidence_missing", reason: `--evidence 文件不存在: ${evidencePath}` });
  } else {
    try {
      evidenceData = readJsonObject(evidencePath);
    } catch (exc) {
      inputErrors.push({ field: "evidence", code: "evidence_invalid", reason: `--evidence 不是合法 JSON 对象: ${exc instanceof Error ? exc.message : String(exc)}` });
    }
  }

  const hasRepos = values.repos !== undefined || flags.has("repos");
  const hasReposFile = values["repos-file"] !== undefined || flags.has("repos-file");
  const reposFromEvidence = flags.has("repos-from-evidence");
  let repos: RepoPrepSpec[] = [];
  if (hasRepos && hasReposFile) {
    inputErrors.push({
      field: "repos", code: "repos_conflict",
      reason: "--repos 与 --repos-file 互斥，只能二选一",
      hint: REPO_SPEC_FILE_HINT,
    });
  } else if (hasReposFile) {
    const reposFileRaw = values["repos-file"] ?? "";
    if (!reposFileRaw.trim()) {
      inputErrors.push({
        field: "repos", code: "repos_file_missing",
        reason: "--repos-file 需要 JSON 文件路径",
        hint: REPO_SPEC_FILE_HINT,
      });
    } else {
      try {
        repos = parseRepoSpecsFile(reposFileRaw).map((entry) => ({
          ...entry,
          ...(entry.description ? { description: absInputPath(entry.description) } : {}),
        }));
      } catch (exc) {
        inputErrors.push({
          field: "repos", code: "repos_invalid",
          reason: `--repos-file 解析失败: ${(exc as Error).message}`,
          hint: REPO_SPEC_FILE_HINT,
        });
      }
    }
  } else if (hasRepos) {
    const reposRaw = values.repos ?? "";
    if (!reposRaw.trim()) {
      inputErrors.push({
        field: "repos", code: "repos_empty",
        reason: "--repos 必须是至少含一个条目的 JSON 数组",
        hint: REPO_SPEC_FILE_HINT,
      });
    } else {
      try {
        repos = parseRepoSpecs(reposRaw).map((entry) => ({
          ...entry,
          ...(entry.description ? { description: absInputPath(entry.description) } : {}),
        }));
      } catch (exc) {
        inputErrors.push({
          field: "repos", code: "repos_invalid",
          reason: `--repos 解析失败: ${(exc as Error).message}`,
          hint: REPO_SPEC_FILE_HINT,
        });
      }
    }
  }

  let resolvedRootRepo: string | null = null;
  let rootFailure: { kind: "input" | "unknown"; code: string; reason: string; next_command?: string; unknownKey?: string } | null = null;
  if (cfg) {
    try {
      const paths = resolveRuntimePaths(cfg, { rootRepoArg: rootRepoInput ?? undefined, need: [] });
      resolvedRootRepo = paths.rootRepo;
    } catch (exc) {
      const fields = rootRepoErrorFields(exc);
      const code = typeof fields.code === "string" ? fields.code : "";
      const reason = exc instanceof Error ? exc.message : String(exc);
      const nextCommand = typeof fields.next_command === "string" ? fields.next_command : undefined;
      if (exc instanceof RootRepoError && (code === "missing_root_repo" || code === "invalid_root_repo")) {
        inputErrors.push({ field: "root_repo", code, reason, ...(nextCommand ? { next_command: nextCommand } : {}) });
      } else {
        rootFailure = { kind: "unknown", code: code || "root_repo_unresolved", reason, ...(nextCommand ? { next_command: nextCommand } : {}) };
      }
    }
  }

  if (reposFromEvidence && !hasRepos && !hasReposFile && !rootFailure
    && resolvedRootRepo && openspecRoot && evidenceData) {
    const derived = deriveRepoSpecsFromEvidence({
      evidence: evidenceData,
      registry: cfg.registry ?? {},
      rootRepo: resolvedRootRepo,
      openspecRoot,
      issue,
      changeRef,
    });
    if (!derived.ok) {
      if (derived.unknown) {
        rootFailure = { kind: "unknown", code: derived.code, reason: derived.reason, unknownKey: "repos_precheck" };
      } else {
        inputErrors.push({
          field: "repos", code: derived.code, reason: derived.reason, hint: REPO_SPEC_FILE_HINT,
        });
      }
    } else {
      repos = derived.specs;
    }
  }

  if (inputErrors.length > 0) {
    const durationMs = Date.now() - startedAt;
    process.stdout.write(JSON.stringify({
      result: "FAIL",
      issue,
      change_ref: changeRef,
      dry_run: dryRun,
      changed: false,
      steps: {},
      repos: [],
      failed: ["input_precheck"],
      unknown: [],
      input_errors: inputErrors,
      config_path: config,
      config_source: configSource,
      duration_ms: durationMs,
    }, null, 2) + "\n");
    process.stderr.write(`FAIL: 输入校验未通过（${inputErrors.map((e) => `${e.field}:${e.code}`).join(", ")}）\n`);
    return 2;
  }
  if (rootFailure) {
    const durationMs = Date.now() - startedAt;
    process.stdout.write(JSON.stringify({
      result: "UNKNOWN",
      issue,
      change_ref: changeRef,
      dry_run: dryRun,
      changed: false,
      steps: {},
      repos: [],
      failed: [],
      unknown: [rootFailure.unknownKey ?? "root_precheck"],
      code: rootFailure.code,
      reason: rootFailure.reason,
      ...(rootFailure.next_command ? { next_command: rootFailure.next_command } : {}),
      config_path: config,
      config_source: configSource,
      duration_ms: durationMs,
    }, null, 2) + "\n");
    process.stderr.write(`UNKNOWN: ${rootFailure.reason}\n`);
    return 3;
  }
  const openspecDir = openspecRoot as string;
  const evidence = evidenceData as Record<string, unknown>;
  const rootRepo = resolvedRootRepo as string;

  // ---- 第一阶段：契约哈希（只读） ----
  // 内部强制 verbose 以取回 contract_hash 的 data（非 verbose 下 leafToStep 不投影 data）；
  // 用户未传 --verbose 时在输出前剥离该 data，保持既有输出形状。
  const contractStep: ChainStep = {
    name: "contract_hash",
    args: ["dev", "contract-hash", "--openspec-root", openspecDir, "--change-ref", changeRef],
    counts: ["files"],
  };
  const first = runChain([contractStep], { dryRun, verbose: true });
  const contractStepResult = first.steps.contract_hash;
  const contractData = contractStepResult?.data;
  const contractPass = contractStepResult?.status === "PASS";
  const contractFiles = contractPass ? extractContractFiles(contractData) : null;
  if (contractStepResult && !verbose) delete contractStepResult.data;

  // P0-1 不变量：contract_hash PASS 但 data/files 缺失或非法 → 显式 UNKNOWN，
  // 绝不让 undefined 合入临时 evidence 导致 completion 误报"Evidence 缺少 contract_files"。
  if (contractPass && !contractFiles) {
    const outcome = mergeOutcomes(first, { result: "UNKNOWN", changed: false, steps: {}, failed: [], unknown: [] });
    outcome.unknown.push("contract_hash_data");
    outcome.result = "UNKNOWN";
    process.stdout.write(JSON.stringify({
      result: "UNKNOWN", issue, change_ref: changeRef, dry_run: dryRun, changed: outcome.changed,
      steps: outcome.steps, repos: [], failed: outcome.failed, unknown: outcome.unknown,
      reason: "contract_hash 步骤 PASS 但缺少合法 contract_files 数据（algorithm=sha256 且 files 非空）",
      duration_ms: Date.now() - startedAt,
    }, null, 2) + "\n");
    process.stderr.write("UNKNOWN: contract_hash PASS 但缺少合法 contract_files 数据\n");
    return 3;
  }

  // ---- 第二阶段：合并临时 evidence → completion → progress → 逐仓 pr-prep ----
  const steps: ChainStep[] = [];
  let evidenceTemp: string | null = null;
  // 第一步未 PASS 时后续步骤保持可见但零写入（SKIPPED 不阻断依赖，须显式 skipReason）。
  const blockedReason = contractPass ? undefined : "contract_hash 未 PASS，收尾链未执行";
  if (contractPass) {
    try {
      evidenceTemp = join(tmpdir(), `rondo-dev-finish-${process.pid}-${Date.now()}.json`);
      // contract_files 以本轮现算值为准（Engineer 旧值可能已随契约漂移，completion 会据此 FAIL）。
      writeFileSync(evidenceTemp, JSON.stringify({ ...evidence, contract_files: contractFiles }, null, 2), "utf8");
    } catch (exc) {
      const message = (exc as Error).message;
      const outcome = mergeOutcomes(first, { result: "UNKNOWN", changed: false, steps: {}, failed: [], unknown: [] });
      outcome.unknown.push("evidence_merge");
      outcome.result = "UNKNOWN";
      process.stdout.write(JSON.stringify({
        result: "UNKNOWN", issue, change_ref: changeRef, dry_run: dryRun, changed: outcome.changed,
        steps: outcome.steps, repos: [], failed: outcome.failed, unknown: outcome.unknown, reason: message,
      }, null, 2) + "\n");
      process.stderr.write(`UNKNOWN: evidence 合并失败: ${message}\n`);
      return 3;
    }
  }
  const completionArgs = [
    "dev", "check-completion",
    "--openspec-root", openspecDir,
    "--change-ref", changeRef,
    "--task-refs", taskRefs.join(","),
    "--evidence", evidenceTemp ?? evidencePath,
    "--issue", issue,
    "--registry-config", config,
    "--root-repo", rootRepo,
  ];
  if (verifyCommits) completionArgs.push("--verify-commits");
  steps.push({
    name: "check_completion",
    args: completionArgs,
    exposeDataOnFail: true,
    counts: ["checks"],
    skipReason: blockedReason,
  });
  steps.push({
    name: "update_progress",
    args: ["change", "update-progress", "--openspec-root", openspecDir, "--change-ref", changeRef, "--check", taskRefs.join(",")],
    dependsOn: ["check_completion"],
    write: true,
    counts: ["checked", "skipped_already"],
    skipReason: blockedReason ?? (progress ? undefined : "--no-progress：不更新 tasks.md"),
  });
  if (!prPrep) {
    steps.push({ name: "pr_prep", args: [], skipReason: "--no-pr-prep：不登记 PR Preparation" });
  } else if (repos.length === 0) {
    steps.push({ name: "pr_prep", args: [], skipReason: "未提供 --repos：无仓可登记" });
  } else {
    for (const entry of repos) {
      const args: string[] = [
        "dev", "pr-prep",
        "--config", config,
        "--issue", issue,
        "--repo", entry.repo,
        "--change-ref", changeRef,
        "--candidate-commit", entry.candidate_commit,
        "--title", entry.title,
      ];
      if (entry.target_branch) args.push("--target-branch", entry.target_branch);
      if (entry.source_branch) args.push("--source-branch", entry.source_branch);
      if (entry.description) args.push("--description", entry.description);
      steps.push({
        name: `pr_prep:${entry.repo}`,
        args,
        dependsOn: ["check_completion"],
        write: true,
        counts: ["pr_prep_entries"],
        skipReason: blockedReason,
      });
    }
  }

  let outcome: ChainOutcome;
  try {
    outcome = mergeOutcomes(first, runChain(steps, { dryRun, verbose }));
  } finally {
    if (evidenceTemp && existsSync(evidenceTemp)) {
      try { unlinkSync(evidenceTemp); } catch { /* 临时文件清理失败不影响结果 */ }
    }
  }

  const repoResults = Object.entries(outcome.steps)
    .filter(([name]) => name.startsWith("pr_prep") && name !== "pr_prep")
    .map(([name, step]) => ({
      repo: name.slice("pr_prep:".length),
      status: step.status,
      ...(step.detail ? { detail: step.detail } : {}),
      ...(step.data !== undefined && step.status !== "PASS" ? { data: step.data } : {}),
    }));

  const failed = [...outcome.failed];
  const unknown = [...outcome.unknown];
  // 任一仓 pr-prep 未成功也计入失败聚合（退出 2），但保留其他仓结果。
  for (const repo of repoResults) {
    if (repo.status === "FAIL" && !failed.includes(`pr_prep:${repo.repo}`)) failed.push(`pr_prep:${repo.repo}`);
    if (repo.status === "UNKNOWN" && !unknown.includes(`pr_prep:${repo.repo}`)) unknown.push(`pr_prep:${repo.repo}`);
  }
  const result: ChainOutcome["result"] = failed.length > 0 ? "FAIL" : unknown.length > 0 ? "UNKNOWN" : "PASS";

  const payload = {
    result,
    issue,
    change_ref: changeRef,
    dry_run: dryRun,
    changed: outcome.changed,
    config_path: config,
    config_source: configSource,
    steps: outcome.steps,
    repos: repoResults,
    failed,
    unknown,
    input_errors: [] as InputError[],
    duration_ms: Date.now() - startedAt,
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  if (failed.length > 0) process.stderr.write(`FAIL: ${failed.join(", ")}\n`);
  if (result === "UNKNOWN") process.stderr.write(`UNKNOWN: ${unknown.join(", ")}\n`);
  return result === "FAIL" ? 2 : result === "UNKNOWN" ? 3 : 0;
}

/** commander 注册：group=dev。 */
export function registerDevFinish(group: Command): void {
  group
    .command("finish")
    .description("开发收尾单入口（contract-hash → check-completion → update-progress → 逐仓 pr-prep；Completion FAIL 不勾选）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
