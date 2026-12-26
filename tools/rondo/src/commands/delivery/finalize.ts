/**
 * delivery finalize — PR 收口、对账与最终完成（02 §11.3 / §12 的确定性投影）。
 *
 * 收编说明（裁决 D3 修订）：自 rondo 收编起，实现位置为 @winning/skill-flow 包内
 * commands/delivery/finalize.ts，原 projects/multica/workspace-skills/finalize-delivery/scripts/
 * finalize-delivery.ts 路径在迁移窗口期保持有效。
 *
 * 调用方：Delivery Lead（由 PR Status Sync 的 rondo delivery handoff 交接评论唤醒的项目 Issue Run）
 *         或 Delivery Lead 手动触发。
 * 前置：Issue metadata 齐备（tfs.id / analysis.change_ref / analysis.gate.result /
 *       analysis.human_approval / verify_agent.required / current_pr，
 *       契约见 references/finalize-facts-contract.md）。
 *
 * D3-B（2026-11-10）：本命令只负责 Delivery 的工程/Multica 收口。
 *   --phase prepare：核实 PR / 工程交付，执行 OpenSpec Archive、根仓提交推送，保留 finalize.pending。
 *   Delivery Lead 在同一项目 Run 内调用 rondo tfs writeback（独立 TFS Work Item/Task 管理能力）。
 *   --phase complete：必须确认前述外部 TFS Writeback 完整成功，然后 Summary、Issue done、清 pending。
 * 本命令不创建 TFS 子任务，不估时，不写 TFS Work Item 管理字段。
 *
 * 幂等纪律（02 §12.4.2/§12.4.3）：每步先回读当前事实再补缺失项；不凭上轮日志认定成功；
 * 不做补偿回滚；Issue 已 done 且 pending 残留时仅核对并清 pending。
 *
 * 用法：rondo delivery finalize --phase prepare|complete --issue <KEY|id> --config <repo-registry.json> [--root-repo <path>（仅本地测试/应急）] [--summary-parent <评论ID>]
 * `--summary-parent`：comment-triggered Run 的触发评论 ID（平台每轮 user message 给出 `--parent`），
 * Complete 的 Final Summary 以此评论为 `--parent` 回复；缺省发顶层评论（指派/交接触发场景）。
 * 根仓路径（硬切换 v1.1 §0 决议②）：默认 = Run 清单 spec_root_repo 匹配项的检出目录
 * （--root-repo / MULTICA_ROOT_REPO 可覆盖）；解析失败一律 UNKNOWN（exit 3），零写入，不回退旧静态路径。
 * 退出码：0 PASS / 2 FAIL（明确条件不满足）/ 3 UNKNOWN / 64 用法错误。stdout 只出 JSON；日志走 stderr。
 */

import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Command } from "commander";
import { FailError, UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { runChain, type ChainStep } from "../../cli/chain.js";
import { runCommand } from "../../clients/spawn.js";
import { mergeToBranch, resolveRootTargetBranch, unpushedCount } from "../../clients/git.js";
import { loadConfig, type BaseRegistryConfig, type RuntimeConfig } from "../../clients/config.js";
import { MulticaClient } from "../../clients/multica.js";
import { TfsClient } from "../../clients/tfs.js";
import { resolveRuntimePaths, rootRepoErrorFields, type RuntimePaths } from "../../clients/runtime-paths.js";
import {
  analysisSourceBranch,
  planRequiredCheckouts,
  readRunManifestForCheckouts,
  type RequiredCheckoutEntry,
  type RequiredCheckoutSpec,
} from "../../clients/required-checkouts.js";
import { classifyTfsType } from "../analysis/facts.js";
import { verifyTfsWriteback } from "../tfs/writeback.js";
import { assertStableChangeRef, readChangeSchema, sourceSchemaViolation, nativeSourceSchemaViolation, changeKindSchemaViolation, CHANGE_KINDS } from "../analysis/change-schema.js";
import { assertProjectedVerifyDecision } from "./verify-decision.js";
import { computeContractFiles, touchedCapabilities } from "./contract-files.js";
import { assertCurrentEvidence } from "./current-evidence.js";
import { isDirectBugDelivery, assertBugFinalizationFacts, bugDeliveryDigest, assertMergedBugSource } from "../bug/finalize-facts.js";
import { cmdRelease } from "../tfs/release.js";
import { FailError as TfsFailError, UnknownError as TfsUnknownError } from "../../tfs/client.js";

interface RegistryConfig extends BaseRegistryConfig {
  runtime: RuntimeConfig;
  registry: Record<string, { repo_path: string; tfs_repo?: string; tfs_project?: string; default_target_branch?: string }>;
}

interface CurrentPrEntry {
  repo_key: string;
  pr_id: number;
  pr_url: string;
  source_branch: string;
  target_branch: string;
}

interface StepResult { status: "done" | "skipped" | "failed" | "unknown"; detail?: unknown }

/** 内置收口回派判定（纯函数，单测可直测）：tfsId 形态 + sync-config 可达性 → skip/unknown/run。
 *  未知一律 unknown 显性记录，绝不伪装 NOOP（2026-11-30 教训：agent 把"配置缺失"误判"个人工作区"）。 */
export function planBuiltinRelease(tfsId: string, syncConfigExists: boolean): { action: "skip" | "unknown" | "run"; reason: string } {
  const id = tfsId.trim();
  if (id === "") return { action: "skip", reason: "无 tfs.id（非 TFS 来源项），收口回派不适用" };
  if (!/^\d+$/.test(id)) return { action: "unknown", reason: `tfs.id 非法（${id}），收口回派未执行` };
  if (!syncConfigExists) return { action: "unknown", reason: "sync-config.json 不可达（--config 同目录兄弟文件缺失），收口回派未执行" };
  return { action: "run", reason: "" };
}

/** 内置收口回派（方案 §3.2 法定时刻①；2026-11-30 autopilot 环境缺口修复）：
 *  sync-config 解析 = --config 同目录兄弟文件（delivery/config/sync-config.json，
 *  渲染层与 platform-sync 同源双写，绑定 delivery 的 agent 天然可达）。
 *  代码强制、不经 agent 判断；release 失败不阻断 Complete（不否定已落账的 TFS 收口），
 *  但 failed/unknown 显性写进 steps——残留绝不允许被汇报吞掉。 */
async function builtinRelease(registryConfigPath: string, tfsId: string): Promise<StepResult> {
  const id = tfsId.trim();
  const syncConfigPath = join(dirname(registryConfigPath), "sync-config.json");
  const manual = `需人工核对，或手动执行 rondo tfs release --id ${id || "<tfs-id>"} --config <bot 语境 sync-config>`;
  const plan = planBuiltinRelease(tfsId, existsSync(syncConfigPath));
  if (plan.action === "skip") return { status: "skipped", detail: plan.reason };
  if (plan.action === "unknown") return { status: "unknown", detail: `${plan.reason}——${manual}` };
  try {
    const r = await cmdRelease({ id: Number(id), config: syncConfigPath, dryRun: false });
    if (r.skipped) return { status: "skipped", detail: String(r.skipped) };
    return r.changed
      ? { status: "done", detail: `摘 multica:running${r.remove_pr_review ? "+pr_review" : ""} + 回派 ${String(r.return_to)}（回读一致）` }
      : { status: "skipped", detail: "无变化（running/pr_review 不在位且 AssignedTo 已是回寄地址）" };
  } catch (exc) {
    if (exc instanceof TfsFailError) return { status: "failed", detail: `${exc.message}——${manual}` };
    if (exc instanceof TfsUnknownError || exc instanceof UnknownError) {
      return { status: "unknown", detail: `${exc instanceof Error ? exc.message : String(exc)}——${manual}` };
    }
    throw exc;
  }
}

function log(msg: string): void { process.stderr.write(msg + "\n"); }

// --- git 封装（根仓/枢纽仓直接操作） ---
function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = runCommand(["git", ...args], cwd);
  return r;
}

