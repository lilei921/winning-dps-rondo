/**
 * Analysis 审核收口：核对已完成的 Gate Facts、当前 Issue 与 Workspace，
 * 提交并推送当前 Change 到根仓，推送成功后写入并回读 analysis_review。
 *
 * 2026-11-03 起（analysis-completion-commit-push-plan）：首次分析与定向返工
 * 都经本命令收口，写状态前先把 openspec/changes/<change_ref>/ 提交到根仓当前
 * 分支并 push（白名单路径提交，不夹带根仓其他在飞 WIP；无改动幂等跳过）；
 * push 失败一律 UNKNOWN（exit 3）、状态停留 in_progress——推送成功是进入
 * analysis_review 的前置。
 *
 * 2026-10-30 剥离 TFS 写操作（tfs-writeback-decoupling-plan）：PR 审核通过前
 * 对 TFS 工作项零写入，原此处对 Requirement 的「已分析」回写已移除——
 * 需求状态链 已建议→活动→已分析→已解决 由 PR 通过后的 `rondo tfs writeback`
 * 逐跳补走；本命令输出不再含 tfs_state。
 *
 * 用法：rondo analysis complete --issue <id> --facts <file>
 *   --registry-config <file> --workspace-id <id>
 * 返回：0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。
 */

import { analysisRuntime } from "./runtime.js";
import { multicaPrefix } from "../../clients/multica-environment.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { FailError, UnknownError } from "../../cli/errors.js";
import { logLine as log, markLeafExecuted } from "../../cli/output.js";
import { runCommand, runJson } from "../../clients/spawn.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { resolveRuntimePaths } from "../../clients/runtime-paths.js";
import { git, gitOk, porcelainPaths, unpushedCount } from "../../clients/git.js";
import { assertAnalysisWritable, hasBotState, shadowNoopPayload } from "./guard.js";
import { readChangeSchema, sourceSchemaViolation, nativeSourceSchemaViolation } from "./change-schema.js";
import { changeEvidenceDigest, metadataEvidenceDigest, verifyGateEvidence, verifyGateEvidenceData } from "./gate-evidence.js";
import { parseAnalysisSource, readAnalysisArtifact, readAnalysisSource, repositoryUrl, sameAnalysisSource, type AnalysisSource } from "./source.js";
import { conclusionViolations, normalizeConclusion } from "../../tfs/analysis-block.js";
import { assertMetadataBudget } from "../../clients/metadata-budget.js";
import {
  PreconditionError,
  classifyTfsType,
  conclusionCanonicalJson,
  conclusionHash,
  conclusionRefViolations,
  draftMetadataEntries,
  isConclusionRef,
  loadFactsFile,
  validateDraftFields,
  CONCLUSION_HANDOFF_FILE,
  type ConclusionRef,
  type Facts,
} from "./facts.js";

import { readPublishedGate, assertCommittedGateFiles } from "./published-source.js";
import { helpText, wantsHelp } from "./contract.js";

const TARGET_STATUS = "analysis_review";
const USAGE = helpText("analysis complete");

function loadFacts(path: string): Facts {
  const f = loadFactsFile(path) as Partial<Facts>;
  const missing = validateDraftFields(f);
  if (!f.gate?.result) missing.push("gate.result");
  if (!f.gate?.reasons_ref?.trim()) missing.push("gate.reasons_ref");
  if (missing.length > 0) throw new PreconditionError(`facts 字段缺失或非法: ${missing.join("; ")}`);
  if (f.gate!.result !== "PASS") {
    throw new PreconditionError(`gate.result=${f.gate!.result}，analysis-completion 只接受 PASS（02 §5.4）`);
  }
  return f as Facts;
}

/**
 * 构建本次 draft entries。指针投影的「facts 必须在 Change 内」是**写端**位置约束；
 * stage 已按真实 handoff 位置通过后，complete 可能拿到一份 Change 外的 facts 副本
 * （重放/重跑）。此时结论哈希与内容不依赖路径，按 Change 约定路径重新投影即可
 * （complete 会再从固定 commit 读 handoff 校验哈希与内容，不会放过错配）。
 * 升级前的**存量内联**结论超阈值时保留原内联形态（仅当内容一致）——重放只核验
 * 不写入；正常收口路径的 stage 已保证新数据不会留下这种形态。
 */
