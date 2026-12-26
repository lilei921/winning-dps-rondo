/**
 * writeback.ts — TFS 收口统一回写（tfs-writeback-decoupling-plan，2026-10-30 用户裁定方案 A）。
 *
 * 定位：PR 审核通过前对 TFS 工作项写动作为零；全部写操作收敛到本命令，在 PR 全部
 *   completed 后由 finalize-delivery 作为 steps.tfs_writeback 调用，也可 standalone
 *   作恢复入口。旧命令 materialize-tasks / resolve-tasks 保留标 deprecated（在途恢复）。
 *
 * 步骤（每步幂等、断点续走；顺序硬约束：子任务全部解决后才走父项链）：
 *   1. 任务物化（仅 需求）：按 active dev.dispatch task_refs 并集和 tasks.md 的工程任务文本
 *      创建/复用/认领 TFS 管理任务；工时独立于工程拆分，历史合法尾注仅作可选兼容输入；
 *   2. commit 关联（仅 需求）：扫描 Change 目录（含归档后位置）evidence*.json 的 commits[]，
 *      按 全部 dispatch 条目（含失效）task_refs 归并，经 tfs-cli workitem link-commits 挂
 *      Artifact Link；链接失败记 commit_link_failed，不阻断（追溯性增强，非硬契约）；
 *   3. 任务解决（仅 需求）：OriginalEstimate 缺失任务先幂等回填（OpenSpec 尾注优先、缺省
 *      默认占位——TFS 过程模板要求置"已解决"时 OE 非空，TF401320；2026-11-18 MULT-19/20），
 *      再逐任务 set-state 已解决 --complete-with-estimate（tfs-cli 内部
 *      按类型链 已建议→活动→已解决 逐跳中转）+ 回读核对（state/RW=0/CW=OE）；
 *   4. 父项回写：
 *      - 需求：set-state 已解决（需求链 已建议→活动→已分析→已解决，由 tfs-cli 逐跳 walk）
 *        + 打 AI-PR-CHECK 信号标（见下）+ 收口评论；delivery.tfs_written 为评论防重键
 *        （状态已写评论未写时不置位，重试补评论）。
 *      - 独立 Bug：状态保持「活动」（人工验收后再关闭，绝不置已解决）+ 摘 multica:running /
 *        multica:pr_review 双标（AI-AUTO-DEV 准入标保留）+ 回派 metadata tfs.assignee 人类 owner
 *        + 打 AI-PR-CHECK 信号标 + 交付完成评论 + 回读确认；delivery.tfs_written 为幂等标记。
 *      - AI-PR-CHECK（2026-12-10 用户裁决）= 仅「PR 已合并」对外信号，非收敛条件：
 *        best-effort 打标（ensurePrCheckTag，幂等 NOOP 内置），失败记 pr_check_tag=failed
 *        不阻断主链、不纳入回读核验；skipped 路径幂等补打；状态语义（已解决/活动）一律不变。
 *
 * 类型分支：tfs.type=Bug → 步骤 1-3 skipped（Bug 交付不建 TFS 子任务），步骤 4 走独立 Bug 语义；
 *   tfs.type=需求 → 全步骤（既有行为不变）；缺失/其他 → UNKNOWN（不默认按需求处理）。
 *
 * 退出码：0 PASS / 2 FAIL（前置，零创建）/ 3 UNKNOWN（部分写入失败，断点续走）/ 64 用法错误。
 * stdout 只出 JSON；日志走 stderr。
 *
 * 用法：rondo tfs writeback --config <repo-registry.json> --issue <KEY> [--root-repo <path>（仅本地测试/应急）]
 * 运行环境：Node ≥ 23.6 直跑（22.6+ 需 --experimental-strip-types）；只用可擦除类型注解；零 npm 依赖。
 */

