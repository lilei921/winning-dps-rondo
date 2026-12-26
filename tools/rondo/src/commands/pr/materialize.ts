#!/usr/bin/env node
/**
 * materialize-pr.ts — PR 物化（02 §10.2 标准过程的确定性投影）。
 *
 * 输入：Issue 上的 PR Preparation Facts（metadata `pr_prep`，Engineer 写入，契约见 references/pr-facts-contract.md）。
 * 流程：逐仓校验 candidate_commit（tfs-cli branch get）→ 核对外部 PR 事实（pr list）→
 *       已存在则复用登记 / 不存在则创建（pr create + 关联 tfs 工作项）→ 回写 metadata `current_pr` →
 *       全部登记完成 → Issue → in_review（--no-start）。
 *
 * 幂等纪律（02 §10.2）：外部已建而本地未登记 → 复用登记，不重建；两边冲突 / 身份不可确认 → UNKNOWN。
 * PR Title 与显式 Description 原样透传；独立 Bug 未提供描述时，仅格式化已通过 Gate 的 bug.delivery 事实，不重新判断语义。
 *
 * 用法：rondo pr materialize --issue <KEY|id> --config <repo-registry.json>
 * 退出码：0 PASS（全部登记且状态已转 in_review）/ 2 FAIL（明确失败，含逐项 reason）/ 3 UNKNOWN / 64 用法错误。
 * stdout 只出 JSON；日志走 stderr。
 *
 * 收编说明（D3 修订）：自 rondo 收编起，实现位置为 @winning/skill-flow 包内
 * commands/pr/materialize.ts，原 projects/multica/workspace-skills/pull-request/scripts/materialize-pr.ts
 * 路径在迁移窗口期保持有效。
 */

import { writeFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { FailError, UnknownError } from "../../cli/errors.js";
import { ExitSignal, logLine, markLeafExecuted } from "../../cli/output.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { MulticaClient } from "../../clients/multica.js";
import { assertMetadataBudget } from "../../clients/metadata-budget.js";
import { assertBugReadyForPr } from "../bug/scope.js";
import { absInputPath, rootRepoErrorFields } from "../../clients/runtime-paths.js";
import { TfsClient } from "../../clients/tfs.js";
import { prHelp, wantsHelp } from "../dev/contract.js";
import { cmdPrRequest } from "../tfs/pr-request.js";
import { classifyPrCreateReadback } from "../../tfs/api/pr.js";
import { FailError as TfsFailError, UnknownError as TfsUnknownError } from "../../tfs/client.js";

class FailItem extends Error {      // 单仓明确失败：记 failures，不中断其余仓
  readonly detail: Record<string, unknown>;
  constructor(detail: Record<string, unknown>) {
    super(JSON.stringify(detail));
    this.detail = detail;
  }
}

interface RepoEntry {
  repo_path: string;
  tfs_repo?: string;
  tfs_project?: string;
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
}

interface CurrentPrEntry {
  repo_key: string;
  pr_id: number;
  pr_url: string;
  source_branch: string;
  target_branch: string;
}

function log(msg: string): void {
  logLine(msg);
}

interface BugValidation {
  result: string;
  summary: string;
  evidence_refs: string[];
}
interface BugDeliveryEntry {
  repo_key: string;
  candidate_commit: string;
  tfs_id: number;
  expected_behavior: string;
  actual_behavior: string;
  fix_summary: string;
  root_cause: {
    confidence: string;
    summary: string;
    evidence_refs: string[];
    remaining_risk?: string;
  };
  regression: BugValidation;
  local_validation: BugValidation;
  code_review: BugValidation & {
    findings?: Array<{ resolved?: boolean; blocking?: boolean; risk_note?: string; risk_ref?: string }>;
  };
}

/** 仅格式化已记录的专业结果，不推断 Root Cause 或验证结论。 */
export function renderBugPrDescription(delivery: BugDeliveryEntry): string {
  const fields = [
    delivery.expected_behavior, delivery.actual_behavior, delivery.fix_summary,
    delivery.root_cause?.summary,
    delivery.regression?.summary, delivery.local_validation?.summary, delivery.code_review?.summary,
  ];
  const refs = [
    delivery.root_cause?.evidence_refs,
    delivery.regression?.evidence_refs, delivery.local_validation?.evidence_refs, delivery.code_review?.evidence_refs,
  ];
  const unresolved = (delivery.code_review?.findings ?? []).some(
    f => f.resolved !== true && (f.blocking !== false || !(f.risk_note?.trim() || f.risk_ref?.trim())),
  );
  if (fields.some(v => typeof v !== "string" || !v.trim()) ||
      refs.some(v => !Array.isArray(v) || v.length === 0 || v.some(x => typeof x !== "string" || !x.trim())) ||
      !["confirmed", "probable"].includes(delivery.root_cause?.confidence) ||
      [delivery.regression, delivery.local_validation, delivery.code_review].some(v => v?.result !== "PASS") ||
      (delivery.root_cause.confidence === "probable" && !delivery.root_cause.remaining_risk?.trim()) ||
      unresolved) {
    throw new FailItem({ repo_key: delivery.repo_key, reason: "incomplete_bug_delivery", hint: "缺少已验证的 Bug 事实或 Evidence 引用" });
  }
  const risks = [
    ...(delivery.root_cause.remaining_risk ? [delivery.root_cause.remaining_risk] : []),
    ...(delivery.code_review.findings ?? [])
      .filter(f => f.resolved !== true && f.blocking === false)
      .map(f => f.risk_note || f.risk_ref)
      .filter((v): v is string => Boolean(v)),
  ];
  const lines = [
    "## Problem",
    "**Expected Behavior**", delivery.expected_behavior,
    "", "**Actual Behavior**", delivery.actual_behavior,
    "", "## Root Cause",
    "Confidence: " + delivery.root_cause.confidence,
    delivery.root_cause.summary,
    "", "## Fix", delivery.fix_summary,
    "", "## Validation",
    "- Regression: " + delivery.regression.result + " — " + delivery.regression.summary,
    "- Local Validation: " + delivery.local_validation.result + " — " + delivery.local_validation.summary,
    "- Code Review: " + delivery.code_review.result + " — " + delivery.code_review.summary,
    "", "## Evidence",
    "- Root Cause: " + delivery.root_cause.evidence_refs.join(", "),
    "- Regression: " + delivery.regression.evidence_refs.join(", "),
    "- Local Validation: " + delivery.local_validation.evidence_refs.join(", "),
    "- Code Review: " + delivery.code_review.evidence_refs.join(", "),
    ...(risks.length ? ["", "## Remaining Risks", ...risks.map(v => "- " + v)] : []),
    "", "## References",
    "- TFS Work Item: #" + delivery.tfs_id,
    "- Candidate Commit: " + delivery.candidate_commit,
    "",
  ];
  return lines.join("\n");
}

/** 显式描述文件原样使用；独立 Bug 缺省格式化 bug.delivery；其他交付缺省使用 title。 */
export function resolveDescription(entry: PrPrepEntry, bugDelivery?: BugDeliveryEntry): { file: string | null; cleanup: boolean } {
  const ref = entry.description_ref;
  if (!ref) {
    const tmp = join(tmpdir(), `pr-desc-${process.pid}-${Date.now()}.md`);
    writeFileSync(tmp, bugDelivery ? renderBugPrDescription(bugDelivery) : entry.title + "\n", "utf8");
    return { file: tmp, cleanup: true };
  }
  if (ref.startsWith("file:")) {
    const p = ref.slice(5);
    if (!existsSync(p)) throw new FailItem({ repo_key: entry.repo_key, reason: "description_file_not_found", ref });
    return { file: p, cleanup: false };
  }
  throw new FailItem({ repo_key: entry.repo_key, reason: "unsupported_description_ref", ref, hint: "v1 仅支持 file:<绝对路径>；comment 引用待 P2 后定稿" });
}

/** 单仓物化：校验 → 核对/创建 → 返回 current_pr 条目。prior = 本地 current_pr 既有登记（可能 undefined）。 */
async function materializeOne(tfs: TfsClient, cfg: RegistryConfig, tfsId: string, entry: PrPrepEntry, prior: CurrentPrEntry | undefined, bugDelivery?: BugDeliveryEntry): Promise<CurrentPrEntry & { reused: boolean }> {
  const repo = cfg.registry[entry.repo_key];
  if (!repo) throw new FailItem({ repo_key: entry.repo_key, reason: "repo_key_not_in_registry" });
  if (!repo.tfs_repo || !repo.tfs_project) {
    throw new FailItem({ repo_key: entry.repo_key, reason: "missing_tfs_config", detail: "tfs_repo/tfs_project 未配置" });
  }
  for (const f of ["source_branch", "candidate_commit", "title"] as const) {
    if (!entry[f]) throw new FailItem({ repo_key: entry.repo_key, reason: `pr_prep 缺少字段 ${f}` });
  }
  const target = entry.target_branch || repo.default_target_branch;
  if (!target) throw new FailItem({ repo_key: entry.repo_key, reason: "no_target_branch" });

  // 0. 本地已登记：先按登记身份回核外部事实（02 §10.2：外部事实优先，身份冲突 UNKNOWN）
  if (prior) {
    const got = await tfs.run(
      ["pr", "get", "--repo", repo.tfs_repo as string, "--id", String(prior.pr_id), "--project", repo.tfs_project as string],
      `回核已登记 PR #${prior.pr_id}`,
    ) as { found?: boolean; status?: string; sourceBranch?: string; targetBranch?: string; url?: string };
    if (got.found === false) {
      throw new UnknownError(`${entry.repo_key}: 已登记 PR #${prior.pr_id} 外部查无（身份不可确认，交 Lead）`);
    }
    if (got.status !== "active") {
      throw new UnknownError(`${entry.repo_key}: 已登记 PR #${prior.pr_id} 状态 ${got.status}（非 active——可能已合并/废弃，交 Lead 判断，脚本不擅自重建）`);
    }
    if (got.sourceBranch !== entry.source_branch || got.targetBranch !== target) {
      throw new UnknownError(`${entry.repo_key}: 已登记 PR #${prior.pr_id} 分支事实与 pr_prep 不符（${got.sourceBranch}→${got.targetBranch} vs ${entry.source_branch}→${target}）`);
    }
    log(`${entry.repo_key}: 已登记 PR #${prior.pr_id} 回核一致，复用`);
    return { repo_key: entry.repo_key, pr_id: prior.pr_id, pr_url: got.url ?? prior.pr_url, source_branch: entry.source_branch, target_branch: target, reused: true };
  }

  // 1. HEAD 校验：不等 → UNKNOWN（02 §10.2：原因不明回 Engineer，不由脚本处置）
  const branch = await tfs.run(
    ["branch", "get", "--repo", repo.tfs_repo as string, "--name", entry.source_branch, "--project", repo.tfs_project as string],
    `校验分支 ${entry.source_branch}`,
  ) as { found: boolean; branch?: { commit: string } };
  if (!branch.found) {
    throw new FailItem({ repo_key: entry.repo_key, reason: "source_branch_not_found", branch: entry.source_branch, hint: "Engineer 未完成 push 或分支名有误" });
  }
  const head = branch.branch?.commit;
  if (head !== entry.candidate_commit) {
    throw new UnknownError(
      `${entry.repo_key}: 分支 HEAD(${head}) != candidate_commit(${entry.candidate_commit})——候选已落后/分支推进：` +
      `按恢复顺序重验受影响范围并生成新 HEAD 的 Evidence，重跑 dev pr-prep 后再物化；旧 Evidence 保留历史，禁止仅改 SHA`,
    );
  }

  // 2. 外部事实核对：同 repo/source/target/title 的 active PR 已存在 → 复用登记；
  //    DL-02：同 source/target 但 title 不符/多个匹配 = 身份冲突，UNKNOWN 交 Lead，不擅自复用/重建。
  const prs = await tfs.run(
    ["pr", "list", "--repo", repo.tfs_repo as string, "--status", "active", "--source-branch", entry.source_branch, "--project", repo.tfs_project as string],
    `查询既有 PR(${entry.repo_key})`,
  );
  if (!Array.isArray(prs)) {
    throw new UnknownError(`${entry.repo_key}: 查询既有 active PR 返回非数组（身份不可确认，交 Lead）: ${JSON.stringify(prs).slice(0, 300)}`);
  }
  const existingPr = classifyPrCreateReadback(
    { repoId: String(repo.tfs_repo), sourceRef: entry.source_branch, targetRef: target, title: entry.title },
    prs as Array<{ id?: number; url?: string; title?: string; sourceBranch?: string; targetBranch?: string }>,
  );
  if (existingPr.status === "conflict") {
    throw new UnknownError(`${entry.repo_key}: 既有 active PR 身份冲突（${existingPr.reason}）——不擅自复用或重建，交 Lead`);
  }
  if (existingPr.status === "matched") {
    const existingId = Number(existingPr.pr.id);
    if (!Number.isFinite(existingId)) {
      throw new UnknownError(`${entry.repo_key}: 既有 active PR 回读缺少有效 id（身份不可确认，交 Lead）`);
    }
    log(`${entry.repo_key}: 复用既有 PR #${existingId}`);
    return {
      repo_key: entry.repo_key, pr_id: existingId, pr_url: String(existingPr.pr.url ?? ""),
      source_branch: entry.source_branch, target_branch: target, reused: true,
    };
  }

  // 3. 创建（幂等由 tfs-cli pr create 双保险：重复返回 created:false + existing）
  const desc = resolveDescription(entry, bugDelivery);
  try {
    const args = ["pr", "create", "--repo", repo.tfs_repo as string, "--source", entry.source_branch, "--target", target,
      "--title", entry.title, "--project", repo.tfs_project as string];
    if (desc.file) args.push("--description-file", desc.file);
    if (tfsId) args.push("--work-items", tfsId);
    const created = await tfs.run(args, `创建 PR(${entry.repo_key})`) as {
      created: boolean;
      existing?: { id: number; url: string };
      pr?: { id: number; url: string; workItems?: number[]; workItemLinkFailures?: number[] };
    };
    const pr = created.created ? created.pr : created.existing;
    if (!pr) throw new UnknownError(`创建 PR(${entry.repo_key}) 返回既非 created 也非 existing`);
    if (created.pr?.workItemLinkFailures?.length) {
      throw new UnknownError(`${entry.repo_key}: PR #${pr.id} 已建但工作项 ${created.pr.workItemLinkFailures} 关联失败（外部事实已变，交人工核对补挂）`);
    }
    return { repo_key: entry.repo_key, pr_id: pr.id, pr_url: pr.url, source_branch: entry.source_branch, target_branch: target, reused: !created.created };
  } finally {
    if (desc.cleanup && desc.file) {
      try { unlinkSync(desc.file); } catch { /* 临时文件清理失败不阻塞 */ }
    }
  }
}

interface StepResult { status: "done" | "skipped" | "failed" | "unknown"; detail?: unknown }

/** 内置 PR 送审判定（纯函数，单测可直测）：tfsId 形态 + PR 计数 + sync-config 可达性 → skip/unknown/run。
 *  未知一律 unknown 显性记录，绝不伪装 NOOP（同 finalize planBuiltinRelease 的 2026-11-30 教训）。 */
export function planBuiltinPrRequest(tfsId: string, prCount: number, syncConfigExists: boolean): { action: "skip" | "unknown" | "run"; reason: string } {
  const id = tfsId.trim();
  if (id === "") return { action: "skip", reason: "无 tfs.id（Multica 原生 Issue），PR 送审不适用" };
  if (!/^\d+$/.test(id)) return { action: "unknown", reason: `tfs.id 非法（${id}），PR 送审未执行` };
  if (prCount === 0) return { action: "skip", reason: "免 PR 路由（无业务仓 PR，root@ 直付），PR 送审不适用" };
  if (!syncConfigExists) return { action: "unknown", reason: "sync-config.json 不可达（--config 同目录兄弟文件缺失），PR 送审未执行" };
  return { action: "run", reason: "" };
}

/** 内置 PR 送审（PR 送审落地方案 §3.1 主触发；代码强制——不经 agent 判断、不可被跳过）：
 *  sync-config 解析 = --config 同目录兄弟文件（渲染层与 platform-sync 同源双写，同 finalize 内置 release）。
 *  确定性身份/配置缺口在物化前 UNKNOWN；PR 已物化后的实际送审失败不阻断 materialize，
 *  但 failed/unknown 显性写进 steps——残留绝不允许被汇报吞掉。 */
async function builtinPrRequest(registryConfigPath: string, tfsId: string, prCount: number): Promise<StepResult> {
  const id = tfsId.trim();
  const syncConfigPath = join(dirname(registryConfigPath), "sync-config.json");
  const manual = `需人工核对，或手动执行 rondo tfs pr-request --id ${id || "<tfs-id>"} --config <skills_root>/delivery/config/sync-config.json`;
  const plan = planBuiltinPrRequest(tfsId, prCount, existsSync(syncConfigPath));
  if (plan.action === "skip") return { status: "skipped", detail: plan.reason };
  if (plan.action === "unknown") return { status: "unknown", detail: `${plan.reason}——${manual}` };
  try {
    const r = await cmdPrRequest({ id: Number(id), config: syncConfigPath, dryRun: false });
    if (r.skipped) return { status: "skipped", detail: String(r.skipped) };
    return r.changed
      ? { status: "done", detail: `打 multica:pr_review + 回派 ${String(r.return_to)} + 【bot 待审】评论（回读一致）` }
      : { status: "skipped", detail: "无变化（pr_review 标/回派/待审评论均已在位）" };
  } catch (exc) {
    if (exc instanceof TfsFailError) return { status: "failed", detail: `${exc.message}——${manual}` };
    if (exc instanceof TfsUnknownError) return { status: "unknown", detail: `${exc.message}——${manual}` };
    throw exc;
  }
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[key] = next;
        i++;
      }
    }
  }
  return out;
}

