/**
 * dev pr-prep —— PR Preparation Facts 一段写入（engineer-run-efficiency-optimization-plan P1-1）。
 *
 * 背景：pr_prep 此前由 Engineer 手工多步写入（探测 CLI 帮助 → 先写一次 → 补描述文件 →
 * 重写补齐 description_ref），WNDF-43 Run 实测该段 3.6m / 13 次工具轮。本命令把固定顺序的
 * 确定性管道收敛为一条命令：
 *   读取既有 pr_prep（保留其他仓条目）→ git ls-remote 核候选分支 HEAD == candidate_commit
 *   → 生成/核对 pr-description 文件 → 单条 metadata set 合并写入 → 回读核对。
 * 红线（同 pr materialize）：title / description 语义只有 Engineer 可改——title 原样透传，
 * 描述文件仅在其不存在时按模板搭架，已存在文件一个字节都不改写。
 *
 * 事实契约唯一权威：contracts/references/pr-facts-contract.md（本命令只是写入方）。
 *
 * 用法: rondo dev pr-prep --config <repo-registry.json> --issue <KEY> --repo <repo_key>
 *        --change-ref <ref> --candidate-commit <sha> --title <PR 标题>
 *        [--target-branch <branch>] [--source-branch <branch>] [--description <path>]
 *
 * 判定：
 *   - candidate_commit ≠ 远端分支 HEAD / 分支不存在 / 入参非法 → FAIL（不写 metadata）；
 *   - 同仓旧候选替换须同 source_branch 且旧候选是新候选祖先，否则 FAIL（不写）；直系替换写入有界 supersedes 历史标记，旧 Evidence 不改；
 *   - Issue 不可读、pr_prep 既有值不可解析、根仓/枢纽克隆缺失、回读不一致 → UNKNOWN。
 * 退出码：0 = PASS / 2 = FAIL / 3 = UNKNOWN / 64 用法错误。stdout 只出 JSON，日志走 stderr。
 */

import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Command } from "commander";
import { FailError, UnknownError } from "../../cli/errors.js";
import { logLine as log, markLeafExecuted } from "../../cli/output.js";
import { TOOL_VERSION } from "../../cli/version.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { assertMetadataBudget } from "../../clients/metadata-budget.js";
import { MulticaClient } from "../../clients/multica.js";
import { git, resolveRootTargetBranch } from "../../clients/git.js";
import { absInputPath, resolveRuntimePaths, rootRepoErrorFields, RootRepoError } from "../../clients/runtime-paths.js";
import { devHelp, wantsHelp } from "./contract.js";

interface RepoEntry {
  repo_path: string;
  default_target_branch?: string;
}

interface RegistryConfig extends BaseRegistryConfig {
  registry: Record<string, RepoEntry>;
}

interface PrPrepEntry {
  repo_key: string;
  source_branch: string;
  target_branch?: string;
  candidate_commit: string;
  title: string;
  description_ref?: string;
  /** DL-01：同一 repo_key 被新候选直系替换时保留上一候选（仅 40 位 SHA，有界历史标记）。 */
  supersedes?: string;
}

type FailCode =
  | "invalid_candidate_commit"
  | "repo_key_not_in_registry"
  | "source_branch_not_found"
  | "source_branch_is_target"
  | "source_branch_changed"
  | "candidate_not_descendant"
  | "head_mismatch"
  | "description_file_missing"
  | "description_file_empty"
  | "metadata_budget_exceeded";

export interface PrPrepArgs {
  config: string;
  issue: string;
  repo: string;
  changeRef: string;
  candidateCommit: string;
  title: string;
  targetBranch: string | null;
  sourceBranch: string | null;
  description: string | null;
}
type Args = PrPrepArgs;

const USAGE =
  "用法: rondo dev pr-prep --config <repo-registry.json> --issue <KEY> --repo <repo_key>\n" +
  "  --change-ref <ref> --candidate-commit <sha> --title <PR 标题>\n" +
  "  [--target-branch <branch>] [--source-branch <branch>] [--description <path>]\n";