import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { FailError, UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { MulticaClient, type IssueRecord } from "../../clients/multica.js";
import { TfsClient } from "../../clients/tfs.js";
import { FailError as TfsFailError, UnknownError as TfsUnknownError } from "../../tfs/client.js";
import { resolveRuntimePaths, type RuntimePaths } from "../../clients/runtime-paths.js";
import { resolveChangeDir } from "../delivery/finalize.js";
import { isDirectBugDelivery, assertBugFinalizationFacts, bugDeliveryDigest, type BugCurrentPr } from "../bug/finalize-facts.js";
import { classifyTfsType } from "../analysis/facts.js";
import {
  assigneeMatches,
  cmdWorkItemSetAssignee,
  cmdWorkItemTags,
  splitTags,
} from "../../tfs/api/workitem.js";
import {
  estimateIssue,
  extractTaskText,
  parseEstimate,
  stripEstimateTail,
  truncateTitleText,
  DEFAULT_TASK_ESTIMATE_HOURS,
} from "./materialize-tasks.js";

interface RegistryConfig extends BaseRegistryConfig {
  runtime: BaseRegistryConfig["runtime"];
  registry?: Record<string, { repo_path: string; tfs_repo?: string; tfs_project?: string }>;
}

interface DispatchEntry {
  dispatch_key: string;
  task_refs: string[];
  active: boolean;
  tfs_task_ids?: Record<string, number>;
}

interface TfsWorkItem {
  id: number;
  title?: string | null;
  project?: string | null;
  parentId?: number | null;
  state?: string | null;
  originalEstimate?: number | null;
  remainingWork?: number | null;
  completedWork?: number | null;
  /** tfs-cli query 的全量字段透传（含 System.Tags / System.AssignedTo）。 */
  fields?: Record<string, unknown>;
}

interface EvidenceFile {
  task_refs?: string[];
  commits?: Array<{ repo_path?: string; sha?: string }>;
}

function log(msg: string): void { process.stderr.write(msg + "\n"); }

class Clients {
  private multica: MulticaClient;
  private tfs: TfsClient;
  constructor(cfg: RegistryConfig) {
    this.multica = new MulticaClient(cfg.runtime);
    this.tfs = new TfsClient();
  }

  getIssue(issueKey: string): IssueRecord {
    return this.multica.getIssue(issueKey);
  }

  setMetadata(issueId: string, key: string, value: string): void {
    this.multica.setMetadata(issueId, key, value);
  }

  async tfsQuery(wiql: string, what: string): Promise<TfsWorkItem[]> {
    const out = await this.tfs.run(["query", "--wiql", wiql], what);
    if (!Array.isArray(out)) throw new UnknownError(`${what} 输出不是数组`);
    return out as TfsWorkItem[];
  }

  async tfsCreateTask(opts: { title: string; parent: number; project?: string | null; descriptionFile: string; estimate?: number }): Promise<TfsWorkItem> {
    const cmd = ["workitem", "create", "--type", "任务",
      "--title", opts.title, "--parent", String(opts.parent), "--description-file", opts.descriptionFile];
    if (opts.estimate !== undefined) cmd.push("--estimate", String(opts.estimate));
    if (opts.project) cmd.push("--project", opts.project);
    const out = await this.tfs.run(cmd, `创建 TFS 任务(parent=${opts.parent}, title=${opts.title})`) as TfsWorkItem;
    if (!out?.id) throw new UnknownError("创建 TFS 任务返回缺少 id（结果未知，勿盲目重建——重跑经标题前缀认领）");
    return out;
  }

  async tfsSetState(id: number, state: string, completeWithEstimate = false): Promise<{ via?: string[]; estimateMissing?: boolean }> {
    const cmd = ["workitem", "set-state", "--id", String(id), "--state", state];
    if (completeWithEstimate) cmd.push("--complete-with-estimate");
    const out = await this.tfs.run(cmd, `置 TFS 工作项 ${id} 状态为 ${state}`) as { via?: string[]; estimateMissing?: boolean };
    return out ?? {};
  }

  async tfsSetEstimate(id: number, estimate: number): Promise<{ changed?: boolean }> {
    const out = await this.tfs.run(
      ["workitem", "set-estimate", "--id", String(id), "--estimate", String(estimate)],
      `补写 TFS 工作项 ${id} OriginalEstimate=${estimate}h`,
    ) as { changed?: boolean };
    return out ?? {};
  }

  async tfsComment(id: number, textFile: string): Promise<void> {
    await this.tfs.run(["workitem", "comment", "--id", String(id), "--text-file", textFile], `TFS 工作项 ${id} 评论`);
  }

  /** commit 关联：失败（含 exit 2 部分失败与 UNKNOWN）一律上抛，由调用方记 commit_link_failed（不阻断）。 */
  async tfsLinkCommits(id: number, repo: string, shas: string[], project?: string): Promise<{ linked?: string[]; skipped?: string[]; failed?: Array<{ sha: string; error: string }> }> {
    const cmd = ["workitem", "link-commits", "--id", String(id), "--repo", repo, "--sha", shas.join(",")];
    if (project) cmd.push("--project", project);
    return await this.tfs.run(cmd, `TFS 工作项 ${id} 关联 ${shas.length} 个 commit`) as { linked?: string[]; skipped?: string[]; failed?: Array<{ sha: string; error: string }> };
  }
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { out[key] = next; i++; }
      else out[key] = true;
    }
  }
  return out;
}

function parseDispatches(md: Record<string, string>, issueKey: string): DispatchEntry[] {
  const raw = md["dev.dispatch"];
  if (!raw) return [];
  let dispatches: DispatchEntry[];
  try { dispatches = JSON.parse(raw) as DispatchEntry[]; }
  catch { throw new UnknownError(`Issue ${issueKey} 的 metadata dev.dispatch 不是合法 JSON`); }
  if (!Array.isArray(dispatches)) throw new UnknownError(`Issue ${issueKey} 的 metadata dev.dispatch 不是数组`);
  return dispatches;
}