function buildDraftEntries(
  f: Facts,
  factsPath: string,
  priorMeta: Record<string, unknown>,
): Record<string, string> {
  try {
    return draftMetadataEntries(f, { factsPath });
  } catch (exc) {
    if (!(exc instanceof PreconditionError)) throw exc;
    const prior = priorMeta["analysis.conclusion"];
    if (typeof prior !== "string" || !prior.trim()) throw exc;
    let parsed: unknown;
    try { parsed = JSON.parse(prior); } catch { throw exc; }
    if (isConclusionRef(parsed)) {
      return draftMetadataEntries(f, { factsPath: `openspec/changes/${f.change_ref}/analysis-handoff.json` });
    }
    if (!f.conclusion || conclusionViolations(parsed).length > 0) throw exc;
    const same = conclusionCanonicalJson(f.conclusion) === conclusionCanonicalJson(normalizeConclusion(parsed as Record<string, unknown>));
    if (!same) throw exc;
    const withoutConclusion: Facts = { ...f, conclusion: undefined };
    return { ...draftMetadataEntries(withoutConclusion, { factsPath }), "analysis.conclusion": prior };
  }
}

/** 从本次将写入的 entries 中识别 conclusion-ref 指针（内联形态返回 null）。 */
function conclusionRefFromEntries(entries: Record<string, string>): ConclusionRef | null {
  const raw = entries["analysis.conclusion"];
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!isConclusionRef(parsed)) return null;
  const violations = conclusionRefViolations(parsed);
  if (violations.length > 0) throw new PreconditionError(`analysis.conclusion 指针非法: ${violations.join("; ")}`);
  return parsed as unknown as ConclusionRef;
}

/**
 * 指针形态复核（方案 §3.3）：在固定 commit 读取 analysis-handoff.json#conclusion，
 * 校验六字段合法、sha256c 与指针一致、内容与本次 facts 一致。任何不一致 fail-closed；
 * 内联形态不进入本函数（旧行为零变化）。
 */
async function verifyConclusionProjection(
  facts: Facts,
  entries: Record<string, string>,
  source: AnalysisSource,
  rootRepo: string | undefined,
): Promise<void> {
  const ref = conclusionRefFromEntries(entries);
  if (!ref || !facts.conclusion) return;
  if (ref.change_ref !== facts.change_ref) throw new PreconditionError("analysis.conclusion 指针的 change_ref 与 facts 不一致");
  const artifact = await readAnalysisArtifact(source, CONCLUSION_HANDOFF_FILE, rootRepo);
  let handoff: unknown;
  try { handoff = JSON.parse(artifact.content); } catch {
    throw new PreconditionError(`${CONCLUSION_HANDOFF_FILE} 不是合法 JSON，conclusion 指针无法核验`);
  }
  const raw = (handoff as Record<string, unknown> | null)?.["conclusion"];
  const violations = conclusionViolations(raw);
  if (violations.length > 0) throw new PreconditionError(`${CONCLUSION_HANDOFF_FILE}#conclusion 非法: ${violations.join("; ")}`);
  const normalized = normalizeConclusion(raw as Record<string, unknown>);
  if (conclusionHash(normalized) !== ref.sha256c) {
    throw new PreconditionError("analysis-handoff.json#conclusion 哈希与 analysis.conclusion 指针不一致（结论在 Gate 后被改动？需重新 stage + Gate）");
  }
  if (conclusionCanonicalJson(facts.conclusion) !== conclusionCanonicalJson(normalized)) {
    throw new PreconditionError("analysis-handoff.json#conclusion 与 facts.conclusion 不一致（事实源必须是同一份结论）");
  }
}

function parseArgs(argv: string[]): { issue: string; facts: string; cli: string; workspaceId: string | null; registryConfig: string | null; rootRepo: string | null } {
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i !== -1 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const issue = get("--issue");
  const facts = get("--facts");
  if (!issue || !facts || !get("--workspace-id") || !get("--registry-config")) {
    process.stderr.write(USAGE);
    process.exit(64);
  }
  return { issue, facts, cli: get("--multica") ?? "multica", workspaceId: get("--workspace-id"), registryConfig: get("--registry-config"), rootRepo: get("--root-repo") };
}