async function main(rawArgs: string[]): Promise<number> {
  const startedAt = Date.now();
  if (wantsHelp(rawArgs)) {
    process.stdout.write(prHelp("pr materialize"));
    return 0;
  }
  const args = parseArgs(rawArgs);
  if (!args.issue || !args.config) {
    process.stderr.write("用法: rondo pr materialize --issue <KEY|id> --config <repo-registry.json>\n");
    return 64;
  }
  const config = absInputPath(args.config);
  if (!existsSync(config)) {
    process.stdout.write(JSON.stringify({
      result: "FAIL", code: "config_missing", reason: `--config 指定的配置文件不存在: ${config}`,
      duration_ms: Date.now() - startedAt,
    }, null, 2) + "\n");
    return 2;
  }
  let cfg: RegistryConfig;
  try {
    cfg = loadConfig<RegistryConfig>(config);
  } catch (exc) {
    process.stdout.write(JSON.stringify({
      result: "FAIL", code: "config_invalid", reason: exc instanceof Error ? exc.message : String(exc),
      duration_ms: Date.now() - startedAt,
    }, null, 2) + "\n");
    return 2;
  }
  try {
    const multica = new MulticaClient(cfg.runtime);
    const tfs = new TfsClient();
    const issue = multica.getIssue(args.issue);
    const md = issue.metadata ?? {};

    // For direct Bug delivery, every required repository must be prepared
    // before PR creation can produce external side effects / move in_review.
    let bugDeliveryByRepo: Map<string, BugDeliveryEntry> | undefined;
    if (md["tfs.type"] === "Bug" && !md["analysis.change_ref"]) {
      assertBugReadyForPr(md);
      const delivery = JSON.parse(md["bug.delivery"]) as BugDeliveryEntry[];
      bugDeliveryByRepo = new Map(delivery.map(item => [item.repo_key, item]));
    }

    if (!md["pr_prep"]) throw new UnknownError(`Issue ${args.issue} 缺少 metadata pr_prep（Engineer 未完成 PR Preparation？）`);
    let prep: PrPrepEntry[];
    try {
      prep = JSON.parse(md["pr_prep"]);
    } catch {
      throw new UnknownError(`Issue ${args.issue} 的 metadata pr_prep 不是合法 JSON`);
    }
    if (!Array.isArray(prep) || prep.length === 0) {
      throw new UnknownError(`Issue ${args.issue} 的 pr_prep 为空（无 required Repository Change？）`);
    }
    // 根仓直付（root@<source_branch>，2026-11-18 免 PR 收口路由）不建 TFS PR：
    // 由 delivery finalize 免 PR 路由直接收敛根仓收敛分支（root_target_branch，缺省 master）。
    // 全部条目都是根仓直付时 current_pr 写 [] 并照常转 in_review（finalize 以
    //「current_pr 缺失或为空 + pr_prep 含 root@ 条目」识别免 PR 路由；混合交付 v1 未覆盖，finalize UNKNOWN）。
    const businessPrep = prep.filter((e) => !(e && typeof e.repo_key === "string" && e.repo_key.startsWith("root@")));
    const skippedRoot = prep.length - businessPrep.length;
    if (skippedRoot > 0) {
      log(`跳过根仓直付登记 ${skippedRoot} 条（root@*，不建 PR，由 finalize 免 PR 路由收敛目标分支）`);
    }
    // Multica 原生 Issue 无 tfs.id：PR 不挂 TFS 工作项关联
    //（materializeOne 对空 tfsId 跳过 --work-items，身份由 Issue 自身与 analysis.change_ref 承载）。
    const tfsId = md["tfs.id"] ?? "";

    // 确定性身份/配置缺口必须先于 PR、current_pr 与状态写入暴露。
    // 原生 Issue 与纯 root@ 仍由同一 planner 豁免；物化后的实际送审失败仍走末尾非阻断残留。
    const prRequestPreflight = planBuiltinPrRequest(
      tfsId,
      businessPrep.length,
      existsSync(join(dirname(config), "sync-config.json")),
    );
    if (prRequestPreflight.action === "unknown") {
      throw new UnknownError(`${prRequestPreflight.reason}；请改用 <skills_root>/delivery/config/repo-registry.json，或补齐同目录 sync-config.json 后重跑`);
    }

    const prs: Array<CurrentPrEntry & { reused: boolean }> = [];
    const failures: unknown[] = [];
    for (const entry of businessPrep) {
      try {
        const bugDelivery = bugDeliveryByRepo?.get(entry.repo_key);
        if (bugDeliveryByRepo && (!bugDelivery || bugDelivery.candidate_commit !== entry.candidate_commit)) {
          throw new FailItem({ repo_key: entry.repo_key, reason: "bug_delivery_identity_mismatch" });
        }
        prs.push(await materializeOne(tfs, cfg, tfsId, entry, undefined, bugDelivery));
      } catch (exc) {
        if (exc instanceof UnknownError) throw exc; // 身份/事实不可确认：整体停止
        if (exc instanceof FailItem) {
          failures.push(exc.detail);
          log(`FAILED(${entry.repo_key}): ${exc.message}`);
          continue;
        }
        throw exc;
      }
    }

    if (failures.length > 0) {
      process.stdout.write(JSON.stringify({ result: "FAIL", prs, failures, duration_ms: Date.now() - startedAt }, null, 2) + "\n");
      return 2;
    }

    // 全部登记完成才回写 + 转状态（02 §10.2：所有 required PR 注册完成后才进 in_review）
    const currentPrValue = JSON.stringify(prs.map(({ reused: _, ...rest }) => rest));
    assertMetadataBudget(issue.metadata ?? {}, { current_pr: currentPrValue }, `Issue ${issue.id} current_pr`);
    multica.setMetadata(issue.id, "current_pr", currentPrValue);
    // --no-start：in_review 是流转事实，不触发 Run（02：状态与 Run 生命周期分离）
    multica.setStatus(issue.id, "in_review");
    // 内置 PR 送审（PR 送审落地方案 §3.1；代码强制——全 PASS 才到达此处，部分仓失败已在上面 FAIL 返回。
    //  failed/unknown 不阻断 PASS（不否定已落账的 PR 事实），但显性写进 steps.tfs_pr_request）
    const prRequestStep = await builtinPrRequest(config, tfsId, prs.length);
    process.stdout.write(JSON.stringify({
      result: "PASS", issue: issue.identifier ?? issue.id, status: "in_review", prs,
      steps: { tfs_pr_request: prRequestStep }, duration_ms: Date.now() - startedAt,
    }, null, 2) + "\n");
    return 0;
  } catch (exc) {
    if (exc instanceof FailError) {
      process.stdout.write(JSON.stringify({
        result: "FAIL", code: "pr_materialize_failed", reason: exc.message, duration_ms: Date.now() - startedAt,
      }, null, 2) + "\n");
      return 2;
    }
    if (exc instanceof UnknownError) {
      process.stdout.write(JSON.stringify({
        result: "UNKNOWN", reason: exc.message, ...rootRepoErrorFields(exc), duration_ms: Date.now() - startedAt,
      }, null, 2) + "\n");
      log(`UNKNOWN: ${exc.message}`);
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=pr；参数解析沿用原脚本实现以保证契约逐字节等价。 */
export function registerPrMaterialize(group: Command): void {
  group
    .command("materialize")
    .description("PR 物化")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