/** 步骤 1：任务物化（与 materialize-tasks 同源；含映射回写与预估前置）。 */
async function materializeTasks(
  clients: Clients, issue: IssueRecord, issueKey: string, md: Record<string, string>,
  dispatches: DispatchEntry[], activeEntries: DispatchEntry[], unionRefs: string[],
  changeDir: string, tfsId: number,
): Promise<{ created: Record<string, number>; reused: Record<string, number>; adopted: Record<string, number> }> {
  const reasons: string[] = [];
  const tasksPath = join(changeDir, "tasks.md");
  if (!existsSync(tasksPath)) {
    reasons.push(`tasks.md 不存在: ${tasksPath}`);
  }
  let tasksText = "";
  if (reasons.length === 0) {
    tasksText = readFileSync(tasksPath, "utf8");
    const missing = unionRefs.filter((ref) => extractTaskText(tasksText, ref) === null);
    if (missing.length > 0) reasons.push(`task_refs 在 ${tasksPath} 中不可定位: ${missing.join(", ")}`);
    for (const ref of unionRefs) {
      const text = extractTaskText(tasksText, ref);
      if (text === null) continue;
      const issue0 = estimateIssue(text);
      if (issue0) reasons.push(`task ${ref} ${issue0}`);
    }
  }
  if (reasons.length > 0) throw new FailError(reasons.join("；"));

  // 父项核对（WIQL 回读；确定不存在 → FAIL 零创建；查询故障 → UNKNOWN）
  const parentArr = await clients.tfsQuery(`SELECT [System.Id] FROM WorkItems WHERE [System.Id] = ${tfsId}`, `回读 TFS 父工作项 ${tfsId}`);
  if (parentArr.length === 0) throw new FailError(`TFS 父工作项 ${tfsId} 不存在或不可读`);
  const parentProject = parentArr[0].project ?? null;

  const created: Record<string, number> = {};
  const reused: Record<string, number> = {};
  const adopted: Record<string, number> = {};

  for (const ref of unionRefs) {
    // 1) 既有记录（含失效条目）→ 核对仍存在 → reused
    let recordedId: number | undefined;
    for (const d of dispatches) {
      const id = d.tfs_task_ids?.[ref];
      if (typeof id === "number" && id > 0) { recordedId = id; break; }
    }
    if (recordedId !== undefined) {
      const check = await clients.tfsQuery(`SELECT [System.Id] FROM WorkItems WHERE [System.Id] = ${recordedId}`, `核对 TFS 任务 ${recordedId}（ref=${ref}）`);
      if (check.length === 0) {
        throw new UnknownError(`tfs_task_ids 记录的任务 ${recordedId}（ref=${ref}）在 TFS 侧不存在——事实冲突，交 Lead 核对，不擅自重建`);
      }
      reused[ref] = recordedId;
      continue;
    }

    // 2) 孤儿认领：同前缀标题 + 父链接匹配（创建后回写失败遗留）→ adopted
    const prefix = `[${issueKey} ${ref}]`;
    const orphans = (await clients.tfsQuery(
      `SELECT [System.Id] FROM WorkItems WHERE [System.Title] CONTAINS '${prefix}'`,
      `孤儿任务查询(parent=${tfsId}, ref=${ref})`,
    )).filter((wi) => typeof wi.title === "string" && (wi.title as string).startsWith(prefix) && wi.parentId === tfsId);
    if (orphans.length > 0) {
      adopted[ref] = orphans[0].id;
      continue;
    }

    // 3) 创建：TFS 管理投影不强制 OpenSpec Task 提供估算；旧尾注可选兼容。
    const owner = activeEntries.find((d) => (d.task_refs ?? []).includes(ref));
    const rawText = extractTaskText(tasksText, ref) as string;
    const estimate = parseEstimate(rawText);
    const title = `${prefix} ${truncateTitleText(stripEstimateTail(rawText))}`;
    const descriptionFile = join(tmpdir(), `tfs-task-${issueKey}-${ref.replace(/[^\w.-]/g, "_")}.md`);
    writeFileSync(descriptionFile, [
      `Multica Delivery Issue: ${issueKey}`,
      `OpenSpec Change: ${md["analysis.change_ref"] ?? "(未知)"}`,
      `Task ref: ${ref}`,
      `派发身份 dispatch_key: ${owner?.dispatch_key ?? "(未知)"}`,
      `Task: ${rawText}`,
      ...(estimate !== null ? [`预估: ${estimate}h`] : []),
      ``,
      `工程真相以 OpenSpec Change 为准（Reference-not-Replication，本任务不复制需求/验收内容）。`,
    ].join("\n"), "utf8");
    try {
      const wi = await clients.tfsCreateTask({ title, parent: tfsId, project: parentProject, descriptionFile, ...(estimate !== null ? { estimate } : {}) });
      created[ref] = wi.id;
    } finally {
      try { unlinkSync(descriptionFile); } catch { /* 临时文件清理失败不影响主流程 */ }
    }
  }

  // 映射回写：合并进对应 active 条目 tfs_task_ids（含失效条目原样保留）
  const resolved: Record<string, number> = { ...reused, ...adopted, ...created };
  for (const d of activeEntries) {
    const merged: Record<string, number> = { ...(d.tfs_task_ids ?? {}) };
    for (const ref of d.task_refs ?? []) {
      if (typeof resolved[ref] === "number") merged[ref] = resolved[ref];
    }
    d.tfs_task_ids = merged;
  }
  clients.setMetadata(issue.id, "dev.dispatch", JSON.stringify(dispatches));

  return { created, reused, adopted };
}

/** 步骤 2：commit 关联（best-effort；任何单项失败只进 commit_link_failed，不上抛）。 */
async function linkCommits(
  clients: Clients, cfg: RegistryConfig, paths: RuntimePaths, issueKey: string,
  dispatches: DispatchEntry[], changeDir: string, taskIdByRef: Map<string, number>,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { linked: {}, skipped: {}, commit_link_failed: [] as unknown[], evidence_missed: [] as string[] };
  const linked = out.linked as Record<string, string[]>;
  const skippedMap = out.skipped as Record<string, string[]>;
  const linkFailed = out.commit_link_failed as Array<Record<string, unknown>>;
  const evidenceMissed = out.evidence_missed as string[];

  // evidence 发现：只扫 Change 目录顶层 evidence*.json（散落代码仓验证目录的不参与）
  const allRefs = [...new Set(dispatches.flatMap((d) => d.task_refs ?? []))].sort();
  if (allRefs.length === 0) { out.note = "无 dispatch task_refs"; return out; }
  const commitsByRef = new Map<string, Array<{ repo_path?: string; sha?: string }>>();
  let evidenceCount = 0;
  for (const f of readdirSync(changeDir)) {
    if (!/^evidence.*\.json$/i.test(f)) continue;
    let ev: EvidenceFile;
    try { ev = JSON.parse(readFileSync(join(changeDir, f), "utf8")) as EvidenceFile; }
    catch { evidenceMissed.push(`${f}（JSON 解析失败）`); continue; }
    evidenceCount++;
    for (const ref of ev.task_refs ?? []) {
      if (!allRefs.includes(ref)) continue;
      const list = commitsByRef.get(ref) ?? [];
      for (const c of ev.commits ?? []) list.push(c);
      commitsByRef.set(ref, list);
    }
  }
  out.evidence_files = evidenceCount;

  // repo_path → registry repo_key 反解（Run workdir 平铺布局：业务仓 = <runDir>/<repo_path>）；根仓显式跳过。
  // 仓身份按 basename 判定：evidence 由其他 Run 写入，绝对路径前缀必然不同（2026-11-18 MULT-18）；
  // repo.repo_path 在平铺模型下即 basename（repo-context v0.5.0）。
  const registry = cfg.registry ?? {};
  const rootBase = basename(resolve(paths.rootRepo));
  const resolveRepoKey = (repoPath: string): { key: string | null; rootRepo: boolean } => {
    const absBase = basename(resolve(repoPath).toLowerCase());
    if (absBase === rootBase.toLowerCase()) return { key: null, rootRepo: true };
    for (const [key, repo] of Object.entries(registry)) {
      if (absBase === basename(repo.repo_path).toLowerCase()) return { key, rootRepo: false };
    }
    return { key: null, rootRepo: false };
  };

  // 按 (task_ref, repo_key) 归并 sha（去重）
  const shasByTaskRepo = new Map<string, { taskId: number; repo: string; project?: string; shas: string[] }>();
  const rootRepoSkipped: string[] = [];
  for (const [ref, commits] of commitsByRef) {
    const taskId = taskIdByRef.get(ref);
    if (typeof taskId !== "number") continue; // 无任务面的 ref（如失效条目未建任务）不关联
    for (const c of commits) {
      if (!c.sha || !c.repo_path) {
        linkFailed.push({ ref, sha: c.sha ?? null, error: "evidence commit 缺 sha 或 repo_path" });
        continue;
      }
      const { key, rootRepo: isRoot } = resolveRepoKey(c.repo_path);
      if (isRoot) { rootRepoSkipped.push(c.sha); continue; }
      if (!key) {
        linkFailed.push({ ref, sha: c.sha, repo_path: c.repo_path, error: "repo_path 无法反解为 registry repo_key" });
        continue;
      }
      const repoCfg = registry[key];
      if (!repoCfg.tfs_repo) {
        linkFailed.push({ ref, sha: c.sha, repo_key: key, error: `repo_key ${key} 缺少 tfs_repo 配置` });
        continue;
      }
      const k = `${ref}#${key}`;
      // 不传 tfs_project：registry 的 tfs_project 是工作项所属项目，git 仓库可能挂在另一个 TFS 项目下
      // （如 winning-dps-df-datamodel-web 在 WiNEX_Data_Governance），按项目限定会解析不到仓库。
      const bucket = shasByTaskRepo.get(k) ?? { taskId, repo: repoCfg.tfs_repo, shas: [] };
      if (!bucket.shas.includes(c.sha)) bucket.shas.push(c.sha);
      shasByTaskRepo.set(k, bucket);
    }
  }
  if (rootRepoSkipped.length > 0) out.root_repo_skipped = rootRepoSkipped.length;

  for (const [k, bucket] of shasByTaskRepo) {
    const ref = k.split("#")[0];
    try {
      const r = await clients.tfsLinkCommits(bucket.taskId, bucket.repo, bucket.shas);
      if (r.linked?.length) linked[ref] = [...(linked[ref] ?? []), ...r.linked];
      if (r.skipped?.length) skippedMap[ref] = [...(skippedMap[ref] ?? []), ...r.skipped];
      for (const f of r.failed ?? []) linkFailed.push({ ref, task_id: bucket.taskId, ...f });
    } catch (exc) {
      linkFailed.push({ ref, task_id: bucket.taskId, repo: bucket.repo, error: exc instanceof Error ? exc.message : String(exc) });
    }
  }
  return out;
}