/** 读取唯一推送地址；拒绝凭据 URL，避免在 metadata 中保存认证信息。 */
function pushRepositoryUrl(root: string): string {
  const urls = gitOk(root, ["remote", "get-url", "--push", "--all", "origin"], "读取推送仓库").split(/\r?\n/);
  if (urls.length !== 1) throw new UnknownError("origin 必须有唯一推送地址，无法确定规范来源");
  return repositoryUrl(urls[0]);
}

/**
 * 非 TFS 来源（gitee SSH 等）读固定版本工件需要根仓检出路径；TFS 来源走 REST 不需要。
 * 重放/派发等历史上"无根仓挂载"的场景尽力解析，解析不到传 undefined——TFS 行为不变，
 * 非 TFS 会在读取点给出明确 UNKNOWN。
 */
function bestEffortRootRepo(cfg: BaseRegistryConfig, issue: Record<string, unknown>, rootRepoArg: string | null): string | undefined {
  try {
    return resolveRuntimePaths(cfg, {
      issue: issue as { project_id?: string | null },
      rootRepoArg: rootRepoArg ?? undefined,
      need: ["openspec"],
    }).rootRepo;
  } catch {
    return undefined;
  }
}

/**
 * 提交并推送当前 Change（2026-11-03，analysis-completion-commit-push-plan）：
 * 只提交 openspec/changes/<change_ref>/ 白名单路径——分析期根仓合法持有其他
 * 在飞 Delivery 的未提交 WIP，不要求全仓干净；但暂存区出现本
 * Change 之外的内容时拒绝夹带（UNKNOWN，不自动 unstage）。
 * 本命令的 push 策略：当前检出分支 + rev-list 幂等 + 失败 pull --rebase
 * 有界重试 ≤3，仍失败 UNKNOWN（本地 Commit 保留）；不复用归档的快进策略。
 */
function commitAndPushChange(
  cfg: BaseRegistryConfig,
  issue: Record<string, unknown>,
  issueKey: string,
  facts: Facts,
  priorMeta: Record<string, unknown>,
  rootRepoArg: string | null,
): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  const paths = resolveRuntimePaths(cfg, {
    issue: issue as { project_id?: string | null },
    rootRepoArg: rootRepoArg ?? undefined,
    need: ["openspec"],
  });
  const root = paths.rootRepo;
  const branchRes = git(root, ["symbolic-ref", "--short", "HEAD"]);
  if (branchRes.status !== 0 || !branchRes.stdout.trim()) {
    throw new UnknownError("根仓处于 detach HEAD 或无法探测当前分支（无法确定 push 目标）");
  }
  const branch = branchRes.stdout.trim();
  detail.branch = branch;

  const changePrefix = `openspec/changes/${facts.change_ref}/`;
  // git 会把完全未跟踪的目录折叠成祖先目录条目（如 `?? openspec/`），
  // 因此除前缀命中外，还要命中"包含本 Change 的祖先未跟踪目录"。
  const changed = porcelainPaths(root).filter((p) =>
    p.startsWith(changePrefix) || changePrefix.startsWith(p.endsWith("/") ? p : `${p}/`));
  if (changed.length > 0) {
    gitOk(root, ["add", "-A", "--", changePrefix], "暂存本 Change 改动");
    const staged = gitOk(root, ["diff", "--cached", "--name-only"], "核对暂存区")
      .split(/\r?\n/).filter(Boolean);
    const foreign = staged.filter((p) => !p.startsWith(changePrefix));
    if (foreign.length > 0) {
      throw new UnknownError(`根仓暂存区存在本 Change 之外的内容（拒绝夹带提交，需人工清理）: ${foreign.slice(0, 5).join(", ")}`);
    }
    const tfsId = String(priorMeta["tfs.id"] ?? "").trim();
    const msg = `analysis: ${facts.change_ref} (${issueKey}${tfsId ? ` / tfs ${tfsId}` : ""})`;
    gitOk(root, ["commit", "-m", msg], "根仓提交");
    detail.committed = changed.length;
  } else {
    detail.committed = "skipped_no_changes";
  }

  // push：有未推送提交才推；失败 pull --rebase 有界重试 ≤3。
  // 首推分支（origin/<branch> 不存在）由 unpushedCount 按"全部未推送"处理，不再 UNKNOWN。
  detail.repo_url = pushRepositoryUrl(root);
  for (let attempt = 1; ; attempt++) {
    if (unpushedCount(root, branch) === "0") { detail.pushed = true; break; }
    const push = git(root, ["push", "origin", branch]);
    if (push.status === 0) { detail.pushed = true; break; }
    if (attempt >= 3) {
      throw new UnknownError(`根仓 push 失败（已重试 ${attempt} 次）: ${push.stderr.trim().slice(0, 300)}（本地 Commit 保留，恢复时只补 push）`);
    }
    log(`push 失败，pull --rebase 后重试（第 ${attempt} 次）`);
    gitOk(root, ["pull", "--rebase", "origin", branch], "push 失败后 rebase 对齐");
  }
  return detail;
}