function parseArgs(argv: string[]): Args {
  // --help/-h：stdout 用法 + exit 0（M5，先例：change resolve-identity）——正常求助不计入业务失败指标
  if (wantsHelp(argv)) {
    process.stdout.write(devHelp("dev pr-prep"));
    process.exit(0);
  }
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i !== -1 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const args: Args = {
    config: get("--config") ?? "",
    issue: get("--issue") ?? "",
    repo: get("--repo") ?? "",
    changeRef: get("--change-ref") ?? "",
    candidateCommit: get("--candidate-commit") ?? "",
    title: get("--title") ?? "",
    targetBranch: get("--target-branch"),
    sourceBranch: get("--source-branch"),
    description: get("--description"),
  };
  if (!args.config || !args.issue || !args.repo || !args.changeRef || !args.candidateCommit || !args.title) {
    process.stderr.write(USAGE);
    process.exit(64);
  }
  // DL-3：入口路径统一绝对化（内部所有读取复用同一解析结果）。
  args.config = absInputPath(args.config);
  if (args.description) args.description = absInputPath(args.description);
  return args;
}

function fail(issue: string, code: FailCode, reasons: string[]): number {
  process.stdout.write(JSON.stringify({ result: "FAIL", tool_version: TOOL_VERSION, issue, code, reasons }, null, 2) + "\n");
  return 2;
}

/** 远端 HEAD 核验：found=false 与 mismatch 都是确定性 FAIL；命令本身失败才是 UNKNOWN。 */
function checkRemoteHead(hub: string, sourceBranch: string): { found: boolean; head: string | null } {
  // 由共享封装设置 Git 子进程 cwd，避免 MXC 中 Git -C 的目录切换失败。
  const cp = git(hub, ["ls-remote", "origin", `refs/heads/${sourceBranch}`]);
  if (cp.status !== 0) {
    throw new UnknownError(`git ls-remote 失败 rc=${cp.status}: ${cp.stderr.trim() || cp.stdout.trim()}（网络/认证问题，未写 metadata）`);
  }
  const line = cp.stdout.split(/\r?\n/).find((l) => l.trim() !== "");
  if (!line) return { found: false, head: null };
  const head = line.split(/\s+/)[0];
  return { found: true, head };
}

/** 当前检出分支名；游离 HEAD 返回 ""。命令失败属环境事实不可确认 → UNKNOWN。 */
function currentBranch(checkout: string): string {
  const cp = git(checkout, ["branch", "--show-current"]);
  if (cp.status !== 0) {
    throw new UnknownError(`git branch --show-current 失败 rc=${cp.status}: ${cp.stderr.trim() || cp.stdout.trim()}（未写 metadata）`);
  }
  return cp.stdout.trim();
}

/** 描述文件：显式路径只核对；默认路径缺失时按模板搭架，已存在不改写（语义归 Engineer）。 */
export function resolveDescriptionFile(
  args: Pick<Args, "description" | "title" | "issue" | "changeRef">,
  openspecRoot: string,
  descSuffix: string,
  ctx: { repoLabel: string; sourceBranch: string; targetBranch: string; tfsId: string },
): { path: string; scaffolded: boolean } | { code: FailCode; reason: string } {
  if (args.description) {
    const p = isAbsolute(args.description) ? args.description : resolve(args.description);
    if (!existsSync(p)) return { code: "description_file_missing", reason: `--description 指定的文件不存在: ${p}` };
    if (statSync(p).size === 0) return { code: "description_file_empty", reason: `--description 指定的文件为空: ${p}` };
    return { path: p, scaffolded: false };
  }
  const p = join(openspecRoot, "changes", args.changeRef, `pr-description-${descSuffix}.md`);
  if (existsSync(p)) {
    if (statSync(p).size === 0) return { code: "description_file_empty", reason: `pr-description 文件为空: ${p}` };
    log(`pr-description 已存在，保留原文: ${p}`);
    return { path: p, scaffolded: false };
  }
  // 模板只搭事实骨架（标题/Issue/仓/分支/Refs 真值）；语义与验证结论由 Engineer 按事实填写，不预填 PASS。
  const template =
    `# ${args.title}\n\n` +
    `> 本文件由 rondo dev pr-prep 按模板搭架（${new Date().toISOString().slice(0, 10)}）；` +
    `语义内容由 Engineer 维护，脚本重跑不覆盖。\n` +
    `> Issue ${args.issue} · 仓库 ${ctx.repoLabel} · 分支 ${ctx.sourceBranch} → ${ctx.targetBranch}\n\n` +
    `## 变更摘要\n\n- （按改动仓/模块列要点，以事实为准）\n\n` +
    `## 验证\n\n- （写实际执行的本地验证命令与结果；未执行勿写通过）\n\n` +
    `## 关联\n\n- Refs: #${ctx.tfsId || "<TFS 工作项 id>"}\n`;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, template, "utf8");
  log(`pr-description 不存在，已按模板搭架: ${p}`);
  return { path: p, scaffolded: true };
}