/** 步骤 3：任务解决 + 回读核对（逻辑与 resolve-tasks 同源；任一失败 → UNKNOWN 断点续走）。
 * estimateByRef：OpenSpec tasks.md 尾注估算（ref → 小时），供 OE 缺失任务回填优先取值。 */
async function resolveTasks(
  clients: Clients, dispatches: DispatchEntry[], unionRefs: string[], verifyOnly = false,
  estimateByRef?: Map<string, number>,
): Promise<{ resolved: Record<string, number>; estimate_missing: unknown[]; estimate_backfilled: unknown[] }> {
  const idByRef = new Map<string, number>();
  for (const d of dispatches) {
    for (const [ref, id] of Object.entries(d.tfs_task_ids ?? {})) {
      if (typeof id === "number" && id > 0 && !idByRef.has(ref)) idByRef.set(ref, id);
    }
  }
  const unmapped = unionRefs.filter((ref) => !idByRef.has(ref));
  if (unmapped.length > 0) throw new UnknownError(`任务物化后仍有 task_refs 缺映射: ${unmapped.join(", ")}——逻辑缺陷，交 Lead 核对`);

  const resolved: Record<string, number> = {};
  for (const ref of unionRefs) resolved[ref] = idByRef.get(ref) as number;
  const uniqueIds = [...new Set(Object.values(resolved))];
  const refById = new Map<number, string>();
  for (const [ref, id] of Object.entries(resolved)) if (!refById.has(id)) refById.set(id, ref);

  const failed: Array<Record<string, unknown>> = [];
  const estimateMissing: Array<Record<string, unknown>> = [];
  const estimateBackfilled: Array<Record<string, unknown>> = [];

  // OE 回填前置（2026-11-18"按2修复"，MULT-19/20）：TFS 过程模板要求置"已解决"时 OriginalEstimate
  // 非空（HTTP 400 TF401320），而 D3-B 不强制 OpenSpec 估算——复用/认领/无尾注创建的任务在置态前
  // 幂等回填：OpenSpec 尾注优先，缺省补默认占位（审计见输出 estimate_backfilled）。
  // 回填失败的 id 不再置态（必撞同一模板规则），如实列入 failed，重跑幂等续走。
  const backfillFailed = new Set<number>();
  if (!verifyOnly) {
    const preRead = await clients.tfsQuery(
      `SELECT [System.Id] FROM WorkItems WHERE [System.Id] IN (${uniqueIds.join(", ")})`,
      "回填前置读 OriginalEstimate",
    );
    const oeById = new Map<number, number | null>();
    for (const wi of preRead) oeById.set(wi.id, typeof wi.originalEstimate === "number" ? wi.originalEstimate : null);
    for (const id of uniqueIds) {
      if (!oeById.has(id)) {
        failed.push({ ref: refById.get(id), id, error: "回填前置读未找到该任务（不存在或不可读）" });
        backfillFailed.add(id);
        continue;
      }
      const oe = oeById.get(id);
      if (typeof oe === "number" && oe > 0) continue;
      const ref = refById.get(id) as string;
      const fromSpec = estimateByRef?.get(ref);
      const source = typeof fromSpec === "number" && fromSpec > 0 ? "openspec" : "default";
      const estimate = source === "openspec" ? (fromSpec as number) : DEFAULT_TASK_ESTIMATE_HOURS;
      try {
        await clients.tfsSetEstimate(id, estimate);
        estimateBackfilled.push({ ref, id, estimate, source });
      } catch (exc) {
        failed.push({ ref, id, error: `OriginalEstimate 回填失败: ${exc instanceof Error ? exc.message : String(exc)}` });
        backfillFailed.add(id);
      }
    }
  }

  if (!verifyOnly) for (const id of uniqueIds) {
    if (backfillFailed.has(id)) continue;
    try {
      const out = await clients.tfsSetState(id, "已解决", true);
      if (out.estimateMissing) {
        estimateMissing.push({ ref: refById.get(id), id, note: "OriginalEstimate 缺失，仅落库 RemainingWork=0" });
      }
    } catch (exc) {
      failed.push({ ref: refById.get(id), id, error: exc instanceof Error ? exc.message : String(exc) });
    }
  }

  const failedIds = new Set(failed.map((f) => f.id as number));
  const readback = await clients.tfsQuery(
    `SELECT [System.Id] FROM WorkItems WHERE [System.Id] IN (${uniqueIds.join(", ")})`,
    "回读任务状态核对",
  );
  const wiById = new Map<number, TfsWorkItem>();
  for (const wi of readback) wiById.set(wi.id, wi);
  for (const id of uniqueIds) {
    if (failedIds.has(id)) continue;
    const wi = wiById.get(id);
    if (!wi) { failed.push({ ref: refById.get(id), id, error: "回读未找到该任务（不存在或不可读）" }); continue; }
    if (wi.state !== "已解决") { failed.push({ ref: refById.get(id), id, state: wi.state ?? null }); continue; }
    const problems: string[] = [];
    if (wi.remainingWork !== 0) problems.push(`remainingWork=${wi.remainingWork ?? null}（应为 0）`);
    if (typeof wi.originalEstimate === "number" && wi.completedWork !== wi.originalEstimate) {
      problems.push(`completedWork=${wi.completedWork ?? null}（应为 originalEstimate=${wi.originalEstimate}）`);
    }
    if (problems.length > 0) failed.push({ ref: refById.get(id), id, error: `工时字段未落齐: ${problems.join("; ")}` });
  }

  if (failed.length > 0) {
    throw new UnknownError(`部分任务未达'已解决'或工时未落齐（重跑本命令幂等补齐）: ${JSON.stringify(failed)}`);
  }
  return { resolved, estimate_missing: estimateMissing, estimate_backfilled: estimateBackfilled };
}