function gitOk(cwd: string, args: string[], what: string): string {
  const r = git(cwd, args);
  if (r.status !== 0) throw new UnknownError(`${what} 失败: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout.trim();
}

// --- 各步骤 ---

function requireRepo(cfg: RegistryConfig, repoKey: string, needTfs = false): RegistryConfig["registry"][string] {
  const repo = cfg.registry[repoKey];
  if (!repo) throw new FailError(`repo_key 未登记: ${repoKey}`);
  if (typeof repo.repo_path !== "string" || repo.repo_path === "." || repo.repo_path === ".."
    || repo.repo_path.trim() !== repo.repo_path || isAbsolute(repo.repo_path) || /[<>:"/\\|?*\0]/.test(repo.repo_path)) {
    throw new FailError(`${repoKey} 的 repo_path 不是根仓直接子目录: ${String(repo.repo_path)}`);
  }
  if (needTfs && (!repo.tfs_repo || !repo.tfs_project)) {
    throw new FailError(`${repoKey} 缺少 tfs_repo/tfs_project 交付配置，不能执行 PR/TFS 操作`);
  }
  return repo;
}

/** PR Transition Gate（02 §12.1）：逐仓回核终态与身份。全部 completed 才放行。 */
async function prTransitionGate(
  tfs: TfsClient, cfg: RegistryConfig, prs: CurrentPrEntry[],
  expectedSourceCommits?: Map<string,string>,
): Promise<void> {
  const notCompleted: unknown[] = [];
  for (const entry of prs) {
    const repo = requireRepo(cfg, entry.repo_key, true);
    const got = await tfs.run(
      ["pr", "get", "--repo", repo.tfs_repo as string, "--id", String(entry.pr_id), "--project", repo.tfs_project as string],
      `回核 PR #${entry.pr_id}(${entry.repo_key})`,
    ) as { found?: boolean; status?: string; sourceBranch?: string; targetBranch?: string; sourceCommitId?: string | null };
    if (got.found === false) {
      throw new UnknownError(`${entry.repo_key}: 已登记 PR #${entry.pr_id} 外部查无（身份不可确认，交 Lead）`);
    }
    if (got.sourceBranch !== entry.source_branch || got.targetBranch !== entry.target_branch) {
      throw new UnknownError(`${entry.repo_key}: PR #${entry.pr_id} 分支事实与登记不符（${got.sourceBranch}→${got.targetBranch} vs ${entry.source_branch}→${entry.target_branch}）`);
    }
    if (got.status === "abandoned") {
      throw new UnknownError(`${entry.repo_key}: PR #${entry.pr_id} 已 abandoned——finalize 不处理 abandoned 路径（02 §11.2，等 Human Decision）`);
    }
    if (got.status !== "completed") {
      notCompleted.push({ repo_key: entry.repo_key, pr_id: entry.pr_id, status: got.status });
    }
    if (got.status === "completed" && expectedSourceCommits) {
      const expected = expectedSourceCommits.get(entry.repo_key);
      // TFS 2018 sometimes omits the underlying lastMergeSourceCommit:
      // without it, no one may assert the reviewed candidate was merged.
      assertMergedBugSource(entry.repo_key, got.sourceCommitId, expected);
    }
  }
  if (notCompleted.length > 0) {
    throw new FailError(`存在未完成 PR（等待合并，不属异常）: ${JSON.stringify(notCompleted)}`);
  }
}

interface CheckoutFields {
  required_checkouts: RequiredCheckoutEntry[];
  next_commands: string[];
}

const EMPTY_CHECKOUT_FIELDS: CheckoutFields = { required_checkouts: [], next_commands: [] };

/** 收口所需检出清单（只读 O4）：根仓 + current_pr 各业务仓；无凭据 URL 与缺检命令。 */
function planFinalizeCheckouts(
  cfg: RegistryConfig, paths: RuntimePaths, md: Record<string, unknown>, prs: readonly CurrentPrEntry[],
): CheckoutFields {
  const snapshot = readRunManifestForCheckouts();
  const specs: RequiredCheckoutSpec[] = [];
  const rootName = typeof cfg.spec_root_repo === "string" ? cfg.spec_root_repo.trim() : "";
  if (rootName) {
    specs.push({
      repo_key: "root", role: "root", repo_path: rootName,
      checkout_path: paths.rootRepo, ref: analysisSourceBranch(md),
    });
  }
  for (const entry of prs) {
    const repo = cfg.registry[entry.repo_key];
    if (!repo || typeof repo.repo_path !== "string" || repo.repo_path.trim() === "") continue;
    specs.push({
      repo_key: entry.repo_key, role: "business", repo_path: repo.repo_path.trim(),
      checkout_path: join(dirname(paths.rootRepo), repo.repo_path.trim()), ref: null,
    });
  }
  const plan = planRequiredCheckouts({ specs, resources: snapshot.resources, manifestPath: snapshot.manifestPath });
  return { required_checkouts: plan.required_checkouts, next_commands: plan.next_commands };
}

/** delivery finalize --phase all --dry-run：只读计算收口所需检出（失败静默空，不改变 dry-run 语义）。 */
function dryRunCheckoutFields(args: Record<string, string>): Record<string, unknown> {
  try {
    const cfg = loadConfig<RegistryConfig>(args.config);
    const client = new MulticaClient(cfg.runtime);
    const issue = client.getIssue(args.issue);
    const md = issue.metadata ?? {};
    let prs: CurrentPrEntry[] = [];
    if (md.current_pr) {
      try {
        const parsed = JSON.parse(md.current_pr) as unknown;
        if (Array.isArray(parsed)) prs = parsed as CurrentPrEntry[];
      } catch { /* 非法 current_pr 留给 prepare 判定 */ }
    }
    const paths = resolveRuntimePaths(cfg, { issue, rootRepoArg: args["root-repo"], need: ["openspec"] });
    return { ...planFinalizeCheckouts(cfg, paths, md as Record<string, unknown>, prs) };
  } catch (exc) {
    return { ...EMPTY_CHECKOUT_FIELDS, ...rootRepoErrorFields(exc) };
  }
}

/**
 * 合并后工作区对账（02 §12.2 的每任务 worktree 形态，硬切换 v1.1 §0 决议②）：
 * 对该 Run 检出的业务仓 fetch --prune + 核对 origin/<target> 可达；源分支远端删除（Q7 已验证
 * daemon 凭据 delete 权限）。不要求本地 switch、无 worktree 回收——Run workdir 由平台生命周期管理。
 */
function reconcileWorkspace(cfg: RegistryConfig, paths: RuntimePaths, issueKey: string, entry: CurrentPrEntry): Record<string, unknown> {
  const repo = requireRepo(cfg, entry.repo_key);
  const checkout = join(dirname(paths.rootRepo), repo.repo_path);
  if (!existsSync(join(checkout, ".git"))) {
    throw new UnknownError(`业务仓未检出: ${checkout}（先在 Run 内 multica repo checkout 该仓 URL）`);
  }
  const detail: Record<string, unknown> = { repo_key: entry.repo_key, checkout };
  gitOk(checkout, ["fetch", "origin", "--prune"], `fetch(${entry.repo_key})`);

  // 核对合并目标远端可达（PR completed 的外部事实回核；不要求本地切换对齐）
  const targetRef = git(checkout, ["rev-parse", "--verify", `refs/remotes/origin/${entry.target_branch}`]);
  if (targetRef.status !== 0) {
    throw new UnknownError(`业务仓 origin/${entry.target_branch} 不可达（${entry.repo_key}）——PR 已 completed 但远端 target 无法回核，交人工核对`);
  }
  detail.target_reachable = entry.target_branch;

  // 源分支清理：远端删除（绝不本地 -D，02 §12.2）；远端已不存在 → 幂等跳过。
  // 删除失败（权限拒绝/保护策略/瞬时网络）降级为告警不阻断收口——合并已完成，源分支只是耗材；
  // 失败前做一次即时重试，并回读远端吸收"响应丢失但实际已删"的幂等情形（2026-12-08 MULT-41：
  // TF401027 ForcePush 曾把 Prepare 打成 blocked）。残留分支写入 delivery.branch_cleanup，
  // 由完成摘要显性列出待清理。
  const remoteSrc = git(checkout, ["ls-remote", "--heads", "origin", entry.source_branch]);
  detail.source_branch = entry.source_branch;
  if (remoteSrc.status === 0 && remoteSrc.stdout.trim() !== "") {
    let deleted = false;
    let lastError = "";
    for (let attempt = 1; attempt <= 2 && !deleted; attempt++) {
      const del = git(checkout, ["push", "origin", "--delete", entry.source_branch]);
      if (del.status === 0) {
        deleted = true;
        break;
      }
      lastError = del.stderr.trim().slice(0, 300);
      // 回读远端：并发删除/响应丢失时按幂等成功处理。
      const gone = git(checkout, ["ls-remote", "--heads", "origin", entry.source_branch]);
      if (gone.status === 0 && gone.stdout.trim() === "") {
        deleted = true;
        break;
      }
      if (attempt < 2) log(`push --delete 失败，回核远端后重试一次（${entry.repo_key}/${entry.source_branch}）: ${lastError}`);
    }
    if (deleted) {
      detail.source_branch_deleted = true;
    } else {
      log(`WARN: 业务仓源分支删除失败（降级为告警，不阻断收口）: ${entry.repo_key}/${entry.source_branch}: ${lastError}`);
      detail.source_branch_deleted = "skipped_failed";
      detail.source_branch_delete_error = lastError;
    }
  } else {
    detail.source_branch_deleted = "skipped_not_exists";
  }
  return detail;
}

/** 定位 Change 目录：未归档取 changes/<ref>；已归档取 changes/archive/*<ref>（幂等恢复）。
 * 冻结契约明示的既定例外：本函数内联保留，不改用 change resolve-identity。
 * （导出供 tfs writeback 复用：PR 通过后 tasks.md / evidence 可能已随归档移动。） */
export function resolveChangeDir(paths: RuntimePaths, changeRef: string): { dir: string; archived: boolean } {
  assertStableChangeRef(changeRef);
  const live = join(paths.openspecRoot, "changes", changeRef);
  if (existsSync(live)) return { dir: live, archived: false };
  const archiveRoot = join(paths.openspecRoot, "changes", "archive");
  if (existsSync(archiveRoot)) {
    const hits = readdirSync(archiveRoot).filter((d) => d === changeRef || d.endsWith(`-${changeRef}`));
    if (hits.length > 1) throw new UnknownError(`归档 Change 身份不唯一（${changeRef}）：${hits.join(", ")}`);
    if (hits.length === 1) return { dir: join(archiveRoot, hits[0]), archived: true };
  }
  throw new UnknownError(`Change 目录不可确认：changes/${changeRef} 与 archive 中均不存在`);
}

/** Delivery Completion Gate（02 §12.3 的机器可判定子集）。
 * 尾部追加 M2.2 contract_binding 检查（Evidence↔契约哈希绑定）；既有 5 项检查原样在前。 */