function parseExistingPrep(raw: string | undefined, issue: string): PrPrepEntry[] {
  if (!raw) return [];
  let prep: unknown;
  try {
    prep = JSON.parse(raw);
  } catch (exc) {
    throw new UnknownError(`Issue ${issue} 的 metadata pr_prep 不是合法 JSON: ${exc}（既有值不可确认，停止不写）`);
  }
  if (!Array.isArray(prep)) {
    throw new UnknownError(`Issue ${issue} 的 metadata pr_prep 不是数组（既有值不可确认，停止不写）`);
  }
  return prep as PrPrepEntry[];
}

const SHA40 = /^[0-9a-f]{40}$/i;

/** DL-01：同仓旧候选替换只允许同一源分支且旧候选是新候选祖先；旧候选仅保留为 supersedes 历史标记。 */
function planCandidateUpdate(
  checkout: string,
  previous: PrPrepEntry | null,
  next: { sourceBranch: string; candidateCommit: string },
): { ok: true; supersedes: string | null } | { ok: false; code: FailCode; reasons: string[] } {
  if (!previous) return { ok: true, supersedes: null };
  if (previous.source_branch && previous.source_branch !== next.sourceBranch) {
    return {
      ok: false,
      code: "source_branch_changed",
      reasons: [
        `pr_prep 同仓旧候选源分支 ${previous.source_branch} != 本次 ${next.sourceBranch}——候选不得跨源分支替换，先人工核对`,
      ],
    };
  }
  const oldCommit = typeof previous.candidate_commit === "string" ? previous.candidate_commit : "";
  if (!SHA40.test(oldCommit)) {
    throw new UnknownError(`Issue 既有 pr_prep 候选提交非法（${String(previous.candidate_commit)}），无法核对祖先关系，停止不写`);
  }
  const oldLower = oldCommit.toLowerCase();
  if (oldLower === next.candidateCommit.toLowerCase()) {
    const inherited = typeof previous.supersedes === "string" && SHA40.test(previous.supersedes)
      ? previous.supersedes.toLowerCase()
      : null;
    return { ok: true, supersedes: inherited };
  }
  const cp = git(checkout, ["merge-base", "--is-ancestor", oldLower, next.candidateCommit]);
  if (cp.status === 0) return { ok: true, supersedes: oldLower };
  if (cp.status === 1) {
    return {
      ok: false,
      code: "candidate_not_descendant",
      reasons: [
        `旧候选 ${oldLower} 不是新候选 ${next.candidateCommit} 的祖先（历史改写/换线）——不自动标记历史，先人工核对分支与提交`,
      ],
    };
  }
  throw new UnknownError(
    `git merge-base --is-ancestor 失败 rc=${cp.status}: ${cp.stderr.trim() || cp.stdout.trim()}（旧候选祖先关系不可确认，未写 metadata）`,
  );
}