/** PR 合并信号标（2026-12-10 用户裁决）：仅「PR 已合并」的对外信号，**非收敛条件**——
 *  打标 best-effort，失败记入输出不阻断主链、不纳入 verify 核验；标名常量（无按工作区调整需求）。 */
export const PR_CHECK_TAG = "AI-PR-CHECK";

/** 信号标缺口判定（纯函数；大小写不敏感，与 TFS 标比较惯例一致）。 */
export function needsPrCheckTag(tags: readonly string[]): boolean {
  return !tags.some((t) => t.toLowerCase() === PR_CHECK_TAG.toLowerCase());
}

/** 打 PR 合并信号标（best-effort）：cmdWorkItemTags 自带现态读取与幂等 NOOP；
 *  失败（含项不存在/网络）吞为 failed 记输出——信号标不阻断交付主链。 */
async function ensurePrCheckTag(tfsId: number): Promise<{ status: "already" | "tagged" | "failed"; error?: string }> {
  try {
    const out = await cmdWorkItemTags({ id: tfsId, add: [PR_CHECK_TAG], remove: [] }) as { changed?: boolean };
    return { status: out.changed ? "tagged" : "already" };
  } catch (exc) {
    return { status: "failed", error: exc instanceof Error ? exc.message : String(exc) };
  }
}

/** 父项 TFS 侧现场（状态 / 标记 / 经办人）：Bug 收口的幂等与回读依据。 */
export interface BugParentSide {
  state?: string | null;
  tags: readonly string[];
  assignedTo?: string | null;
}

/** Bug 父项收口计划（纯函数）：
 *  状态保持「活动」（当前不是活动才置位）；摘 multica:running / multica:pr_review 双标；
 *  回派人类 owner。AI-AUTO-DEV 准入标保留（2026-12-09 用户裁决）。 */
export interface BugParentPlan {
  setActive: boolean;
  removeRunning: boolean;
  removePrReview: boolean;
  reassign: boolean;
  changed: boolean;
}

export function planBugParentWriteback(current: BugParentSide, returnTo: string): BugParentPlan {
  const tagSet = new Set(current.tags.map((t) => t.toLowerCase()));
  const setActive = String(current.state ?? "").trim() !== "活动";
  const removeRunning = tagSet.has("multica:running");
  const removePrReview = tagSet.has("multica:pr_review");
  const reassign = !assigneeMatches(current.assignedTo, returnTo);
  return { setActive, removeRunning, removePrReview, reassign, changed: setActive || removeRunning || removePrReview || reassign };
}

/** Bug 父项收敛核验（纯函数）：应活动、应回派人类 owner、bot 租约双标应摘净。
 *  AI-AUTO-DEV 不在核验范围（有意保留）。 */
export function verifyBugParentWriteback(current: BugParentSide, returnTo: string): string[] {
  const problems: string[] = [];
  if (String(current.state ?? "").trim() !== "活动") {
    problems.push(`state=${current.state ?? null}（应为活动）`);
  }
  if (!assigneeMatches(current.assignedTo, returnTo)) {
    problems.push(`AssignedTo=${current.assignedTo ?? null}（应为 ${returnTo}）`);
  }
  const tags = current.tags.map((t) => t.toLowerCase());
  if (tags.includes("multica:running")) problems.push("multica:running 未摘净");
  if (tags.includes("multica:pr_review")) problems.push("multica:pr_review 未摘净");
  return problems;
}

/** 回读 TFS 父项现场（WIQL 单条；字段来自 tfs-cli query 的 fields 透传）。 */
async function readBugParentSide(clients: Clients, tfsId: number): Promise<BugParentSide> {
  const arr = await clients.tfsQuery(
    `SELECT [System.Id] FROM WorkItems WHERE [System.Id] = ${tfsId}`, `回读 TFS 父项 ${tfsId}`,
  );
  if (arr.length !== 1 || arr[0].id !== tfsId) {
    throw new UnknownError(`TFS 父项 ${tfsId} 回读数量异常（${arr.length}）——拒绝在身份不明时写状态`);
  }
  const fields = arr[0].fields ?? {};
  return {
    state: (arr[0].state as string | null | undefined) ?? null,
    tags: splitTags(fields["System.Tags"] as string | null | undefined),
    assignedTo: (fields["System.AssignedTo"] as string | null | undefined) ?? null,
  };
}