export function deliveryCompletionGate(
  cfg: RegistryConfig,
  md: Record<string, string>,
  issueStatus: string | undefined,
  changeDir: string,
  changeRef: string,
  context?: { rootRepo: string; issueKey: string },
): void {
  if (md["analysis.gate.result"] !== "PASS") {
    throw new FailError(`analysis.gate.result != PASS（实际 ${md["analysis.gate.result"] ?? "缺失"}）`);
  }
  // Never decide from Analyst Recommendation: the effective, Human-approved decision
  // must already be projected and consistent with its approval source.
  if (assertProjectedVerifyDecision(md)) {
    // Verify Agent execution / Evidence Gate is not implemented in the current runtime.
    // Fail closed even if an unrelated or stale verification.result happens to exist.
    throw new UnknownError("verify_agent.required=true，但当前尚无可确认的 Independent Verification PASS；禁止 Finalize");
  }
  if (issueStatus === "blocked") {
    throw new FailError("Issue 当前为 blocked（存在未解除阻塞）");
  }
  // tasks.md 勾选事实：任何未勾选项 → FAIL（checkbox 缺失可确定性 FAIL，02 §8）
  const tasksPath = join(changeDir, "tasks.md");
  if (!existsSync(tasksPath)) throw new UnknownError(`tasks.md 不存在: ${tasksPath}`);
  const unchecked = readFileSync(tasksPath, "utf8").split("\n").filter((l) => /^\s*-\s*\[ \]/.test(l));
  if (unchecked.length > 0) {
    throw new FailError(`tasks.md 存在 ${unchecked.length} 个未勾选任务（首个: ${unchecked[0].trim().slice(0, 120)}）`);
  }

  // 活跃/归档目录均支持；运行入口显式传入根仓，独立 Gate 调用按标准 Change 路径解析。
  const rootRepo = context?.rootRepo ?? resolve(changeDir, basename(dirname(changeDir)) === "archive" ? "../../../.." : "../../..");
  assertCurrentEvidence(cfg.registry ?? {}, md, changeDir, changeRef, rootRepo, context?.issueKey);

}

interface BranchCleanupWarning {
  repo_key: string;
  source_branch: string;
  error?: string;
}

/** 读取 Prepare 落账的源分支清理告警（字段残缺时忽略，不影响收口）。 */
function readBranchCleanup(raw: unknown): BranchCleanupWarning[] {
  if (typeof raw !== "string" || raw === "") return [];
  try {
    const parsed = JSON.parse(raw) as { skipped?: unknown };
    if (!Array.isArray(parsed.skipped)) return [];
    return parsed.skipped.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const entry = item as Record<string, unknown>;
      if (typeof entry.repo_key !== "string" || typeof entry.source_branch !== "string") return [];
      return [{
        repo_key: entry.repo_key,
        source_branch: entry.source_branch,
        ...(typeof entry.error === "string" && entry.error ? { error: entry.error } : {}),
      }];
    });
  } catch {
    return [];
  }
}

/**
 * Final Summary 评论写入。comment-triggered Run 的评论只能回复其触发评论
 * （multica CLI：omitting --parent is rejected）；调用方通过 `--summary-parent`
 * 显式传入本 Run 的触发评论 ID（平台在每轮 user message 中给出 `--parent` 值）。
 * 未提供时按旧行为发顶层评论。
 */
function writeSummaryComment(client: MulticaClient, issueId: string, textFile: string,
  summaryParent?: string): string {
  return client.addComment(issueId, textFile, { parent: summaryParent?.trim() || undefined });
}

/** Final Summary：结构化事实模板渲染（非 LLM），评论 ID 回写防重复（02 §12.4.3）。
 * 免 PR 路由（纯根仓直付）无 PR 表，改列根仓交付收敛事实。 */
function renderSummary(issueKey: string, tfsId: string, tfsUrl: string, changeRef: string,
  prs: CurrentPrEntry[], rootDeliveries: RootDelivery[] = [],
  branchCleanup: BranchCleanupWarning[] = []): string {
  const sections: string[] = [];
  if (prs.length > 0) {
    const prLines = prs.map((p) => `| ${p.repo_key} | #${p.pr_id} | ${p.source_branch} → ${p.target_branch} | ${p.pr_url} |`).join("\n");
    sections.push([`| 仓 | PR | 分支 | 链接 |`, `|---|---|---|---|`, prLines].join("\n"));
  }
  if (rootDeliveries.length > 0) {
    const rootLines = rootDeliveries.map((d) => `| 根仓（免 PR 直付） | ${d.source_branch} | \`${d.candidate_commit.slice(0, 8)}\` | mergeToBranch 收敛后归档 |`).join("\n");
    sections.push([`| 交付 | 源分支 | 候选提交 | 收口方式 |`, `|---|---|---|---|`, rootLines].join("\n"));
  }
  if (branchCleanup.length > 0) {
    const lines = branchCleanup.map((w) =>
      `> - ${w.repo_key}: \`${w.source_branch}\`${w.error ? `（${w.error.slice(0, 160)}）` : ""}`);
    sections.push([
      `> ⚠ 源分支清理告警（不阻断交付）：以下已合并源分支未能删除，请后续清理。`,
      ...lines,
    ].join("\n"));
  }
  return [
    `## 交付完成摘要（finalize-delivery）`,
    ``,
    `- Delivery Issue：${issueKey}`,
    `- TFS 工作项：#${tfsId}${tfsUrl ? `（${tfsUrl}）` : ""}`,
    `- OpenSpec Change：\`${changeRef}\`（已归档）`,
    ``,
    ...sections,
    ``,
    `> 本摘要由 finalize-delivery.ts 模板化生成，只陈述已确认事实（02 §12.4）。`,
  ].join("\n");
}

/** NUL 分隔保留中文、空格和箭头文件名；重命名检查两侧，未跟踪目录展开到文件。 */
function porcelainPaths(cwd: string): string[] {
  const r = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (r.status !== 0) throw new UnknownError(`读取根仓工作区状态失败: ${r.stderr.trim()}`);
  const paths: string[] = [];
  const entries = r.stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) paths.push(entries[++i]);
  }
  return paths;
}

/** 暂存区必须全仓检查：限定 add 路径并不能排除用户此前已经暂存的其他文件。 */
function assertArchiveIndex(root: string, allowed: (path: string) => boolean): string[] {
  const staged = gitPaths(root, ["diff", "--cached", "--name-only", "--no-renames", "-z"], "核对根仓暂存区");
  const foreign = staged.filter(p => !allowed(p));
  if (foreign.length) {
    throw new UnknownError(`根仓暂存区存在本 Change 之外的内容（拒绝夹带提交，保留暂存现场）: ${foreign.slice(0, 5).join(", ")}`);
  }
  return staged;
}

/** 路径输出不能 trim，否则前导空格会把范围外路径误判为 openspec 内路径。 */
function gitPaths(root: string, args: string[], what: string): string[] {
  const result = git(root, args);
  if (result.status !== 0) throw new UnknownError(`${what} 失败: ${result.stderr.trim()}`);
  return result.stdout.split("\0").filter(Boolean);
}