function main(rawArgs: string[]): number {
  const startedAt = Date.now();
  const args = parseArgs(rawArgs);
  try {
    if (!/^[0-9a-f]{40}$/i.test(args.candidateCommit)) {
      return fail(args.issue, "invalid_candidate_commit", [
        `candidate_commit 必须是 40 位完整 SHA: ${args.candidateCommit}（pr_prep 物化校验锚点，短 SHA 会在 PR 物化时被阻断）`,
      ]);
    }

    const cfg = loadConfig<RegistryConfig>(args.config, { requireRegistry: true, requireTfs: false });
    // 根仓直付登记（2026-11-18 免 PR 收口路由）：--repo root 登记规格根仓交付。
    // 根仓不在 registry（它是 spec_root_repo，非业务仓）；条目 repo_key 形如
    // root@<source_branch>——多 Engineer 根仓交付各占一键互不覆盖（pr-prep 同键整体替换）。
    // 收敛目标 = 配置 root_target_branch，缺省回落 master（方案 D1/D2）；root@ 条目不建
    // TFS PR，由 pr materialize 跳过、delivery finalize 免 PR 路由直接收敛。
    const rootMode = args.repo === "root";
    const rootTarget = rootMode ? resolveRootTargetBranch(cfg.root_target_branch) : "";
    const repo = rootMode ? undefined : cfg.registry[args.repo];
    if (!rootMode && !repo?.repo_path) {
      return fail(args.issue, "repo_key_not_in_registry", [
        `repo_key ${args.repo} 不在 ${args.config} 的 registry 中（或缺少 repo_path；根仓直付登记用 --repo root）`,
      ]);
    }

    const multica = new MulticaClient(cfg.runtime);
    const issue = multica.getIssue(args.issue);
    const tfsId = issue.metadata?.["tfs.id"] ?? "";

    const paths = resolveRuntimePaths(cfg, { issue, need: ["openspec"] });
    // 平铺布局（硬切换 v1.1 §0 决议②）：业务仓检出与规格根仓同层，位于 Run workdir/<repo_path>；
    // root 模式检出即根仓本身。
    const checkout = rootMode ? paths.rootRepo : join(dirname(paths.rootRepo), repo!.repo_path);
    if (!existsSync(join(checkout, ".git"))) {
      throw new RootRepoError(
        "repo_not_checked_out",
        `${rootMode ? "根仓" : "业务仓"}未检出或不是 git 仓: ${checkout}（先在 Run 内 multica repo checkout 该仓 URL）`,
      );
    }

    // 源分支身份：--source-branch 显式 > TFS 来源默认 feat/<tfs.id>（root 模式不适用该默认，
    // 根仓交付分支纪律同 agent/<slug>/<taskId>）> Multica 原生 Issue 回退到当前检出分支
    //（Run worktree 检出即工程师推送的源分支）。
    let sourceBranch = args.sourceBranch ?? (tfsId && !rootMode ? `feat/${tfsId}` : "");
    if (!sourceBranch) {
      sourceBranch = currentBranch(checkout);
      if (!sourceBranch) {
        throw new UnknownError(`Issue ${args.issue} 缺少 tfs.id，且${rootMode ? "根仓" : "业务仓"}处于游离 HEAD——分支身份不可确认，请显式传 --source-branch`);
      }
      const target = rootMode ? (args.targetBranch ?? rootTarget) : (args.targetBranch ?? repo!.default_target_branch ?? "");
      if (target && sourceBranch === target) {
        return fail(args.issue, "source_branch_is_target", [
          `${rootMode ? "根仓" : "原生 Issue 源分支回退到当前"}检出就是目标分支 ${target}——工程师须在 agent/<slug>/<taskId> 分支上交付`,
        ]);
      }
    }
    // 根仓直付红线兜底：显式 --source-branch 也不得就是收敛目标（回退路径已查，这里补显式传参）。
    if (rootMode && args.sourceBranch && sourceBranch === (args.targetBranch ?? rootTarget)) {
      return fail(args.issue, "source_branch_is_target", [
        `根仓交付源分支不得是收敛目标 ${args.targetBranch ?? rootTarget}——工程师须在 agent/<slug>/<taskId> 分支上交付，由 finalize 免 PR 路由收敛`,
      ]);
    }

    // 1. HEAD 核验（FAIL 即停，零写入）
    const { found, head } = checkRemoteHead(checkout, sourceBranch);
    if (!found) {
      return fail(args.issue, "source_branch_not_found", [
        `远端分支 ${sourceBranch} 不存在（origin，经 ${checkout} 查询）——Engineer 未完成 push 或分支名有误`,
      ]);
    }
    if (head !== args.candidateCommit) {
      return fail(args.issue, "head_mismatch", [
        `远端分支 ${sourceBranch} HEAD(${head}) != candidate_commit(${args.candidateCommit})——候选已落后或未推送最新提交，回流 Lead 判断`,
      ]);
    }
    log(`HEAD 核验一致: ${sourceBranch} @ ${head}`);

    // 2. DL-01：既有同仓候选先核对源分支与祖先关系（FAIL/UNKNOWN 即停，不写描述文件/metadata）
    const effectiveKey = rootMode ? `root@${sourceBranch}` : args.repo;
    const existing = parseExistingPrep(issue.metadata?.["pr_prep"], args.issue);
    const previous = existing.find((e) => e?.repo_key === effectiveKey) ?? null;
    const update = planCandidateUpdate(checkout, previous, {
      sourceBranch,
      candidateCommit: args.candidateCommit,
    });
    if (!update.ok) return fail(args.issue, update.code, update.reasons);
    if (update.supersedes) {
      log(`旧候选 ${update.supersedes} 标记为历史（supersedes），旧 Evidence 保留不改`);
    }

    // 3. 描述文件（生成或核对）
    // root 模式默认文件名按源分支派生（root@<branch> 含 /，不能入文件名；分支名即键，
    // 天然防多根仓交付互相搭架覆盖）。
    const descSuffix = rootMode ? `root-${sourceBranch.replace(/[^A-Za-z0-9._-]/g, "-")}` : args.repo;
    const effectiveTarget = args.targetBranch ?? (rootMode ? rootTarget : undefined);
    const desc = resolveDescriptionFile(args, paths.openspecRoot, descSuffix, {
      repoLabel: rootMode ? "root（根仓直付）" : args.repo,
      sourceBranch,
      targetBranch: (effectiveTarget ?? (rootMode ? "" : (repo?.default_target_branch ?? ""))) || "（未登记默认目标分支）",
      tfsId: /^\d+$/.test(tfsId) ? tfsId : "",
    });
    if ("code" in desc) return fail(args.issue, desc.code, [desc.reason]);
    const descriptionRef = `file:${desc.path}`;

    // 4. 合并写入（保留其他仓条目，同仓条目整体替换；supersedes 为有界历史标记）
    const preserved = existing.filter((e) => e?.repo_key !== effectiveKey);
    const entry: PrPrepEntry = {
      repo_key: effectiveKey,
      source_branch: sourceBranch,
      candidate_commit: args.candidateCommit,
      title: args.title,
      description_ref: descriptionRef,
    };
    if (effectiveTarget) entry.target_branch = effectiveTarget;
    if (update.supersedes) entry.supersedes = update.supersedes;
    const merged = [...preserved, entry];
    const prPrepValue = JSON.stringify(merged);
    // 8KB 已知爆点（MULT-36/TFS 272223）：写入前显式预检，越线 exit 2 并给出 Top 占用键。
    assertMetadataBudget(issue.metadata ?? {}, { pr_prep: prPrepValue }, `Issue ${issue.id} pr_prep`);
    multica.setMetadata(issue.id, "pr_prep", prPrepValue);
    log(`pr_prep 已写入（共 ${merged.length} 条，本仓条目替换/新增，保留 ${preserved.length} 条他仓条目）`);

    // 5. 回读核对
    const after = multica.getIssue(args.issue);
    const readback = parseExistingPrep(after.metadata?.["pr_prep"], args.issue);
    const mine = readback.find((e) => e?.repo_key === effectiveKey);
    const preservedAfter = readback.filter((e) => e?.repo_key !== effectiveKey);
    const fieldMismatch = !mine ||
      mine.source_branch !== entry.source_branch ||
      mine.candidate_commit !== entry.candidate_commit ||
      mine.title !== entry.title ||
      mine.description_ref !== entry.description_ref ||
      (entry.target_branch ?? undefined) !== (mine.target_branch ?? undefined) ||
      (entry.supersedes ?? undefined) !== (mine.supersedes ?? undefined);
    if (fieldMismatch) {
      throw new UnknownError(`pr_prep 回读不一致：本仓条目与写入值不符（写入 ${JSON.stringify(entry)}，回读 ${JSON.stringify(mine ?? null)}）`);
    }
    if (preservedAfter.length !== preserved.length) {
      throw new UnknownError(`pr_prep 回读不一致：他仓条目数 ${preservedAfter.length} != 写入前 ${preserved.length}（疑似并发写冲突，交 Lead 核对）`);
    }

    process.stdout.write(JSON.stringify({
      result: "PASS",
      tool_version: TOOL_VERSION,
      issue: issue.identifier ?? issue.id,
      repo_key: effectiveKey,
      source_branch: sourceBranch,
      head,
      candidate_commit: args.candidateCommit,
      superseded_candidate_commit: update.supersedes,
      description_ref: descriptionRef,
      description_scaffolded: desc.scaffolded,
      pr_prep_size: merged.length,
      preserved_repo_keys: preserved.map((e) => e?.repo_key).filter(Boolean),
      duration_ms: Date.now() - startedAt,
    }, null, 2) + "\n");
    return 0;
  } catch (exc) {
    if (exc instanceof FailError) {
      return fail(args.issue, "metadata_budget_exceeded", [exc.message]);
    }
    if (exc instanceof UnknownError) {
      log(`UNKNOWN: ${exc.message}`);
      const fields = rootRepoErrorFields(exc);
      process.stdout.write(JSON.stringify({
        result: "UNKNOWN",
        tool_version: TOOL_VERSION,
        issue: args.issue,
        reasons: [exc.message],
        ...fields,
        duration_ms: Date.now() - startedAt,
      }, null, 2) + "\n");
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=dev；参数解析沿用同组命令实现以保证契约逐字节等价。 */
export function registerDevPrPrep(group: Command): void {
  group
    .command("pr-prep")
    .description("PR Preparation Facts 一段写入（HEAD 核验 + pr-description + 合并写 + 回读）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      process.exitCode = main(cmd.args);
    });
}