/** 独立 Bug 交付完成评论（纯函数，2026-12-09）：首行里程碑标记【bot 交付完成】是人侧 reconcile
 *  的确定性收口信号（人侧影子据此拨 done）；需求路径的收口评论不带本标记，两条链路互不命中。 */
export function buildBugCompletionComment(issueKey: string, returnTo: string): string {
  return `【bot 交付完成】交付完成（Multica ${issueKey}）：Bug 修复 PR 已合并，验证与代码审查证据见 Multica bug.delivery / PR。` +
    `已回派 ${returnTo} 验收；TFS 状态保持「活动」，由验收人确认后关闭。`;
}

/** 独立 Bug 父项回写：不置已解决（保持活动供人工验收）、摘 bot 租约双标、回派人类 owner。 */
async function writebackBugParent(
  clients: Clients, issue: IssueRecord, issueKey: string, md: Record<string, string>, tfsId: number,
): Promise<Record<string, unknown>> {
  const returnTo = String(md["tfs.assignee"] ?? "").trim();
  if (!returnTo) {
    throw new FailError(`Issue ${issueKey} metadata tfs.assignee 缺失/为空——回寄地址不可考，停手不猜（方案 §3.2）`);
  }
  const before = await readBugParentSide(clients, tfsId);
  if (md["delivery.tfs_written"] === "true") {
    const problems = verifyBugParentWriteback(before, returnTo);
    if (problems.length > 0) {
      throw new UnknownError(`delivery.tfs_written 已登记但 TFS Bug 父项未收敛（${problems.join("；")}），拒绝复用过期标记`);
    }
    // 信号标非收敛条件：skipped 路径幂等补打（best-effort，失败只记输出）
    const prCheck = await ensurePrCheckTag(tfsId);
    return {
      status: "skipped", note: "delivery.tfs_written 已置位，Bug 父项回读一致（活动 / 已回派 / 双标已摘）",
      pr_check_tag: prCheck.status, ...(prCheck.error ? { pr_check_tag_error: prCheck.error } : {}),
    };
  }

  const plan = planBugParentWriteback(before, returnTo);
  // 顺序固定：状态 → 摘标 → 回派 → 打 PR 合并信号标 → 评论（中断重跑幂等续接）。
  const stateOut = plan.setActive ? await clients.tfsSetState(tfsId, "活动") : {};
  const removeTags = [
    ...(plan.removeRunning ? ["multica:running"] : []),
    ...(plan.removePrReview ? ["multica:pr_review"] : []),
  ];
  if (removeTags.length > 0) await cmdWorkItemTags({ id: tfsId, add: [], remove: removeTags });
  if (plan.reassign) await cmdWorkItemSetAssignee({ id: tfsId, to: returnTo });
  const prCheck = await ensurePrCheckTag(tfsId);

  const commentFile = join(tmpdir(), `writeback-tfs-comment-${process.pid}.md`);
  writeFileSync(commentFile, buildBugCompletionComment(issueKey, returnTo), "utf8");
  try {
    await clients.tfsComment(tfsId, commentFile);
  } finally {
    try { unlinkSync(commentFile); } catch { /* 忽略 */ }
  }

  const after = await readBugParentSide(clients, tfsId);
  const problems = verifyBugParentWriteback(after, returnTo);
  if (problems.length > 0) {
    throw new UnknownError(`Bug 收口回写回读确认失败（重跑本命令幂等补齐）: ${problems.join("；")}`);
  }
  clients.setMetadata(issue.id, "delivery.tfs_written", "true");
  return {
    status: "done", state: "活动", assigned_to: returnTo,
    removed_tags: removeTags, pr_check_tag: prCheck.status,
    ...(prCheck.error ? { pr_check_tag_error: prCheck.error } : {}),
    ...(stateOut.via?.length ? { via: stateOut.via } : {}), comment: true,
  };
}

/** 步骤 4：父项回写（状态链由 tfs-cli 逐跳 walk；delivery.tfs_written 为评论防重键）。
 *  Bug 走独立语义（保持活动 + 回派 + 摘租约双标），需求保持既有「已解决」行为不变。
 *  两分支均 best-effort 打 AI-PR-CHECK 信号标（PR_CHECK_TAG，非收敛条件，见文件头步骤 4）。 */
async function writebackParent(clients: Clients, issue: IssueRecord, issueKey: string, md: Record<string, string>, tfsId: number): Promise<Record<string, unknown>> {
  if (isDirectBugDelivery(md)) {
    return writebackBugParent(clients, issue, issueKey, md, tfsId);
  }
  if (md["delivery.tfs_written"] === "true") {
    const actual = await clients.tfsQuery(`SELECT [System.Id] FROM WorkItems WHERE [System.Id] = ${tfsId}`, "回读已登记 TFS 父项");
    if (actual.length !== 1 || actual[0].state !== "已解决") {
      throw new UnknownError("delivery.tfs_written 已登记但 TFS 父项未确认已解决，拒绝复用过期标记");
    }
    // 信号标非收敛条件：skipped 路径幂等补打（best-effort，失败只记输出）
    const prCheck = await ensurePrCheckTag(tfsId);
    return {
      status: "skipped", note: "delivery.tfs_written 已置位，父项实际状态已回读",
      pr_check_tag: prCheck.status, ...(prCheck.error ? { pr_check_tag_error: prCheck.error } : {}),
    };
  }
  const stateOut = await clients.tfsSetState(tfsId, "已解决");
  const prCheck = await ensurePrCheckTag(tfsId);
  const commentFile = join(tmpdir(), `writeback-tfs-comment-${process.pid}.md`);
  writeFileSync(commentFile,
    `交付完成（Multica ${issueKey}）：PR 已合并，OpenSpec Change \`${md["analysis.change_ref"] ?? ""}\` 已归档。`, "utf8");
  try {
    await clients.tfsComment(tfsId, commentFile);
  } finally {
    try { unlinkSync(commentFile); } catch { /* 忽略 */ }
  }
  clients.setMetadata(issue.id, "delivery.tfs_written", "true");
  return {
    status: "done", state: "已解决", pr_check_tag: prCheck.status,
    ...(prCheck.error ? { pr_check_tag_error: prCheck.error } : {}),
    ...(stateOut.via?.length ? { via: stateOut.via } : {}), comment: true,
  };
}