/** push 发送提交历史而非路径：逐个核对待推送提交，不能用最终净差异掩盖先改后还原。 */
function assertArchiveCommits(root: string, upstream: string, allowed: (path: string) => boolean): void {
  const commits = gitOk(root, ["rev-list", "--parents", `${upstream}..HEAD`], "核对待推送提交").split("\n").filter(Boolean);
  for (const entry of commits) {
    const [sha, ...parents] = entry.split(" ");
    if (parents.length > 1) throw new UnknownError(`待推送提交 ${sha} 是合并提交，无法确认仅属于本 Change（保留现场）`);
    const paths = gitPaths(root, ["diff-tree", "--root", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", sha], "核对提交范围");
    const foreign = paths.filter(p => !allowed(p));
    if (foreign.length) throw new UnknownError(`待推送提交 ${sha} 包含本 Change 之外的改动（拒绝推送）: ${foreign.slice(0, 5).join(", ")}`);
  }
}

/** 只做安全快进；分叉不 rebase、不 stash，保留本地提交、索引及运行时文件。 */
function syncArchiveBranch(root: string, branch: string, allowed: (path: string) => boolean): void {
  if (gitOk(root, ["symbolic-ref", "--short", "HEAD"], "核对根仓分支") !== branch) {
    throw new UnknownError("归档期间根仓分支已变化（保留现场，停止推进）");
  }
  const upstream = `refs/remotes/origin/${branch}`;
  gitOk(root, ["fetch", "origin", `refs/heads/${branch}:${upstream}`], "刷新根仓远端分支");
  const [ahead, behind] = gitOk(root, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`], "核对根仓分支关系")
    .split(/\s+/).map(Number);
  if (ahead > 0 && behind > 0) {
    throw new UnknownError(`根仓分支 ${branch} 已分叉（本地领先 ${ahead}、落后 ${behind}；保留提交与工作区，停止自动收口）`);
  }
  assertArchiveCommits(root, upstream, allowed);
  const staged = assertArchiveIndex(root, allowed);
  if (behind > 0) {
    if (staged.length) throw new UnknownError("根仓需要快进但暂存区非空（保留暂存内容，停止自动收口）");
    gitOk(root, ["merge", "--ff-only", "--no-autostash", upstream], "根仓安全快进（失败保留本地改动）");
  }
}

/** Route Archive：安全快进 → 保存本 Change → 原生归档 → 限定提交/推送。
 * openspec 外未暂存改动允许保留；外来暂存项和无关 OpenSpec 修改仍拒绝。
 * 对齐后与归档后复核契约；分叉保留现场，不自动改写历史或暂存用户文件。
 * targetBranch = 规格根仓收敛分支（配置 root_target_branch，缺省 master——方案 D2）。 */
export function routeArchive(paths: RuntimePaths, issueKey: string, changeRef: string, tfsId: string, targetBranch: string): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  const root = paths.rootRepo;
  // §4.6（2026-10-19 实证缺陷修复）：fetch/push 目标 = 当前检出分支。硬编码 master 曾在 dev 检出下
  // 静默假成功（rev-list origin/master..HEAD 永≠0 → push origin master NO-OP → pushed:true，
  // dev 上的归档提交从未推送）。
  const branchRes = git(root, ["symbolic-ref", "--short", "HEAD"]);
  if (branchRes.status !== 0 || !branchRes.stdout.trim()) {
    throw new UnknownError("根仓处于 detach HEAD 或无法探测当前分支（无法确定 push 目标）");
  }
  const branch = branchRes.stdout.trim();
  detail.branch = branch;
  const liveDir = join(paths.openspecRoot, "changes", changeRef);
  const changePrefix = `openspec/changes/${changeRef}/`;
  // M2.5：specs 白名单收窄为本 Change 触及的 capability；未触及的 specs/ 改动按 foreign 拒绝
  const current = resolveChangeDir(paths, changeRef);
  const caps = touchedCapabilities(current.dir);
  // 移动成功而提交前中断时，白名单检查前就必须识别本 Change 的唯一归档目录。
  let archivePrefix: string | null = current.archived
    ? `openspec/changes/archive/${current.dir.split(/[\\/]/).pop()}/` : null;
  // 白名单前缀判定（porcelainPaths 已 -uall 展开目录折叠，全部条目都是完整文件路径，纯前缀匹配）
  const allowed = (p: string): boolean =>
    [changePrefix, ...(archivePrefix !== null ? [archivePrefix] : []), ...caps.map((c) => `openspec/specs/${c}/`)]
      .some((pre) => p.startsWith(pre));

  // 仅放宽 openspec 外未暂存改动；暂存区的检查不受目录过滤影响。
  const checkWorkspace = (): string[] => {
    const changed = porcelainPaths(root);
    const foreign = changed.filter(p => (p === "openspec" || p.startsWith("openspec/")) && !allowed(p));
    if (foreign.length) throw new UnknownError(`根仓工作区存在本 Change 之外的改动（拒绝夹带提交）: ${foreign.slice(0, 5).join(", ")}`);
    assertArchiveIndex(root, allowed);
    return changed;
  };
  checkWorkspace();
  // 新增本地提交之前同步，避免“先保存再拉取”制造本可避免的分叉。
  const preHash = JSON.stringify(computeContractFiles(current.dir).files);
  syncArchiveBranch(root, branch, allowed);
  const aligned = resolveChangeDir(paths, changeRef);
  if (aligned.dir !== current.dir || JSON.stringify(computeContractFiles(aligned.dir).files) !== preHash) {
    throw new UnknownError("根仓对齐后契约文件或归档位置漂移（此前 completion_gate PASS 失效，须重新核验）");
  }
  const before = checkWorkspace();

  // 幂等：已归档（change 目录不在、archive 在）→ 跳过 archive，只核对 commit/push
  const alreadyArchived = current.archived;
  if (alreadyArchived) {
    detail.archive = "skipped_already_archived";
  } else {
    // A. 先提交本 Change 工件（保存优先于归档）：before 中 changePrefix 子集非空才提交
    const artifactPaths = before.filter((p) => p.startsWith(changePrefix));
    if (artifactPaths.length > 0) {
      // 保存工件使用更窄的范围，主规格已有暂存项也不能混入该次提交。
      assertArchiveIndex(root, p => p.startsWith(changePrefix));
      gitOk(root, ["add", "-A", "--", changePrefix], "暂存本 Change 工件");
      assertArchiveIndex(root, p => p.startsWith(changePrefix));
      gitOk(root, ["commit", "-m", `finalize: ${changeRef} (${issueKey} / tfs ${tfsId})`], "提交本 Change 工件");
      detail.artifacts_committed = artifactPaths.length;
    }

    // B. 原生归档后重新核对目录与契约哈希。
    const arc = runCommand(["openspec", "archive", changeRef, "--yes", "--json"], root);
    if (arc.status !== 0) {
      throw new UnknownError(`openspec archive 失败 rc=${arc.status}: ${(arc.stderr || arc.stdout).trim().slice(0, 500)}`);
    }
    // 回读确认归档事实（不只看退出码，02 §12.4.1）
    if (existsSync(liveDir)) throw new UnknownError(`archive 返回成功但 ${changeRef} 仍在 changes/ 下（结果不可确认）`);
    const resolved = resolveChangeDir(paths, changeRef);
    if (!resolved.archived) throw new UnknownError(`archive 后未在 archive/ 找到 ${changeRef}（结果不可确认）`);
    archivePrefix = `openspec/changes/archive/${resolved.dir.split(/[\\/]/).pop()}/`;
    if (JSON.stringify(computeContractFiles(resolved.dir).files) !== preHash) {
      throw new UnknownError(`归档快照契约哈希与归档前不一致（归档结果不可确认，交 Lead 核对）`);
    }
    detail.archive = resolved.dir;
  }

  // 提交：只 add 本 Change 相关路径（allowed 已按 M2.5 收窄）；禁 git add .（02 §12.4.1）
  const after = checkWorkspace();
  const commitPaths = after.filter(allowed);
  if (commitPaths.length > 0) {
    gitOk(root, ["add", "-A", "--", ...commitPaths], "暂存归档改动");
    assertArchiveIndex(root, allowed);
    // 原生 Issue 无 tfs.id，提交信息按来源标注
    const tfsLabel = tfsId ? `tfs ${tfsId}` : "native";
    gitOk(root, ["commit", "-m", `archive: ${changeRef} (${issueKey} / ${tfsLabel})`], "根仓提交");
    detail.committed = commitPaths.length;
  } else {
    detail.committed = "skipped_no_changes";
  }

  // push 失败先回读远端：已接受则幂等成功，分叉则停止，其余有界重试 ≤3。
  for (let attempt = 1; ; attempt++) {
    checkWorkspace();
    syncArchiveBranch(root, branch, allowed);
    const archived = resolveChangeDir(paths, changeRef);
    if (!archived.archived || JSON.stringify(computeContractFiles(archived.dir).files) !== preHash) {
      throw new UnknownError("推送前归档契约漂移（保留现场，停止后续收口）");
    }
    // 首推分支（origin/<branch> 不存在）由 unpushedCount 按"全部未推送"处理，不再 UNKNOWN。
    if (unpushedCount(root, branch) === "0") { detail.pushed = true; break; }
    const push = git(root, ["push", "origin", branch]);
    if (push.status === 0) { detail.pushed = true; break; }
    if (attempt >= 3) {
      throw new UnknownError(`根仓 push 失败（已重试 ${attempt} 次）: ${push.stderr.trim().slice(0, 300)}（本地 Commit 保留，恢复时只补 push）`);
    }
    log(`push 失败，回核远端后决定是否重试（第 ${attempt} 次；本地 Commit 保留）`);
  }

  // 收敛分支合并（master-convergence-plan 第二次合并）：归档提交合入远端收敛分支。
  // 此后 analysis.source 固定 commit 锚在收敛分支祖先链，analyst/engineer 的
  // agent 分支成为可删耗材；ff 优先、非 ff merge commit，禁 rebase（pin 完整性）。
  const headCommit = gitOk(root, ["rev-parse", "HEAD"], "读取归档后 HEAD");
  detail.master_merge = mergeToBranch(root, headCommit, targetBranch, `归档收敛 ${targetBranch}(${issueKey})`);
  return detail;
}

// --- 免 PR 收口路由（2026-11-18）：纯根仓交付（OpenSpec/文档类 Change）不建业务仓 PR ---

/** 根仓直付登记条目（dev pr-prep --repo root 写入，repo_key = root@<source_branch>）。 */
interface RootDelivery {
  repo_key: string;
  source_branch: string;
  candidate_commit: string;
}

/** 解析 pr_prep 中的 root@ 条目；pr_prep 非法 JSON / 根仓条目不完整 → UNKNOWN（不降级为无登记）。 */
function parseRootDeliveries(raw: string | undefined): RootDelivery[] {
  if (!raw) return [];
  let prep: unknown;
  try { prep = JSON.parse(raw); }
  catch { throw new UnknownError("metadata pr_prep 不是合法 JSON"); }
  if (!Array.isArray(prep)) throw new UnknownError("metadata pr_prep 不是数组");
  const out: RootDelivery[] = [];
  for (const e of prep as Array<Record<string, unknown>>) {
    if (!e || typeof e.repo_key !== "string" || !e.repo_key.startsWith("root@")) continue;
    const branch = e.repo_key.slice("root@".length);
    if (typeof e.source_branch !== "string" || e.source_branch !== branch || !branch ||
        !/^[0-9a-f]{40}$/i.test(String(e.candidate_commit ?? ""))) {
      throw new UnknownError(`pr_prep 根仓直付登记不完整/不一致（${e.repo_key}：source_branch 须等于键后缀且非空、candidate_commit 须为 40 位 SHA）`);
    }
    out.push({ repo_key: e.repo_key, source_branch: branch, candidate_commit: String(e.candidate_commit).toLowerCase() });
  }
  return out;
}

/** 免 PR 路由纵深防御：Evidence 里出现任何根仓以外的提交 → 该交付不是纯根仓交付。
 * 仓身份按 basename 判定（每任务 workdir 模型下跨 Run 绝对路径前缀必然不同，2026-11-18 MULT-18）。 */
function assertNoBusinessCommits(changeDir: string, changeRef: string, rootRepo: string): void {
  const norm = (p: string): string => {
    const v = resolve(p);
    return process.platform === "win32" ? v.toLowerCase() : v;
  };
  const rootBase = basename(norm(rootRepo));
  for (const file of readdirSync(changeDir).sort()) {
    if (!/^evidence.*\.json$/i.test(file)) continue;
    let ev: { change_ref?: string; commits?: Array<{ repo_path?: string; sha?: string }> };
    try { ev = JSON.parse(readFileSync(join(changeDir, file), "utf8")); } catch { continue; }
    if (!ev || ev.change_ref !== changeRef || !Array.isArray(ev.commits)) continue;
    for (const c of ev.commits) {
      if (!c || typeof c.repo_path !== "string" || !isAbsolute(c.repo_path)) continue;
      if (basename(norm(c.repo_path)) !== rootBase) {
        throw new FailError(`Evidence ${file} 含根仓以外提交（${c.repo_path}）——免 PR 路由仅覆盖纯根仓交付，业务仓交付须走 PR 路由`);
      }
    }
  }
}

/** 根仓直付收敛：逐条陈旧头校验（登记候选须仍等于远端分支 HEAD）后 mergeToBranch 入收敛分支。 */
function convergeRootDeliveries(root: string, deliveries: RootDelivery[], issueKey: string, targetBranch: string): Record<string, unknown> {
  const results: Array<Record<string, unknown>> = [];
  for (const d of deliveries) {
    gitOk(root, ["fetch", "origin", `refs/heads/${d.source_branch}:refs/remotes/origin/${d.source_branch}`], `fetch 根仓交付分支 ${d.source_branch}`);
    const head = gitOk(root, ["rev-parse", `refs/remotes/origin/${d.source_branch}`], `读取远端交付分支 HEAD(${d.source_branch})`);
    if (head.toLowerCase() !== d.candidate_commit) {
      throw new UnknownError(`根仓交付分支 ${d.source_branch} HEAD(${head}) != 登记候选(${d.candidate_commit})——登记后又有新推送，交 Lead 核对`);
    }
    const merge = mergeToBranch(root, d.candidate_commit, targetBranch, `根仓直付收敛 ${targetBranch}(${issueKey} / ${d.repo_key})`);
    results.push({ ...d, merge });
  }
  return { deliveries: results };
}

/** 归档前置（免 PR 与 PR 两条路由共用，2026-12-04 PR 路由补齐）：当前检出切到收敛分支并
 *  安全快进——归档提交直接落在收敛分支上，routeArchive 按当前检出分支 fetch/push
 *  （Run worktree 的 agent/* 分支不在远端，直接归档会因 fetch 远端分支不存在而 UNKNOWN）。
 *  收敛分支可能已被同机其他 Run 的 worktree 占用检出（MULT-29/30 实证），故用
 *  --ignore-other-worktrees。分叉保留现场，不 rebase。 */
export function ensureOnConvergenceBranch(root: string, targetBranch: string): void {
  const current = gitOk(root, ["symbolic-ref", "--short", "HEAD"], "核对当前分支");
  if (current !== targetBranch) {
    // --ignore-other-worktrees：本机开发场景根仓收敛分支可能被其他 worktree 占用检出；
    // 归档只提交 openspec/ 白名单路径，跨 worktree 同分支检出不产生工件串扰。
    const sw = git(root, ["switch", "--ignore-other-worktrees", targetBranch]);
    if (sw.status !== 0) {
      const swc = git(root, ["switch", "--ignore-other-worktrees", "-c", targetBranch, "--track", `origin/${targetBranch}`]);
      if (swc.status !== 0) {
        throw new UnknownError(`切换根仓到 ${targetBranch} 失败: ${(swc.stderr.trim() || sw.stderr.trim()).slice(0, 300)}`);
      }
    }
  }
  gitOk(root, ["fetch", "origin", `refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`], `刷新 origin/${targetBranch}`);
  const [ahead, behind] = gitOk(root, ["rev-list", "--left-right", "--count", `HEAD...refs/remotes/origin/${targetBranch}`], `核对 ${targetBranch} 分支关系`)
    .split(/\s+/).map(Number);
  if (ahead > 0 && behind > 0) {
    throw new UnknownError(`根仓 ${targetBranch} 本地与远端分叉（领先 ${ahead}、落后 ${behind}；保留提交与工作区，停止自动收口）`);
  }
  if (behind > 0) {
    gitOk(root, ["merge", "--ff-only", "--no-autostash", `refs/remotes/origin/${targetBranch}`], `${targetBranch} 安全快进`);
  }
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { out[key] = next; i++; }
    }
  }
  return out;
}

/** Done 重放仅核对服务端最小交付事实，不要求已卸载的 OpenSpec 根仓可访问。 */
export function assertCompletedAnalysisFacts(md: Record<string, string>): void {
  if (!CHANGE_KINDS.includes(md["analysis.change_kind"] as (typeof CHANGE_KINDS)[number])) {
    throw new FailError("已完成 Issue 缺少有效 analysis.change_kind（corrective/intentional），拒绝确认幂等收口");
  }
  assertStableChangeRef(md["analysis.change_ref"]);
  if (md["analysis.gate.result"] !== "PASS") {
    throw new FailError("已完成 Issue 的 analysis.gate.result 必须为 PASS");
  }
  if (md["delivery.tfs_written"] !== "true") {
    throw new FailError("已完成 Issue 缺少已确认的 TFS Writeback 标记");
  }
  // Pending cleanup must not assert successful completion for an Issue with an
  // unapproved or contradictory Independent Verification Decision.
  const required = assertProjectedVerifyDecision(md);
  if (required) {
    throw new UnknownError("已完成 Issue 的 verify_agent.required=true；没有可核实的独立验收结果，不确认收口");
  }
}


/**
 * Independent Bug completion shares PR Transition, TFS Writeback and Issue Status
 * semantics with Requirement delivery, but has no OpenSpec Root / Change Archive.
 * Do not run workspace Git mutations in the external PR Status Sync daemon.
 */
async function finalizeDirectBug(
  cfg: RegistryConfig, client: MulticaClient, tfs: TfsClient,
  issue: ReturnType<MulticaClient["getIssue"]>, issueKey: string,
  phase: "prepare" | "complete", summaryParent?: string,
): Promise<number> {
  const md = issue.metadata ?? {};
  let prs: CurrentPrEntry[];
  try { prs = JSON.parse(md.current_pr ?? "null") as CurrentPrEntry[]; }
  catch { throw new UnknownError("Bug current_pr 不是合法 JSON"); }
  if (!Array.isArray(prs) || prs.length === 0) throw new FailError("Bug current_pr 缺失或为空");
  assertBugFinalizationFacts(md, issue.status, prs);
  // Never trust metadata alone: confirm the actual external PR states before side effects.
  const entries = JSON.parse(md["bug.delivery"]) as Array<{repo_key:string;candidate_commit:string}>;
  const verifiedSources = new Map(entries.map(item => [item.repo_key, item.candidate_commit]));
  await prTransitionGate(tfs, cfg, prs, verifiedSources);
  const expectedKeys = prs.map(p => issueKey + "#" + p.repo_key + "#" + p.pr_id + "#completed");
  type BugPending = {
    event_keys?: unknown;
    recorded_at?: string;
    prepared_kind?: string;
    prepared_bug_digest?: string;
  };
  const readPending = (raw: string): BugPending => {
    let p: unknown;
    try { p = JSON.parse(raw); }
    catch { throw new UnknownError("Bug finalize.pending 无法解析"); }
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new UnknownError("Bug pending 类型错误");
    const item = p as BugPending;
    if (!Array.isArray(item.event_keys) || item.event_keys.length !== expectedKeys.length ||
        !expectedKeys.every(key => (item.event_keys as unknown[]).includes(key))) {
      throw new FailError("Bug finalize.pending 的 PR 事件身份不一致");
    }
    return item;
  };
  const digest = bugDeliveryDigest(md);
  if (phase === "prepare") {
    const original = md["finalize.pending"];
    const pending = original ? readPending(original) : {
      event_keys: expectedKeys, recorded_at: new Date().toISOString(),
    } as BugPending;
    if (pending.prepared_kind && pending.prepared_kind !== "bug") {
      throw new FailError("Bug pending 与其它 Delivery 模式冲突");
    }
    if (pending.prepared_bug_digest && pending.prepared_bug_digest !== digest) {
      throw new FailError("Bug Evidence / PR 身份在 Prepare 之后发生变化，需 Human 复核");
    }
    const prepared = JSON.stringify({ ...pending, prepared_kind: "bug", prepared_bug_digest: digest });
    if (md["finalize.pending"] !== prepared) client.setMetadata(issue.id, "finalize.pending", prepared);
    const confirmed = client.getIssue(issueKey).metadata?.["finalize.pending"];
    if (!confirmed || readPending(confirmed).prepared_bug_digest !== digest) {
      throw new UnknownError("Bug Prepare 事实回读不一致，禁止 TFS Writeback");
    }
    process.stdout.write(JSON.stringify({
      result: "PASS", issue: issueKey, status: "prepared", mode: "bug",
      steps: { pr_transition_gate: {status: "done"}, pending_written: {status: "done"},
               completion_gate: {status: "done"}, route_archive: {status: "skipped"} },
    }, null, 2) + "\n");
    return 0;
  }

  if (!md["finalize.pending"]) throw new FailError("缺少 Bug Prepare，禁止直接 Complete");
  const pending = readPending(md["finalize.pending"]);
  if (pending.prepared_kind !== "bug" || pending.prepared_bug_digest !== digest) {
    throw new FailError("Bug Prepare 与当前 Evidence / PR 身份不一致，禁止 Complete");
  }
  if (md["delivery.tfs_written"] !== "true") {
    throw new UnknownError("Bug TFS Writeback 尚未确认，禁止 Issue Done");
  }
  const tfsVerified = await verifyTfsWriteback(cfg, issue);
  // 独立 Bug：回派 / 摘租约标 / 状态保持「活动」已由 TFS Writeback 承担（2026-12-09 裁决），
  // 不再走 builtinRelease（其语义是需求收口：置已解决 + 摘 running/pr_review + 回派）。
  const releaseStep: StepResult = {
    status: "skipped",
    detail: `独立 Bug 交付：状态保持「活动」、已回派 ${String(md["tfs.assignee"] ?? "tfs.assignee")}，由验收人确认后关闭`,
  };
  let summaryId = md["delivery.summary_comment_id"];
  if (!summaryId) {
    const summary = [
      "## Bug 修复交付完成",
      "",
      "- Multica Issue: " + issueKey,
      "- TFS Bug: #" + md["tfs.id"],
      "- PR 已完成（逐仓）：",
      ...prs.map(p => "  - " + p.repo_key + ": " + p.pr_url),
      "- 证据：Issue metadata bug.delivery（Candidate Commit / Root Cause / Verification / Code Review）",
      "- TFS Writeback: 已核实（状态保持「活动」，已回派 " + String(md["tfs.assignee"] ?? "") + " 验收）",
    ].join("\n");
    const tmp = join(tmpdir(), "bug-finalize-" + process.pid + ".md");
    writeFileSync(tmp, summary, "utf8");
    try {
      summaryId = writeSummaryComment(client, issue.id, tmp, summaryParent);
      client.setMetadata(issue.id, "delivery.summary_comment_id", summaryId);
    } finally {
      try { unlinkSync(tmp); } catch { /* no-op */ }
    }
  }
  client.setStatus(issue.id, "done");
  if (client.getIssue(issueKey).status !== "done") {
    throw new UnknownError("Bug Issue done 回读不一致");
  }
  client.deleteMetadata(issue.id, "finalize.pending");
  if (client.getIssue(issueKey).metadata?.["finalize.pending"]) {
    throw new UnknownError("Bug pending 清理回读不一致");
  }
  process.stdout.write(JSON.stringify({
    result: "PASS", issue: issueKey, status: "done", mode: "bug",
    steps: { pr_transition_gate: {status: "done"}, tfs_verification: {status: "done", detail: tfsVerified},
             tfs_release: releaseStep,
             summary: {status: "done", detail: summaryId}, issue_done: {status: "done"},
             pending_cleared: {status: "done"}, route_archive: {status: "skipped"} },
  }, null, 2) + "\n");
  return 0;
}

/**
 * --phase all：prepare → tfs writeback → complete 三段复合（D24）。
 *
 * 以子进程复用本命令的 prepare/complete 与独立 writeback 叶子，三段语义与单步逐字节等价：
 *   - prepare 未 PASS（非零退出）→ writeback/complete SKIPPED；
 *   - writeback 非 PASS → complete SKIPPED（不跳过写回直接收口）；
 *   - complete PASS 但 steps.tfs_release 为 failed/unknown → 收口已落账，记 unknown、退出 3
 *     （与单步语义一致：release 残留不阻断 complete，但绝不允许被汇报吞掉）。
 *
 * `--phase prepare|complete` 单步入口保持原行为，供断点恢复。
 */
async function finalizeAll(args: Record<string, string>, argv: string[]): Promise<number> {
  const issue = args.issue;
  const config = args.config;
  const summaryParent = args["summary-parent"]?.trim() || undefined;
  const dryRun = argv.includes("--dry-run");
  const verbose = argv.includes("--verbose");
  const base = ["--issue", issue, "--config", config];
  if (args["root-repo"]) base.push("--root-repo", args["root-repo"]);
  const completeArgs = ["delivery", "finalize", "--phase", "complete", ...base];
  if (summaryParent) completeArgs.push("--summary-parent", summaryParent);

  const steps: ChainStep[] = [
    {
      name: "prepare",
      args: ["delivery", "finalize", "--phase", "prepare", ...base],
      write: true,
      exposeDataOnFail: true,
    },
    {
      name: "writeback",
      args: ["tfs", "writeback", ...base],
      dependsOn: ["prepare"],
      write: true,
      exposeDataOnFail: true,
    },
    {
      name: "complete",
      args: completeArgs,
      dependsOn: ["writeback"],
      write: true,
      exposeDataOnFail: true,
      exposeDataOnPass: true,
    },
  ];
  const outcome = runChain(steps, { dryRun, verbose });

  const failed = [...outcome.failed];
  const unknown = [...outcome.unknown];
  // complete PASS 时 release 残留（failed/unknown）向上透出为 unknown（收口已完成，不阻断）。
  const completeData = outcome.steps.complete?.data as { steps?: Record<string, { status?: string }> } | undefined;
  const releaseStatus = completeData?.steps?.tfs_release?.status;
  if (outcome.steps.complete?.status === "PASS" && (releaseStatus === "failed" || releaseStatus === "unknown")) {
    if (!unknown.includes("tfs_release")) unknown.push("tfs_release");
  }
  const result: "PASS" | "FAIL" | "UNKNOWN" =
    failed.length > 0 ? "FAIL" : unknown.length > 0 ? "UNKNOWN" : "PASS";

  const payload = {
    result,
    issue,
    phase: "all",
    dry_run: dryRun,
    changed: outcome.changed,
    steps: outcome.steps,
    failed,
    unknown,
    ...(dryRun ? dryRunCheckoutFields(args) : {}),
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  if (failed.length > 0) process.stderr.write(`FAIL: ${failed.join(", ")}\n`);
  if (result === "UNKNOWN") process.stderr.write(`UNKNOWN: ${unknown.join(", ")}\n`);
  return result === "FAIL" ? 2 : result === "UNKNOWN" ? 3 : 0;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const phaseAll = args.phase === "all" || argv.includes("--all");
  if (!args.issue || !args.config || (phaseAll ? false : args.phase !== "prepare" && args.phase !== "complete")) {
    process.stderr.write("用法: rondo delivery finalize --phase prepare|complete|all --issue <KEY|id> --config <repo-registry.json> [--root-repo <path>（仅本地测试/人工应急）] [--summary-parent <评论ID>（comment-triggered Run 的触发评论，Complete 摘要回复用）] [--dry-run]\n");
    return 64;
  }
  if (phaseAll) return await finalizeAll(args, argv);
  const summaryParent = args["summary-parent"]?.trim() || undefined;
  const dryRun = argv.includes("--dry-run");
  let checkoutFields: CheckoutFields = EMPTY_CHECKOUT_FIELDS;
  try {
    const cfg = loadConfig<RegistryConfig>(args.config);
    const client = new MulticaClient(cfg.runtime);
    const tfs = new TfsClient();
    const issue = client.getIssue(args.issue);
    const md = issue.metadata ?? {};
    const issueKey = issue.identifier ?? args.issue;
    const steps: Record<string, StepResult> = {};

    // 0. 已 done：先核对对应交付事实，再清 pending；不重放副作用。
    if (issue.status === "done") {
      if (isDirectBugDelivery(md)) {
        let prs: CurrentPrEntry[];
        try { prs = JSON.parse(md.current_pr ?? "null") as CurrentPrEntry[]; }
        catch { throw new UnknownError("已完成 Bug 的 current_pr 不是合法 JSON"); }
        if (!Array.isArray(prs)) throw new FailError("已完成 Bug 缺少 current_pr");
        assertBugFinalizationFacts(md, issue.status, prs);
        if (md["delivery.tfs_written"] !== "true") throw new FailError("已完成 Bug 缺少 TFS Writeback 标记");
      } else {
        assertCompletedAnalysisFacts(md);
      }
      if (md["finalize.pending"]) {
        client.deleteMetadata(issue.id, "finalize.pending");
        steps.pending_cleared = { status: "done" };
      }
      process.stdout.write(JSON.stringify({ result: "PASS", issue: issueKey, already: "done", steps }, null, 2) + "\n");
      return 0;
    }

    // Direct Bug path has no root repository or OpenSpec Archive dependency.
    if (isDirectBugDelivery(md)) {
      return await finalizeDirectBug(cfg, client, tfs, issue, issueKey, args.phase as "prepare" | "complete", args["summary-parent"]);
    }

    // 根仓路径解析（硬切换 v1.1 §0 决议②）：默认 Run 清单 spec_root_repo 匹配检出；--root-repo 仅供本地测试/应急覆盖。
    // 在任何持久化写入（finalize.pending）之前完成解析，失败即 UNKNOWN 零写入。
    const paths = resolveRuntimePaths(cfg, { issue, rootRepoArg: args["root-repo"], need: ["openspec"] });
    // 规格根仓收敛分支（方案 D1/D2）：配置 root_target_branch，缺省回落 master——行为零变化。
    const targetBranch = resolveRootTargetBranch(cfg.root_target_branch);

    // 1. 身份、Multica 的持久化 Change Kind 与 OpenSpec Engineering Contract：
    //    必须相互一致，不能从 TFS 类型单独推断技术变更性质。
    //    身份双轨：TFS 来源按 tfs.id/tfs.type；Multica 原生 Issue 按 analysis.change_kind。
    const tfsId = md["tfs.id"];
    const tfsKind = classifyTfsType(md["tfs.type"]);
    const hasTfsSource = !(tfsId === undefined || tfsId === null || String(tfsId) === "") || tfsKind !== null;
    if (hasTfsSource && (tfsId === undefined || tfsId === null || String(tfsId) === "")) throw new UnknownError("缺少 metadata tfs.id");
    if (!hasTfsSource && md["analysis.change_kind"] !== "corrective" && md["analysis.change_kind"] !== "intentional") {
      throw new UnknownError("Multica 原生 Issue 缺少 analysis.change_kind（corrective/intentional）——无 TFS 来源时身份分类必填");
    }
    const changeRef = md["analysis.change_ref"];
    assertStableChangeRef(changeRef);
    const schema = readChangeSchema(resolveChangeDir(paths, changeRef).dir);
    const kindMismatch = changeKindSchemaViolation(md["analysis.change_kind"], schema);
    if (kindMismatch) throw new FailError(kindMismatch);
    const violation = hasTfsSource
      ? sourceSchemaViolation(tfsKind, schema)
      : nativeSourceSchemaViolation(md, schema);
    if (violation) throw new FailError(violation);
    if (schema === "intentional-change" &&
        (md["analysis.ai_review.verdict"] !== "APPROVED" ||
         typeof md["analysis.ai_review.findings_ref"] !== "string" ||
         !md["analysis.ai_review.findings_ref"].trim())) {
      throw new FailError("Intentional Change 缺少 APPROVED 的专业 AI Review 或有效 Findings 引用");
    }
    // Fail closed before PR Transition, pending metadata, workspace reconciliation,
    // archive, or TFS writeback can produce externally visible side effects.
    if (assertProjectedVerifyDecision(md)) {
      throw new UnknownError("verify_agent.required=true，Independent Verification 尚未实现或未取得有效 PASS，禁止进入 Finalize");
    }
    const prsRaw = md["current_pr"];
    let prs: CurrentPrEntry[] = [];
    if (prsRaw) {
      try { prs = JSON.parse(prsRaw) as CurrentPrEntry[]; }
      catch { throw new UnknownError("metadata current_pr 不是合法 JSON"); }
      if (!Array.isArray(prs)) throw new UnknownError("metadata current_pr 不是数组");
    }
    // 免 PR 收口路由（2026-11-18）：纯根仓交付（OpenSpec/文档类 Change）不建业务仓 PR，
    // 由 dev pr-prep --repo root 登记 pr_prep root@<source_branch> 条目，本路由直接收敛目标分支。
    // 识别：current_pr 缺失或为空 + root@ 条目在位；混合交付（两者皆非空）v1 未覆盖。
    const rootDeliveries = parseRootDeliveries(md["pr_prep"]);
    const noPrRoute = prs.length === 0 && rootDeliveries.length > 0;
    if (prs.length === 0 && rootDeliveries.length === 0) {
      throw new UnknownError("缺少 metadata current_pr，且 pr_prep 无根仓直付登记（root@*）——无交付事实可收口，交 Lead");
    }
    if (prs.length > 0 && rootDeliveries.length > 0) {
      throw new UnknownError("混合交付（业务仓 PR 与根仓直付 root@ 条目并存）v1 未覆盖，交 Lead 分别收口");
    }
    checkoutFields = planFinalizeCheckouts(cfg, paths, md as Record<string, unknown>, prs);

    // 2. PR Transition Gate（只读；全部 completed 才可持久化 completed 事件；免 PR 路由无 PR 可回核）
    if (noPrRoute) {
      steps.pr_transition_gate = { status: "skipped", detail: "免 PR 路由（纯根仓直付，无 TFS PR）" };
    } else {
      await prTransitionGate(tfs, cfg, prs);
      steps.pr_transition_gate = { status: "done" };
    }

    const expectedKeys = noPrRoute
      ? rootDeliveries.map((d) => `${issueKey}#${d.repo_key}#${d.candidate_commit}#delivered`)
      : prs.map((p) => `${issueKey}#${p.repo_key}#${p.pr_id}#completed`);
    const parsePending = (raw: string): { event_keys?: unknown; prepared_change_ref?: unknown; recorded_at?: unknown } => {
      let value: unknown;
      try { value = JSON.parse(raw); }
      catch { throw new UnknownError("finalize.pending 不是合法 JSON"); }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnknownError("finalize.pending 不是合法对象");
      return value as { event_keys?: unknown; prepared_change_ref?: unknown; recorded_at?: unknown };
    };
    const assertPendingEvents = (pending: { event_keys?: unknown }): void => {
      const found = pending.event_keys;
      if (!Array.isArray(found) || found.length !== expectedKeys.length ||
          expectedKeys.some((key) => !found.includes(key))) {
        throw new FailError("finalize.pending 与当前 PR 完成事件不一致，拒绝收口");
      }
    };

    if (args.phase === "prepare" && dryRun) {
      process.stdout.write(JSON.stringify({
        result: "PASS", issue: issueKey, status: "dry_run", dry_run: true, read_only: true,
        ...checkoutFields,
      }, null, 2) + "\n");
      return 0;
    }

    if (args.phase === "prepare") {
      // pending 先记录恢复入口；prepared_change_ref 只能在归档及 Git Push 已确认后写入。
      let pending: { event_keys?: unknown; prepared_change_ref?: unknown; recorded_at?: unknown };
      if (!md["finalize.pending"]) {
        pending = { event_keys: expectedKeys, recorded_at: new Date().toISOString() };
        client.setMetadata(issue.id, "finalize.pending", JSON.stringify(pending));
        steps.pending_written = { status: "done", detail: expectedKeys };
      } else {
        pending = parsePending(md["finalize.pending"]);
        assertPendingEvents(pending);
        steps.pending_written = { status: "skipped", detail: "已存在（恢复模式，按当前事实补齐）" };
      }
      if (noPrRoute) {
        steps.workspace_reconciliation = { status: "skipped", detail: "免 PR 路由（纯根仓直付，无业务仓对账）" };
      } else {
        const reconcileDetails: unknown[] = [];
        for (const entry of prs) reconcileDetails.push(reconcileWorkspace(cfg, paths, issueKey, entry));
        steps.workspace_reconciliation = { status: "done", detail: reconcileDetails };
        // 源分支删除告警显性化（2026-12-08 MULT-41）：落 metadata 供 Complete 的模板化
        // Final Summary 列出残留分支；恢复模式下分支已清理则撤掉旧告警。
        const skippedBranches = reconcileDetails
          .map((d) => d as Record<string, unknown>)
          .filter((d) => d.source_branch_deleted === "skipped_failed")
          .map((d) => ({
            repo_key: d.repo_key,
            source_branch: d.source_branch,
            ...(typeof d.source_branch_delete_error === "string" && d.source_branch_delete_error
              ? { error: d.source_branch_delete_error }
              : {}),
          }));
        if (skippedBranches.length > 0) {
          client.setMetadata(issue.id, "delivery.branch_cleanup",
            JSON.stringify({ schema: "branch-cleanup/v1", skipped: skippedBranches }));
        } else if (md["delivery.branch_cleanup"]) {
          client.deleteMetadata(issue.id, "delivery.branch_cleanup");
        }
        // PR 路由同样必须先落在收敛分支上（MULT-29/30 实证）：Route Archive 按当前检出
        // 分支 push，Change/evidence 也已在工程阶段推到收敛分支；此前该前置只接在免 PR
        // 路由，分支被其他 Run worktree 占用时 agent 只能手工 detach / 整仓 clone。
        ensureOnConvergenceBranch(paths.rootRepo, targetBranch);
      }

      const change = resolveChangeDir(paths, changeRef);
      if (noPrRoute) assertNoBusinessCommits(change.dir, changeRef, paths.rootRepo);
      deliveryCompletionGate(cfg, md, issue.status, change.dir, changeRef, { rootRepo: paths.rootRepo, issueKey });
      steps.completion_gate = { status: "done" };
      if (noPrRoute) {
        // 先收敛后归档：归档基线（收敛分支）必须已含根仓交付工件；落账供 complete 幂等跳过
        //（源分支清理后重 fetch 会 UNKNOWN，不能靠重跑收敛做幂等）。
        const rootMerges = convergeRootDeliveries(paths.rootRepo, rootDeliveries, issueKey, targetBranch);
        client.setMetadata(issue.id, "delivery.root_merges", JSON.stringify(rootMerges));
        steps.root_delivery_merge = { status: "done", detail: rootMerges };
        ensureOnConvergenceBranch(paths.rootRepo, targetBranch);
      }
      steps.route_archive = { status: "done", detail: routeArchive(paths, issueKey, changeRef, tfsId, targetBranch) };
      // 只有安全归档 + Git Push 返回成功后才能给独立 TFS Writer 提供可执行准备事实。
      client.setMetadata(issue.id, "finalize.pending", JSON.stringify({ ...pending, prepared_change_ref: changeRef }));
      const persisted = client.getIssue(args.issue).metadata?.["finalize.pending"];
      if (!persisted) throw new UnknownError("Prepare 成功标记回读缺失，禁止 TFS Writeback");
      const confirmed = parsePending(persisted);
      assertPendingEvents(confirmed);
      if (confirmed.prepared_change_ref !== changeRef) throw new UnknownError("Prepare 成功标记回读不一致，禁止 TFS Writeback");
      // 收敛落账（routeArchive 已确认合并结果；回读确认由 setMetadata 自带）
      const masterMerge = (steps.route_archive.detail as Record<string, unknown>).master_merge;
      if (masterMerge) {
        client.setMetadata(issue.id, "delivery.master_merge", JSON.stringify(masterMerge));
      }
      // analyst 分支清理（best-effort）：收敛分支已含 analysis.source 固定 commit，agent 分支是耗材。
      // 删除失败降级为告警不阻断（分支残留由后续清理节奏兜底）；当前检出分支与来源分支同一名称时跳过。
      steps.analyst_branch_cleanup = { status: "skipped" };
      try {
        const srcRaw = md["analysis.source"];
        const srcBranch = srcRaw ? (JSON.parse(srcRaw) as { branch?: unknown }).branch : undefined;
        if (typeof srcBranch === "string" && srcBranch.startsWith("agent/")) {
          const currentBranch = gitOk(paths.rootRepo, ["symbolic-ref", "--short", "HEAD"], "核对当前分支");
          if (srcBranch === currentBranch) {
            steps.analyst_branch_cleanup = { status: "skipped", detail: "来源分支即当前检出分支，保留" };
          } else {
            const del = git(paths.rootRepo, ["push", "origin", "--delete", srcBranch]);
            if (del.status === 0) {
              steps.analyst_branch_cleanup = { status: "done", detail: `远端分支已删除: ${srcBranch}` };
            } else {
              log(`WARN: 远端 analyst 分支删除失败（降级为告警，不阻断收口）: ${del.stderr.trim().slice(0, 200)}`);
              steps.analyst_branch_cleanup = { status: "skipped", detail: `删除失败（可人工清理）: ${srcBranch}` };
            }
          }
        }
      } catch (exc) {
        log(`WARN: analyst 分支清理异常（降级为告警，不阻断收口）: ${exc instanceof Error ? exc.message : String(exc)}`);
        steps.analyst_branch_cleanup = { status: "skipped", detail: "清理异常（可人工核对）" };
      }
      // 根仓直付源分支清理（best-effort，同 analyst 分支纪律）：收敛后 agent 分支是耗材
      if (noPrRoute) {
        steps.root_branch_cleanup = { status: "skipped" };
        try {
          const cleaned: string[] = [];
          const kept: string[] = [];
          const currentBranch = gitOk(paths.rootRepo, ["symbolic-ref", "--short", "HEAD"], "核对当前分支");
          for (const d of rootDeliveries) {
            if (!d.source_branch.startsWith("agent/") || d.source_branch === currentBranch) {
              kept.push(d.source_branch);
              continue;
            }
            const del = git(paths.rootRepo, ["push", "origin", "--delete", d.source_branch]);
            if (del.status === 0) {
              cleaned.push(d.source_branch);
            } else {
              log(`WARN: 根仓交付源分支删除失败（降级为告警，不阻断收口）: ${d.source_branch}: ${del.stderr.trim().slice(0, 200)}`);
              kept.push(`${d.source_branch}（删除失败，可人工清理）`);
            }
          }
          steps.root_branch_cleanup = { status: "done", detail: { deleted: cleaned, kept } };
        } catch (exc) {
          log(`WARN: 根仓交付源分支清理异常（降级为告警，不阻断收口）: ${exc instanceof Error ? exc.message : String(exc)}`);
          steps.root_branch_cleanup = { status: "skipped", detail: "清理异常（可人工核对）" };
        }
      }
      process.stdout.write(JSON.stringify({ result: "PASS", issue: issueKey, status: "prepared", steps, ...checkoutFields }, null, 2) + "\n");
      return 0;
    }

    // --phase complete 不重复准备/归档，只核实它们已经完成，且 TFS 外部管理写回成功。
    if (!md["finalize.pending"]) {
      throw new FailError("缺少 finalize.pending：必须先执行 delivery finalize --phase prepare");
    }
    const pending = parsePending(md["finalize.pending"]);
    assertPendingEvents(pending);
    if (pending.prepared_change_ref !== changeRef) {
      throw new UnknownError("当前 Change 尚无已确认的 Prepare / Git Push 成功事实");
    }
    // delivery.tfs_written 仅由独立的 TFS Writeback 在子任务和父项全部成功后置位。
    if (md["delivery.tfs_written"] !== "true") {
      throw new UnknownError("TFS Writeback 尚未完整成功（delivery.tfs_written != true），禁止 Issue done");
    }
    if (noPrRoute) {
      // 免 PR 路由幂等：prepare 已落账 delivery.root_merges → 跳过收敛（源分支可能已被
      // prepare 清理，重 fetch 会 UNKNOWN，不能靠重跑收敛做幂等）；仅在 prepare 中断
      // 未落账时补收敛。
      if (!md["delivery.root_merges"]) {
        const rootMerges = convergeRootDeliveries(paths.rootRepo, rootDeliveries, issueKey, targetBranch);
        client.setMetadata(issue.id, "delivery.root_merges", JSON.stringify(rootMerges));
        steps.root_delivery_merge = { status: "done", detail: rootMerges };
      } else {
        steps.root_delivery_merge = { status: "skipped", detail: "prepare 已落账 delivery.root_merges" };
      }
    }
    // 两条路由的共同前置（PR 路由 prepare 与本段 complete 均已补齐）：Route Archive 按当前
    // 检出分支 push。免 PR 路由为幂等复核；PR 路由的重放/新 Run 在此落到收敛分支。
    ensureOnConvergenceBranch(paths.rootRepo, targetBranch);
    if (!resolveChangeDir(paths, changeRef).archived) {
      throw new UnknownError("工程 Change 尚未归档，不能跳过 prepare 直接 complete");
    }
    // 再次只读回核父项及全部 required TFS 子任务的外部真实状态；仅凭 Metadata 标记不足以 done。
    steps.tfs_verification = { status: "done", detail: await verifyTfsWriteback(cfg, issue) };
    // 再次确定 Archive 已提交到远端；幂等回读，不操作 TFS Work Item/Task。
    steps.route_archive = { status: "done", detail: routeArchive(paths, issueKey, changeRef, tfsId, targetBranch) };

    // 7.5 内置收口回派（方案 §3.2 法定时刻①；代码强制——不经 agent 判断、不可被跳过）
    steps.tfs_release = await builtinRelease(args.config, String(tfsId ?? ""));

    // 8. Final Summary（评论 ID 幂等；归档与回写之后的最后事实陈述，M2.4）
    if (md["delivery.summary_comment_id"]) {
      steps.summary = { status: "skipped", detail: `已有评论 ${md["delivery.summary_comment_id"]}` };
    } else {
      const summary = renderSummary(issueKey, tfsId, md["tfs.url"] ?? "", changeRef, prs, rootDeliveries,
        readBranchCleanup(md["delivery.branch_cleanup"]));
      const tmp = join(tmpdir(), `finalize-summary-${process.pid}.md`);
      writeFileSync(tmp, summary, "utf8");
      try {
        const commentId = writeSummaryComment(client, issue.id, tmp, summaryParent);
        client.setMetadata(issue.id, "delivery.summary_comment_id", commentId);
        steps.summary = { status: "done", detail: commentId };
      } finally {
        try { unlinkSync(tmp); } catch { /* 忽略 */ }
      }
    }

    // 9. Issue → done（最后写入）+ 回读确认
    client.setStatus(issue.id, "done");
    const after = client.getIssue(args.issue);
    if (after.status !== "done") throw new UnknownError(`Issue 状态回读非 done（实际 ${after.status}）`);
    steps.issue_done = { status: "done" };

    // 10. 全部后置条件确认后清 pending
    client.deleteMetadata(issue.id, "finalize.pending");
    steps.pending_cleared = { status: "done" };

    // complete 阶段返回工程和 Multica 的确定性收口事实；TFS Writeback 单独提供结果。
    const orderedSteps: Record<string, StepResult> = {};
    for (const k of ["pr_transition_gate", "pending_written", "workspace_reconciliation", "completion_gate",
      "root_delivery_merge", "summary", "route_archive", "tfs_release", "issue_done", "pending_cleared"]) {
      if (steps[k]) orderedSteps[k] = steps[k];
    }
    process.stdout.write(JSON.stringify({ result: "PASS", issue: issueKey, status: "done", steps: orderedSteps, ...checkoutFields }, null, 2) + "\n");
    return 0;
  } catch (exc) {
    if (exc instanceof FailError) {
      process.stdout.write(JSON.stringify({ result: "FAIL", reason: exc.message }, null, 2) + "\n");
      log(`FAIL: ${exc.message}`);
      return 2;
    }
    if (exc instanceof UnknownError) {
      const hasCheckoutPlan = checkoutFields.required_checkouts.length > 0 || checkoutFields.next_commands.length > 0;
      process.stdout.write(JSON.stringify({
        result: "UNKNOWN", reason: exc.message, ...rootRepoErrorFields(exc),
        ...(hasCheckoutPlan ? checkoutFields : {}),
      }, null, 2) + "\n");
      log(`UNKNOWN: ${exc.message}`);
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=delivery；参数解析沿用原脚本实现以保证契约逐字节等价。 */
export function registerDeliveryFinalize(group: Command): void {
  group
    .command("finalize")
    .description("交付收口")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      const code = await main(cmd.args);
      if (code !== 0) throw new ExitSignal(code);
    });
}