/** Workspace 配置始终校验（身份一致即可）；TFS 剥离后不再依赖 TFS CLI。 */
export function assertRegistryWorkspace(path: string, workspaceId: string): void {
  let cfg: { runtime?: { workspace_id?: string } };
  try {
    cfg = JSON.parse(readFileSync(path, "utf8"));
  } catch (exc) {
    throw new UnknownError(`无法读取 Analysis Registry: ${exc}`);
  }
  if (cfg.runtime?.workspace_id !== workspaceId) {
    throw new UnknownError("Analysis Registry 的 runtime.workspace_id 与 --workspace-id 不一致");
  }
}

async function main(rawArgs: string[]): Promise<number> {
  if (wantsHelp(rawArgs)) {
    process.stdout.write(USAGE);
    return 0;
  }
  const args = parseArgs(rawArgs);
  const ws = ["--workspace-id", args.workspaceId!];
  try {
    const runtime = analysisRuntime(rawArgs, args.cli, args.workspaceId);
    const MC = multicaPrefix(runtime);

    // 0. 确认 Issue 在当前工作区可读取（transient：空 stdout 瞬态重试一次，P0）
    const before = runJson([...MC, "issue", "get", args.issue, ...ws, "--output", "json"], "读取 Issue", undefined, { transient: true }) as Record<string, unknown>;
    if (!before.id) throw new UnknownError(`Issue ${args.issue} 不可读取（不存在或不属于当前工作区）`);

    const priorMeta = runJson([...MC, "issue", "metadata", "list", args.issue, ...ws, "--output", "json"], "核对当前分析身份", undefined, { transient: true }) as Record<string, unknown>;
    if (hasBotState(priorMeta)) {
      process.stdout.write(JSON.stringify(shadowNoopPayload(args.issue, priorMeta, {
        changed: false,
        metadata_keys: [],
      }), null, 2) + "\n");
      return 0;
    }

    const facts = loadFacts(args.facts);
    // entries 依赖 priorMeta（指针投影在 Change 外的重放回退），故在读取后构建
    const draftEntries = buildDraftEntries(facts, args.facts, priorMeta);
    const entries: Record<string, string> = {
      ...draftEntries,
      "analysis.gate.result": facts.gate.result,
      "analysis.gate.reasons_ref": facts.gate.reasons_ref,
    };
    // 身份双轨：TFS 来源按 tfs.type 分类；Multica 原生 Issue 按 analysis.change_kind 承载身份。
    const tfsKind = classifyTfsType(priorMeta["tfs.type"]);
    const hasTfsSource = !(priorMeta["tfs.id"] === undefined || priorMeta["tfs.id"] === null || String(priorMeta["tfs.id"]) === "") || tfsKind !== null;
    if (hasTfsSource && !tfsKind) throw new UnknownError(`tfs.type 缺失或不支持: ${String(priorMeta["tfs.type"] ?? "")}`);
    if (!hasTfsSource && priorMeta["analysis.change_kind"] !== "corrective" && priorMeta["analysis.change_kind"] !== "intentional") {
      throw new UnknownError("Multica 原生 Issue 缺少 analysis.change_kind（corrective/intentional）——无 TFS 来源时身份分类必填");
    }
    // 预算预检（写入前，不依赖推送）：先在读到的现状上判一次，避免先推送一个
    // 无法登记审核来源的 Change；analysis.source 精确字节在最终写入前再判一次。
    assertMetadataBudget(priorMeta, entries, `Issue ${args.issue} analysis complete`);
    const sourceViolation = (schema: Parameters<typeof sourceSchemaViolation>[1]): string | null =>
      hasTfsSource ? sourceSchemaViolation(tfsKind, schema) : nativeSourceSchemaViolation(priorMeta, schema);
    assertRegistryWorkspace(args.registryConfig!, args.workspaceId!);
    const cfg = loadConfig<BaseRegistryConfig>(args.registryConfig!, { requireRegistry: false, requireTfs: false });
    // 根仓资源查询与 Issue 读写使用同一环境，包含显式 --profile/--multica 覆盖。
    cfg.runtime = runtime;

    // 审核中的重放只核验已发布来源，不用当前工作树或已前进的 HEAD 改写审核基线。
    if (!assertAnalysisWritable(before, priorMeta, "complete", entries)) {
      const source = readAnalysisSource(priorMeta);
      const replayRoot = bestEffortRootRepo(cfg, before, args.rootRepo);
      const published = await readPublishedGate(source, replayRoot);
      const violation = sourceViolation(published.schema);
      if (violation) throw new PreconditionError(violation);
      const missing = validateDraftFields(facts, published.schema);
      if (missing.length) throw new PreconditionError(missing.join("; "));
      verifyGateEvidenceData(published.gate, facts, published.schema, String(before.id), args.workspaceId!, priorMeta);
      await readAnalysisArtifact(source, "tasks.md", replayRoot);
      await verifyConclusionProjection(facts, entries, source, replayRoot);
      const latest = runJson([...MC, "issue", "get", args.issue, ...ws, "--output", "json"], "重放后核对审核状态") as Record<string, unknown>;
      const current = runJson([...MC, "issue", "metadata", "list", args.issue, ...ws, "--output", "json"], "重放后核对来源") as Record<string, unknown>;
      if (String(latest.status ?? latest.status_name ?? "") !== TARGET_STATUS ||
          !sameAnalysisSource(source, readAnalysisSource(current)) || metadataEvidenceDigest(current) !== metadataEvidenceDigest(priorMeta) ||
          Object.entries(entries).some(([k, v]) => current[k] !== v)) throw new UnknownError("审核重放期间状态或来源已变化，停止放行");
      process.stdout.write(JSON.stringify({ result: "PASS", issue: args.issue, status: TARGET_STATUS,
        metadata_keys: [...Object.keys(entries), "analysis.source"], analysis_source: source,
        root_commit: { branch: source.branch, commit: source.commit, pushed: true, committed: "skipped_review_replay" } }, null, 2) + "\n");
      return 0;
    }

    // Gate 已按 Schema 验证；Complete 再次读取持久化 Change，防止在 Gate 之后
    // 漏传 Intentional AI Review 或把来源类型与工程契约错误组合写进审核状态。
    const rootPaths = resolveRuntimePaths(cfg, {
      issue: before as { project_id?: string | null },
      rootRepoArg: args.rootRepo ?? undefined,
      need: ["openspec"],
    });
    const schema = readChangeSchema(join(rootPaths.openspecRoot, "changes", facts.change_ref));
    const schemaIssues = validateDraftFields(facts, schema);
    if (schemaIssues.length > 0) throw new PreconditionError(`当前 Schema 的 Facts 校验失败: ${schemaIssues.join("; ")}`);
    const violation = sourceViolation(schema);
    if (violation) throw new PreconditionError(violation);
    // Facts 中的 PASS 声明不足以提交审核：必须有与当前 Issue、Workspace、
    // Change Kind / Schema 和工件快照一致的 Gate 结果文件。
    const gateEvidence = verifyGateEvidence(rootPaths.rootRepo, facts, schema, String(before.id), args.workspaceId!, priorMeta);
    const writable = assertAnalysisWritable(before, priorMeta, "complete", entries);
    let rootCommit: Record<string, unknown> | null = null;
    if (writable) {
      for (const [key, value] of Object.entries(draftEntries)) {
        if (String(priorMeta[key] ?? "") !== value) {
          throw new PreconditionError(`draft metadata ${key} 与本次 Facts 不一致；必须先完成 analysis stage 和 Gate`);
        }
      }
      // 来源已写入但状态未切换时，以固定版本 Gate 识别同一审核包，不能顺带推送新 HEAD。
      let recovered: AnalysisSource | undefined;
      if (priorMeta["analysis.source"] !== undefined) {
        const saved = parseAnalysisSource(priorMeta["analysis.source"]);
        if (saved.change_ref === facts.change_ref) {
          const published = await readPublishedGate(saved, rootPaths.rootRepo);
          if (published.gate.change_digest === gateEvidence.change_digest && published.gate.metadata_digest === gateEvidence.metadata_digest) {
            verifyGateEvidenceData(published.gate, facts, schema, String(before.id), args.workspaceId!, priorMeta, gateEvidence.change_digest);
            if (published.schema !== schema) throw new UnknownError("已保存来源的 Schema 与当前审核包不一致");
            recovered = saved;
          }
        }
      }
      if (recovered) {
        rootCommit = { repo_url: recovered.repo_url, branch: recovered.branch, commit: recovered.commit,
          committed: "skipped_no_changes", pushed: true, reused_source: true };
      } else {
        rootCommit = commitAndPushChange(cfg, before, args.issue, facts, priorMeta, args.rootRepo);
      }
      if (changeEvidenceDigest(join(rootPaths.openspecRoot, "changes", facts.change_ref), priorMeta) !== gateEvidence.change_digest) {
        throw new UnknownError("根仓 Commit/Push 后 Change 工件发生变化，必须重新执行 Analysis Gate");
      }
      if (!recovered && pushRepositoryUrl(rootPaths.rootRepo) !== rootCommit.repo_url) throw new UnknownError("推送期间 origin 地址已变化，无法确定规范来源");
      const source = recovered ?? parseAnalysisSource({ repo_url: rootCommit.repo_url, branch: rootCommit.branch,
        commit: gitOk(rootPaths.rootRepo, ["rev-parse", "HEAD"], "读取最终 commit"), change_ref: facts.change_ref }, facts.change_ref);
      assertCommittedGateFiles(rootPaths.rootRepo, source, priorMeta, gateEvidence.change_digest);
      const remoteTasks = await readAnalysisArtifact(source, "tasks.md", rootPaths.rootRepo);
      const localBlob = gitOk(rootPaths.rootRepo, ["rev-parse", `${source.commit}:openspec/changes/${facts.change_ref}/tasks.md`], "核对任务快照");
      if (remoteTasks.object_id !== localBlob) throw new UnknownError("远端规范与最终 Git commit 不一致");
      const publishedGate = await readPublishedGate(source, rootPaths.rootRepo);
      if (publishedGate.schema !== schema) throw new UnknownError("远端规范 Schema 与 Gate 不一致");
      verifyGateEvidenceData(publishedGate.gate, facts, schema, String(before.id), args.workspaceId!, priorMeta, gateEvidence.change_digest);
      assertCommittedGateFiles(rootPaths.rootRepo, source, priorMeta, gateEvidence.change_digest);
      if (!recovered && gitOk(rootPaths.rootRepo, ["rev-parse", "HEAD"], "回读最终 commit") !== source.commit) throw new UnknownError("核验期间 HEAD 已变化，停止发布");
      rootCommit.commit = source.commit;
      rootCommit.repo_url = source.repo_url;
      entries["analysis.source"] = JSON.stringify(source);
      // 指针形态复核固定 commit 内的 handoff（内联形态无操作）
      await verifyConclusionProjection(facts, entries, source, rootPaths.rootRepo);
      const latestMeta = runJson([...MC, "issue", "metadata", "list", args.issue, ...ws, "--output", "json"], "提交审核前核对 Facts") as Record<string, unknown>;
      if (latestMeta["analysis.source"] !== priorMeta["analysis.source"]) throw new UnknownError("收口期间 analysis.source 已被其他流程更新，停止覆盖");
      if (metadataEvidenceDigest(latestMeta) !== gateEvidence.metadata_digest) {
        throw new UnknownError("根仓 Commit/Push 期间 Analysis Facts 发生变化，必须重新执行 Analysis Gate");
      }
      // 最终写入前按最新现状 + 完整 entries（含 analysis.source）再判一次预算
      assertMetadataBudget(latestMeta, entries, `Issue ${args.issue} analysis complete`);
      const liveIssue = runJson([...MC, "issue", "get", args.issue, ...ws, "--output", "json"], "发布前核对 Issue 状态") as Record<string, unknown>;
      if (String(liveIssue.status ?? liveIssue.status_name ?? "") !== "in_progress") throw new UnknownError("收口期间 Issue 已离开 in_progress，停止发布审核");
      for (const [k, v] of Object.entries(entries)) {
        runJson([...MC, "issue", "metadata", "set", args.issue,
                 "--key", k, "--value", v, "--type", "string", ...ws, "--output", "json"],
                `写入 metadata(key=${k})`);
      }
      // 来源在切换审核状态前必须回读成功，避免 Human 看到没有版本指针的审核包。
      const published = runJson([...MC, "issue", "metadata", "list", args.issue, ...ws, "--output", "json"], "回读审核来源") as Record<string, unknown>;
      if (Object.entries(entries).some(([k, v]) => String(published[k]) !== v)) throw new UnknownError("审核 metadata 回读不一致，未进入 analysis_review");
      const statusCp = runCommand([...MC, "issue", "status", args.issue, TARGET_STATUS, "--no-start", ...ws, "--output", "json"]);
      if (statusCp.status !== 0) {
        throw new UnknownError(`写入状态失败 rc=${statusCp.status}: ${statusCp.stderr.trim()}`);
      }
    }

    // 3. 回读确认
    const issue = runJson([...MC, "issue", "get", args.issue, ...ws, "--output", "json"], "回读 Issue", undefined, { transient: true }) as Record<string, unknown>;
    const meta = runJson([...MC, "issue", "metadata", "list", args.issue, ...ws, "--output", "json"], "回读 metadata", undefined, { transient: true }) as Record<string, unknown>;
    const mismatches: string[] = [];
    const statusNow = String(issue.status ?? issue.status_name ?? "");
    if (statusNow !== TARGET_STATUS) mismatches.push(`status=${statusNow}（期望 ${TARGET_STATUS}）`);
    for (const [k, v] of Object.entries(entries)) {
      if (String(meta[k]) !== v) mismatches.push(`metadata ${k} 回读不一致`);
    }
    if (mismatches.length > 0) {
      process.stdout.write(JSON.stringify({ result: "FAIL", reason: "回读校验不一致", mismatches }, null, 2) + "\n");
      return 2;
    }

    // TFS 剥离（tfs-writeback-decoupling-plan）：此处不再有 TFS 写段——
    // 需求/Bug 的状态链由 PR 通过后的 `rondo tfs writeback` 统一逐跳补走。
    process.stdout.write(JSON.stringify({
      result: "PASS",
      issue: args.issue,
      status: TARGET_STATUS,
      metadata_keys: Object.keys(entries),
      root_commit: rootCommit,
    }, null, 2) + "\n");
    return 0;
  } catch (exc) {
    if (exc instanceof PreconditionError || exc instanceof FailError) {
      process.stdout.write(JSON.stringify({ result: "FAIL", reason: exc.message }, null, 2) + "\n");
      return 2;
    }
    if (exc instanceof UnknownError) {
      log(`UNKNOWN: ${exc.message}`);
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }, null, 2) + "\n");
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=analysis；参数解析沿用原脚本实现以保证契约逐字节等价。 */
export function registerAnalysisComplete(group: Command): void {
  group
    .command("complete")
    .description("analysis-completion 的确定性收口（02 §5.4）：提交推送当前 Change 后写入 analysis_review")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      process.exitCode = await main(cmd.args);
    });
}