/** 来源身份判定（双轨）：tfs.id 在位或 tfs.type 可分类 → TFS 来源；否则 Multica 原生 Issue。 */
export function hasTfsSource(md: Record<string, string>): boolean {
  const id = md["tfs.id"];
  if (!(id === undefined || String(id) === "")) return true;
  return classifyTfsType(md["tfs.type"]) !== null;
}

/** 只读后置条件：核对 TFS 外部真实状态，不创建任务、不更新工时/状态、不追加评论。
 *  注意：AI-PR-CHECK 信号标有意不纳入核验——它是「PR 已合并」的对外信号而非收敛条件，
 *  打标失败（pr_check_tag=failed）不阻断 Issue done。 */
export async function verifyTfsWriteback(cfg: RegistryConfig, issue: IssueRecord): Promise<Record<string, unknown>> {
  const md = issue.metadata ?? {};
  if (md["delivery.tfs_written"] !== "true") {
    throw new UnknownError("未确认 TFS Writeback 完成，拒绝 Issue done");
  }
  // Multica 原生 Issue：无 TFS 外部事实可核对，标记即全部契约。
  if (!hasTfsSource(md)) {
    return { parent: null, note: "skipped_no_tfs_source（Multica 原生 Issue，无 TFS 回写对象）" };
  }
  const tfsId = Number(md["tfs.id"]);
  if (!Number.isInteger(tfsId) || tfsId <= 0) throw new FailError("TFS 父项身份无效");
  const tfsType = md["tfs.type"];
  if (tfsType !== "需求" && tfsType !== "Bug") throw new UnknownError("TFS 来源类型缺失或不支持");
  const clients = new Clients(cfg);
  // 独立 Bug：状态保持「活动」、回派人类 owner、租约双标摘净（不要求父项已解决）。
  if (tfsType === "Bug") {
    const returnTo = String(md["tfs.assignee"] ?? "").trim();
    if (!returnTo) {
      throw new FailError(`TFS 父项 ${tfsId} 的回派地址 metadata tfs.assignee 缺失/为空——停手不猜`);
    }
    const side = await readBugParentSide(clients, tfsId);
    const problems = verifyBugParentWriteback(side, returnTo);
    if (problems.length > 0) {
      throw new UnknownError(`TFS Bug 父项 ${tfsId} 未收敛：${problems.join("；")}；不可仅凭 delivery.tfs_written 完成 Multica Issue`);
    }
    return { parent: tfsId, parent_state: side.state, assigned_to: returnTo, tasks: "skipped_bug" };
  }
  const parent = await clients.tfsQuery(
    `SELECT [System.Id] FROM WorkItems WHERE [System.Id] = ${tfsId}`, "核对 TFS 父项实际完成状态",
  );
  if (parent.length !== 1 || parent[0].id !== tfsId || parent[0].state !== "已解决") {
    throw new UnknownError(`TFS 父项 ${tfsId} 当前未确认已解决；不可仅凭 delivery.tfs_written 完成 Multica Issue`);
  }

  const dispatches = parseDispatches(md, issue.identifier ?? issue.id);
  const active = dispatches.filter((d) => d.active);
  if (active.length === 0) throw new FailError("无有效 dev.dispatch，不能确认 TFS 子任务已完成");
  const taskRefs = [...new Set(active.flatMap((d) => d.task_refs ?? []))].sort();
  if (taskRefs.length === 0) throw new FailError("无当前有效 task_refs，不能确认 TFS 子任务已完成");
  // 复用同一状态/工时回读逻辑；verifyOnly 不进行 set-state，也不重复物化。
  const tasks = await resolveTasks(clients, dispatches, taskRefs, true);
  return { parent: tfsId, parent_state: parent[0].state, tasks: tasks.resolved };
}

/** 核心流程（commander 包装与 finalize 共用）：硬失败上抛 FailError/UnknownError，返回各步明细。 */
export async function executeWriteback(cfg: RegistryConfig, issue: IssueRecord, paths: RuntimePaths | null): Promise<Record<string, unknown>> {
  const clients = new Clients(cfg);
  const issueKey = issue.identifier ?? issue.id;
  const md = issue.metadata ?? {};
  const detail: Record<string, unknown> = { issue: issueKey };

  // D3-B：TFS Work Item/Task 管理只允许在 Delivery Prepare 已确认 PR、工程和归档后执行。
  // 不根据任意调用方的声称直接进行外部写入；准备失败或结果未知时保持零 TFS 副作用。
  if (!md["finalize.pending"]) {
    throw new FailError("TFS Writeback 必须在 delivery finalize --phase prepare 登记 finalize.pending 后执行");
  }
  // Bug mode consumes the existing Delivery Prepare marker, without requiring
  // an OpenSpec Change or a local root repository on the external TFS writer.
  let pending: { prepared_change_ref?: unknown; prepared_kind?: unknown; prepared_bug_digest?: unknown };
  try { pending = JSON.parse(md["finalize.pending"]) as typeof pending; }
  catch { throw new UnknownError("finalize.pending 无法解析，不能执行外部 TFS 写入"); }
  if (isDirectBugDelivery(md)) {
    let prs: BugCurrentPr[];
    try { prs = JSON.parse(md.current_pr ?? "null") as BugCurrentPr[]; }
    catch { throw new UnknownError("Bug current_pr 无法解析"); }
    if (!Array.isArray(prs)) throw new FailError("Bug current_pr 缺失");
    assertBugFinalizationFacts(md, issue.status, prs);
    if (pending.prepared_kind !== "bug" || pending.prepared_bug_digest !== bugDeliveryDigest(md)) {
      throw new FailError("Bug TFS Writeback 必须等待有效的 Bug Delivery Prepare");
    }
  } else {
    const preparedChange = md["analysis.change_ref"];
    if (!paths || !preparedChange || !pending || pending.prepared_change_ref !== preparedChange ||
        !resolveChangeDir(paths, preparedChange).archived) {
      throw new FailError("TFS Writeback 必须等待 Prepare 的 Archive / Git Push 已确认，禁止仅凭 pending 或本地归档执行");
    }
  }

  // Multica 原生 Issue（无 TFS 来源）：外部回写无对象。保留上方 pending/归档顺序契约，
  // TFS 写链整链跳过，仅置位 delivery.tfs_written 作"外部回写已了结"标记
  //（verifyTfsWriteback 对原生 Issue 免 TFS 回读）。
  if (!hasTfsSource(md)) {
    clients.setMetadata(issue.id, "delivery.tfs_written", "true");
    detail.tfs_writeback = "skipped_no_tfs_source";
    detail.note = "Multica 原生 Issue，无 TFS 回写对象；delivery.tfs_written 置位仅作流程了结标记";
    return detail;
  }

  const tfsIdRaw = md["tfs.id"];
  const tfsId = tfsIdRaw ? Number(tfsIdRaw) : NaN;
  if (!tfsIdRaw || !Number.isInteger(tfsId) || tfsId <= 0) {
    throw new FailError(`metadata tfs.id 缺失或不是正整数: ${tfsIdRaw ?? "(缺失)"}`);
  }
  detail.parent = tfsId;

  const tfsType = typeof md["tfs.type"] === "string" ? (md["tfs.type"] as string) : "";
  detail.tfs_type = tfsType || null;
  if (tfsType !== "需求" && tfsType !== "Bug") {
    throw new UnknownError(`Issue ${issueKey} metadata tfs.type 缺失或不是 需求/Bug: ${tfsType || "(缺失)"}——交 Lead 核对来源同步`);
  }

  const dispatches = parseDispatches(md, issueKey);

  if (tfsType === "Bug") {
    detail.tasks = "skipped_bug";
    detail.commit_links = "skipped_bug";
  } else {
    if (!paths) throw new FailError("Requirement TFS Writeback 缺少 OpenSpec 根仓");
    const activeEntries = dispatches.filter((d) => d.active);
    if (activeEntries.length === 0) throw new FailError("dev.dispatch 无 active:true 条目——无任务面可回写");
    const unionRefs = [...new Set(activeEntries.flatMap((d) => d.task_refs ?? []))].sort();
    if (unionRefs.length === 0) throw new FailError("active dispatch 条目的 task_refs 并集为空");
    const changeRef = md["analysis.change_ref"];
    if (!changeRef) throw new FailError("metadata analysis.change_ref 缺失（无法定位 tasks.md）");
    const change = resolveChangeDir(paths, changeRef);

    // 1. 任务物化
    const mat = await materializeTasks(clients, issue, issueKey, md, dispatches, activeEntries, unionRefs, change.dir, tfsId);
    detail.tasks_materialized = mat;

    // 2. commit 关联（best-effort）
    const idByRef = new Map<string, number>();
    for (const d of dispatches) {
      for (const [ref, id] of Object.entries(d.tfs_task_ids ?? {})) {
        if (typeof id === "number" && id > 0 && !idByRef.has(ref)) idByRef.set(ref, id);
      }
    }
    detail.commit_links = await linkCommits(clients, cfg, paths, issueKey, dispatches, change.dir, idByRef);

    // 3. 任务解决 + 回读（OE 缺失任务置态前回填：OpenSpec 尾注优先、缺省默认占位）
    const estimateByRef = new Map<string, number>();
    const tasksTextForEstimate = readFileSync(join(change.dir, "tasks.md"), "utf8");
    for (const ref of unionRefs) {
      const text = extractTaskText(tasksTextForEstimate, ref);
      const est = text !== null ? parseEstimate(text) : null;
      if (est !== null) estimateByRef.set(ref, est);
    }
    detail.tasks_resolved = await resolveTasks(clients, dispatches, unionRefs, false, estimateByRef);
  }

  // 4. 父项回写（Bug 与 需求 共用；子任务全部解决后才到这一步）
  detail.parent_writeback = await writebackParent(clients, issue, issueKey, md, tfsId);

  return detail;
}

async function main(rawArgs: string[]): Promise<number> {
  const args = parseArgs(rawArgs);
  const missingArgs = ["config", "issue"].filter((k) => typeof args[k] !== "string" || args[k] === "");
  if (missingArgs.length > 0) {
    process.stderr.write(
      "用法: rondo tfs writeback --config <repo-registry.json> --issue <KEY>\n" +
      "  [--root-repo <path>]（仅本地测试/人工应急覆盖；默认解析链: --root-repo → MULTICA_ROOT_REPO → Run 清单）\n" +
      `缺少参数: ${missingArgs.join(", ")}\n`,
    );
    return 64;
  }

  try {
    const cfg = loadConfig<RegistryConfig>(args.config as string, { requireRegistry: false });
    const client = new MulticaClient(cfg.runtime);
    const issue = client.getIssue(args.issue as string);
    const paths = isDirectBugDelivery(issue.metadata ?? {}) ? null : resolveRuntimePaths(cfg, { issue, rootRepoArg: args["root-repo"] as string | undefined, need: ["openspec"] });
    const detail = await executeWriteback(cfg, issue, paths);
    process.stdout.write(JSON.stringify({ result: "PASS", ...detail }, null, 2) + "\n");
    return 0;
  } catch (exc) {
    if (exc instanceof FailError) {
      process.stdout.write(JSON.stringify({ result: "FAIL", reason: exc.message }, null, 2) + "\n");
      log(`FAIL: ${exc.message}`);
      return 2;
    }
    if (exc instanceof UnknownError) {
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }, null, 2) + "\n");
      log(`UNKNOWN: ${exc.message}`);
      return 3;
    }
    // tfs/api/workitem 原语（tags / set-assignee）抛 tfs 侧错误类：按业务失败/未知落对应退出码。
    if (exc instanceof TfsFailError) {
      process.stdout.write(JSON.stringify({ result: "FAIL", reason: exc.message }, null, 2) + "\n");
      log(`FAIL: ${exc.message}`);
      return 2;
    }
    if (exc instanceof TfsUnknownError) {
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }, null, 2) + "\n");
      log(`UNKNOWN: ${exc.message}`);
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=tfs；参数解析沿用组内既有实现。 */
export function registerTfsWriteback(group: Command): void {
  group
    .command("writeback")
    .description("TFS 收口统一回写：任务物化+commit 关联+任务解决+父项回写（PR 通过后调用，tfs-writeback-decoupling-plan）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
