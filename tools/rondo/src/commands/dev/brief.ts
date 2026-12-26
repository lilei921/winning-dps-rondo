/**
 * dev brief —— 开发阶段一次性只读事实汇总（MULT-7 P1-1）。
 *
 * 背景：MULT-7 Run10 FE 阶段每轮开工重复探测 --config 路径、读 Issue/metadata、check-dispatch、
 * 猜 change 目录/任务清单/仓库 checkout 与分支，18 个需求轮消耗 1,020,304 tokens。
 * 本命令把一次开工必须知道的只读事实合并为单条 JSON：
 *   配置自动发现/校验 → Issue 事实 → 派发预检（覆盖/冲突/唯一归属）
 *   → 根仓/openspec 解析 → change 目录与 tasks 任务清单
 *   → registry 仓库 checkout 状态（分支/HEAD/脏污/目标分支）
 *   → pr-prep 草稿（candidate_commit/source/target/description 路径）
 *   → 模板片段（commit message / evidence 路径 / references）→ 下一步命令。
 *
 * 红线：零写入（不写任何文件/metadata/平台状态）；不做 approval/evidence 判定；
 * contract_files 由 dev finish/evidence-init 计算——本命令只给路径与模板，不预填 PASS。
 *
 * 用法: rondo dev brief --issue <KEY> [--config <repo-registry.json>]
 *        [--task-refs <a,b>] [--engineer-id <id>] [--change-ref <ref>] [--repos <key,...>]
 *        [--compact|--summary]
 * 退出码：0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。stdout 仅 JSON，日志走 stderr。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { parseFlags } from "../../cli/chain.js";
import { logLine as log, markLeafExecuted } from "../../cli/output.js";
import { resolveRepoRegistryConfig, skillLayoutFields } from "../../clients/config-discovery.js";
import type { BaseRegistryConfig } from "../../clients/config.js";
import { loadDispatchFacts, type DispatchEntry, type DispatchFacts } from "./dispatch-facts.js";
import { resolveChangeDir } from "../delivery/finalize.js";
import { projectRecovery } from "../delivery/recovery-projection.js";
import { git, resolveRootTargetBranch } from "../../clients/git.js";
import { MulticaClient, type IssueRecord } from "../../clients/multica.js";
import { readRunHealth } from "../../clients/run-health.js";
import {
  resolveRuntimePaths,
  rootRepoErrorFields,
  type RuntimePaths,
} from "../../clients/runtime-paths.js";
import {
  validationBriefProjection,
  type ValidationBriefProjection,
} from "../../clients/validation-config.js";
import { devHelp, wantsHelp } from "./contract.js";
import { ISSUE_READ_LIMITS } from "./start.js";
import { defaultEvidencePath } from "./evidence-init.js";

const USAGE =
  "用法: rondo dev brief --issue <KEY> [--config <repo-registry.json>]\n" +
  "  [--task-refs <a,b>] [--engineer-id <id>] [--change-ref <ref>] [--repos <key,...>]\n";

const CHANGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CHECKBOX_LINE = /^\s*[-*]\s*\[(.)\]\s+(\d+(?:\.\d+)*)(?=[\s:：]|$)(.*)$/;
const SHA40_RE = /^[0-9a-f]{40}$/;

interface RegistryRepo {
  repo_path?: string;
  repo_type?: string;
  default_target_branch?: string;
  validation?: unknown;
}

interface BriefConfig extends BaseRegistryConfig {
  registry?: Record<string, RegistryRepo>;
}

interface ParsedTask {
  ref: string;
  checked: boolean;
  text: string;
}

interface RepoFact {
  repo: string;
  repo_key: string;
  repo_path: string | null;
  path: string | null;
  workdir: string | null;
  repo_type: string;
  checked_out: boolean;
  branch: string | null;
  head: string | null;
  dirty: number | null;
  target_branch: string | null;
  preflight: {
    command: string;
    last_result: { status: "not_recorded" };
  };
  validation: ValidationBriefProjection;
}

interface PrPrepDraft {
  repo: string;
  candidate_commit: string;
  title: string;
  source_branch: string;
  target_branch?: string;
  description?: string;
  source: "local_head_draft";
  authoritative: false;
}

export function parseTaskLines(content: string): ParsedTask[] {
  const out: ParsedTask[] = [];
  for (const raw of content.split("\n")) {
    const m = raw.replace(/\r$/, "").match(CHECKBOX_LINE);
    if (!m) continue;
    const mark = m[1];
    out.push({ ref: m[2], checked: mark === "x" || mark === "X", text: m[3].trim().slice(0, 200) });
  }
  return out;
}

function parseDispatchMeta(raw: string | undefined): DispatchEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as DispatchEntry[]) : [];
  } catch {
    return [];
  }
}

function uniqueActiveChangeRefs(entries: DispatchEntry[]): string[] {
  return [
    ...new Set(
      entries
        .filter((e) => e.active === true && typeof e.change_ref === "string" && e.change_ref.trim() !== "")
        .map((e) => (e.change_ref as string).trim()),
    ),
  ];
}

function uniqueActiveEngineerIds(entries: DispatchEntry[]): string[] {
  return [
    ...new Set(
      entries
        .filter((e) => e.active === true && typeof e.engineer_id === "string" && e.engineer_id.trim() !== "")
        .map((e) => (e.engineer_id as string).trim()),
    ),
  ];
}

function readGitFacts(dir: string): { branch: string | null; head: string | null; title: string | null; dirty: number | null } {
  const branchCp = git(dir, ["branch", "--show-current"]);
  const branch = branchCp.status === 0 ? branchCp.stdout.trim() || null : null;
  const logCp = git(dir, ["log", "-1", "--format=%H%n%s"]);
  let head: string | null = null;
  let title: string | null = null;
  if (logCp.status === 0) {
    const lines = logCp.stdout.split(/\r?\n/);
    const first = (lines[0] ?? "").trim();
    if (SHA40_RE.test(first)) head = first;
    title = (lines[1] ?? "").trim() || null;
  }
  const stCp = git(dir, ["status", "--porcelain"]);
  const dirty = stCp.status === 0 ? stCp.stdout.split(/\r?\n/).filter((l) => l.trim() !== "").length : null;
  return { branch, head, title, dirty };
}

function sanitizeSuffix(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "-");
}

function quoted(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

/** --compact/--summary：去掉模板与引用路径大段，保留状态/事实/next_commands/duration_ms。 */
export function compactBriefPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const { templates: _templates, references: _references, ...rest } = payload;
  return { ...rest, compact: true, omitted_fields: ["templates", "references"] };
}

function writeOut(payload: Record<string, unknown>, exitCode: number): number {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  return exitCode;
}

async function main(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(devHelp("dev brief"));
    return 0;
  }
  const startedAt = Date.now();
  const { values, flags } = parseFlags(argv);
  const issue = (values.issue ?? "").trim();
  if (!issue) {
    process.stderr.write(USAGE);
    return 64;
  }
  if (flags.has("config") && !values.config) {
    process.stderr.write("--config 缺少路径值\n" + USAGE);
    return 64;
  }
  const taskRefs = (values["task-refs"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const engineerIdArg = (values["engineer-id"] ?? "").trim() || null;
  const changeRefArgRaw = (values["change-ref"] ?? "").trim();
  const changeRefArg = changeRefArgRaw || null;
  const reposFilter = values.repos !== undefined
    ? values.repos.split(",").map((s) => s.trim()).filter(Boolean)
    : null;
  if (reposFilter !== null && reposFilter.length === 0) {
    process.stderr.write("--repos 不能为空\n" + USAGE);
    return 64;
  }
  if (changeRefArg && !CHANGE_REF_RE.test(changeRefArg)) {
    return writeOut({ result: "FAIL", issue, code: "invalid_change_ref", reasons: [`--change-ref 非法: ${changeRefArg}`] }, 2);
  }

  // 1. 配置：显式 --config 优先，缺省固定候选自动发现。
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
  const cfg = resolved.cfg as BriefConfig;
  const configPath = resolved.configPath;
  const configSource = resolved.source;
  const layoutFields = skillLayoutFields(configPath, "engineering");

  // 2. Issue 事实（有界重试；失败属不可确认）。
  let issueRec: IssueRecord;
  const client = new MulticaClient(cfg.runtime);
  try {
    issueRec = client.getIssue(issue, ISSUE_READ_LIMITS);
  } catch (exc) {
    return writeOut({
      result: "UNKNOWN",
      issue,
      code: "issue_read",
      reasons: [exc instanceof Error ? exc.message : String(exc)],
      config_path: configPath,
      ...layoutFields,
    }, 3);
  }
  const meta = issueRec.metadata ?? {};
  const tfsIdRaw = (meta["tfs.id"] ?? "").trim();
  const tfsId = /^\d+$/.test(tfsIdRaw) ? tfsIdRaw : null;
  const tfsType = (meta["tfs.type"] ?? "").trim() || null;
  const changeKind = (meta["analysis.change_kind"] ?? "").trim() || null;
  const dispatchMetaEntries = parseDispatchMeta(meta["dev.dispatch"]);

  // 3. 派发预检（仅在给出 --task-refs 时执行；复用 check-dispatch 判定语义）。
  let dispatch: Record<string, unknown> = { result: "SKIPPED", note: "未提供 --task-refs，跳过派发覆盖预检" };
  let dispatchFailed = false;
  let dispatchUnknown = false;
  let dispatchFacts: DispatchFacts | null = null;
  let matchedDispatch: DispatchEntry | null = null;
  if (taskRefs.length > 0) {
    const loaded = loadDispatchFacts(cfg, issue, taskRefs);
    if (!loaded.ok) {
      const isUnknown = loaded.code === "issue_read" || loaded.code === "dispatch_parse" || loaded.code === "tfs_type";
      dispatch = {
        result: isUnknown ? "UNKNOWN" : "FAIL",
        code: loaded.code,
        reasons: [
          loaded.reason,
          ...(loaded.code === "no_covering" ? ["Lead 需先执行 rondo dev materialize 物化派发后重跑 dev brief"] : []),
        ],
      };
      if (isUnknown) dispatchUnknown = true;
      else dispatchFailed = true;
    } else {
      dispatchFacts = loaded.facts;
      const overlapping = loaded.facts.dispatches.filter(
        (d) => d.active === true && (d.task_refs ?? []).some((r) => taskRefs.includes(r)),
      );
      const conflicting = overlapping.some(
        (d) =>
          (changeRefArg !== null && d.change_ref !== changeRefArg) ||
          (engineerIdArg !== null && d.engineer_id !== engineerIdArg),
      );
      const matching = loaded.facts.covering.filter(
        (d) =>
          (changeRefArg === null || d.change_ref === changeRefArg) &&
          (engineerIdArg === null || d.engineer_id === engineerIdArg),
      );
      if (conflicting || matching.length === 0) {
        dispatch = {
          result: "FAIL",
          code: "identity_mismatch",
          reasons: ["dev.dispatch 覆盖条目与 --change-ref / --engineer-id 不一致，或存在重叠有效派工；交 Lead 核对唯一 Owner"],
        };
        dispatchFailed = true;
      } else {
        matchedDispatch = matching[0];
        dispatch = {
          result: "PASS",
          dispatches: matching.map((d) => ({
            dispatch_key: d.dispatch_key ?? null,
            engineer_id: d.engineer_id ?? null,
            change_ref: d.change_ref ?? null,
            task_refs: d.task_refs ?? [],
            active: d.active === true,
          })),
          tfs_type: loaded.facts.tfsType,
          tfs_task_ids: loaded.facts.bugMode
            ? null
            : Object.fromEntries([...loaded.facts.idToRef.entries()].map(([id, ref]) => [ref, id])),
        };
      }
    }
  }

  // 4. 根仓 / openspec 解析。
  let paths: RuntimePaths | null = null;
  let rootInfo: Record<string, unknown> = { ok: false };
  let rootUnknown = false;
  try {
    paths = resolveRuntimePaths(cfg, {
      issue: { project_id: issueRec.project_id },
      need: ["openspec"],
    });
    rootInfo = {
      ok: true,
      source: paths.source,
      root_repo: paths.rootRepo,
      openspec_root: paths.openspecRoot,
    };
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    const fields = rootRepoErrorFields(exc);
    rootInfo = { ok: false, ...fields, reason: message };
    rootUnknown = true;
  }

  // 5. change_ref 推导（显式 > 匹配派发 > 唯一 active 派发）。
  let effectiveChangeRef: string | null = changeRefArg ?? matchedDispatch?.change_ref?.trim() ?? null;
  if (!effectiveChangeRef) {
    const fromMeta = uniqueActiveChangeRefs(dispatchMetaEntries);
    const fromFacts = uniqueActiveChangeRefs(dispatchFacts?.dispatches ?? []);
    const candidates = fromMeta.length > 0 ? fromMeta : fromFacts;
    if (candidates.length === 1) effectiveChangeRef = candidates[0];
  }

  let effectiveEngineerId: string | null =
    engineerIdArg ?? matchedDispatch?.engineer_id?.trim() ?? null;
  if (!effectiveEngineerId) {
    const fromMeta = uniqueActiveEngineerIds(dispatchMetaEntries);
    if (fromMeta.length === 1) effectiveEngineerId = fromMeta[0];
  }

  // 6. change 目录与 tasks 任务清单。
  let change: Record<string, unknown> | null = null;
  let changeDir: string | null = null;
  let changeExists = false;
  let changeArchived = false;
  let changeUnknown = false;
  if (effectiveChangeRef) {
    if (paths) {
      try {
        const resolvedDir = resolveChangeDir(paths, effectiveChangeRef);
        changeDir = resolvedDir.dir;
        changeExists = true;
        changeArchived = resolvedDir.archived;
      } catch (exc) {
        const message = exc instanceof Error ? exc.message : String(exc);
        if (/身份不唯一/.test(message)) {
          changeUnknown = true;
          change = { ref: effectiveChangeRef, exists: false, reason: message };
        } else {
          changeDir = join(paths.openspecRoot, "changes", effectiveChangeRef);
        }
      }
    }
    if (!changeUnknown) {
      const tasksPath = changeDir ? join(changeDir, "tasks.md") : null;
      const tasks = tasksPath && existsSync(tasksPath)
        ? parseTaskLines(readFileSync(tasksPath, "utf8"))
        : [];
      const missingTaskRefs = taskRefs.filter((r) => !tasks.some((t) => t.ref === r));
      const selected = taskRefs.length > 0 ? tasks.filter((t) => taskRefs.includes(t.ref)) : null;
      change = {
        ref: effectiveChangeRef,
        dir: changeDir,
        exists: changeExists,
        archived: changeArchived,
        tasks_path: tasksPath && existsSync(tasksPath) ? tasksPath : null,
        tasks_total: tasks.length,
        tasks_unchecked: tasks.filter((t) => !t.checked).length,
        tasks: selected,
        ...(taskRefs.length > 0 ? { missing_task_refs: missingTaskRefs } : {}),
      };
    }
  }

  // 7. registry 仓库 checkout 与字节事实。
  const registry = (cfg.registry ?? {}) as Record<string, RegistryRepo>;
  const businessKeys = Object.keys(registry).filter(
    (k) => typeof registry[k]?.repo_path === "string" && (registry[k].repo_path as string).trim() !== "",
  );
  if (reposFilter) {
    for (const r of reposFilter) {
      if (r !== "root" && !businessKeys.includes(r)) {
        return writeOut({
          result: "FAIL",
          issue,
          code: "repo_key_not_in_registry",
          reasons: [`--repos ${r} 不在 ${configPath} 的 registry 中（根仓直付用 root）`],
          config_path: configPath,
          ...layoutFields,
        }, 2);
      }
    }
  }
  let rootTargetBranch: string | null = null;
  try {
    rootTargetBranch = resolveRootTargetBranch(cfg.root_target_branch);
  } catch {
    rootTargetBranch = null;
  }
  const reposOut: RepoFact[] = [];
  const drafts: PrPrepDraft[] = [];
  if (paths) {
    const requested = reposFilter ?? ["root", ...businessKeys];
    const workdir = dirname(paths.rootRepo);
    const gitByRepo = new Map<string, ReturnType<typeof readGitFacts>>();
    const checkoutOf = (key: string): string | null => {
      if (key === "root") return paths.rootRepo;
      const repoPath = registry[key]?.repo_path;
      if (!repoPath) return null;
      return join(workdir, repoPath);
    };
    const repoFact = (
      key: string, checkout: string, checked: boolean,
      facts: ReturnType<typeof readGitFacts> | null, target: string | null,
    ): RepoFact => {
      const repoType = key === "root" ? "root-workspace" : registry[key]?.repo_type ?? "backend";
      const kind = repoType === "frontend" ? "frontend" : "backend";
      return {
        repo: key,
        repo_key: key,
        repo_path: key === "root" ? "." : registry[key]?.repo_path ?? null,
        path: checkout,
        workdir,
        repo_type: repoType,
        checked_out: checked,
        branch: facts?.branch ?? null,
        head: facts?.head ?? null,
        dirty: facts?.dirty ?? null,
        target_branch: target,
        preflight: {
          command: `rondo dev preflight --config ${quoted(configPath)} --issue ${issue} --repo ${key} --kind ${kind}`,
          last_result: { status: "not_recorded" },
        },
        validation: { status: "not_registered", reference: null },
      };
    };
    const checkedBusiness: string[] = [];
    for (const key of requested) {
      const checkout = checkoutOf(key);
      if (!checkout) continue;
      const checked = existsSync(join(checkout, ".git"));
      const target = key === "root" ? rootTargetBranch : (registry[key]?.default_target_branch ?? null);
      if (!checked) {
        if (reposFilter) reposOut.push(repoFact(key, checkout, false, null, target));
        continue;
      }
      const facts = readGitFacts(checkout);
      gitByRepo.set(key, facts);
      reposOut.push(repoFact(key, checkout, true, facts, target));
      if (key !== "root") checkedBusiness.push(key);
    }
    // pr-prep 草稿：普通业务仓全部生成；root 仅在显式 --repos 选中 root 或未检出业务仓（root 直付）时生成。
    const rootDraftAllowed = reposFilter
      ? reposFilter.includes("root")
      : checkedBusiness.length === 0;
    for (const fact of reposOut) {
      if (!fact.checked_out || !fact.branch || !fact.head) continue;
      if (fact.repo === "root" && !rootDraftAllowed) continue;
      const title = gitByRepo.get(fact.repo)?.title;
      if (!title) continue;
      const draft: PrPrepDraft = {
        repo: fact.repo,
        candidate_commit: fact.head,
        title,
        source_branch: fact.branch,
        source: "local_head_draft",
        authoritative: false,
      };
      if (fact.target_branch) draft.target_branch = fact.target_branch;
      if (effectiveChangeRef && paths) {
        const suffix = fact.repo === "root"
          ? `root-${sanitizeSuffix(fact.branch)}`
          : fact.repo;
        draft.description = join(paths.openspecRoot, "changes", effectiveChangeRef, `pr-description-${suffix}.md`);
      }
      drafts.push(draft);
    }
  }

  // 8. 模板与 references（只给路径/占位，绝不预填 PASS）。
  const draftRepoNames = drafts.map((d) => d.repo);
  const evidencePath = changeDir && tfsId
    ? defaultEvidencePath(changeDir, tfsId, draftRepoNames)
    : null;
  const skillsRoot = dirname(dirname(dirname(configPath)));
  const referenceCandidates: Array<[string, string[]]> = [
    ["evidence_contract", [skillsRoot, "engineering", "references", "development-evidence-contract.md"]],
    ["frontend_local_validation", [skillsRoot, "engineering", "references", "frontend-local-validation.md"]],
    ["backend_local_validation", [skillsRoot, "engineering", "references", "backend-local-validation.md"]],
  ];
  const references: Record<string, string> = {};
  for (const [key, parts] of referenceCandidates) {
    const candidate = join(...parts);
    if (existsSync(candidate)) references[key] = candidate;
  }
  for (const fact of reposOut) {
    const reference = fact.repo_type === "frontend"
      ? references.frontend_local_validation ?? null
      : references.backend_local_validation ?? null;
    fact.validation = validationBriefProjection(issue, fact.repo, registry[fact.repo], reference);
  }
  const observed: Record<string, { branch: string | null; head: string | null } | null> = {};
  for (const fact of reposOut) {
    observed[fact.repo] = fact.checked_out ? { branch: fact.branch, head: fact.head } : null;
  }
  const recovery = projectRecovery({
    metadata: meta,
    issueStatus: issueRec.status,
    registry,
    rootRepo: paths?.rootRepo ?? null,
    changeDir,
    changeRef: effectiveChangeRef,
    issueKey: issue,
    configPath,
    observed,
  });
  const runHealth = readRunHealth(client, issueRec.id);
  const evidencePathByRepo: Record<string, string> = {};
  if (changeDir && tfsId) {
    for (const d of drafts) {
      evidencePathByRepo[d.repo] = join(changeDir, `evidence-${tfsId}-${d.repo}.json`);
    }
  }
  const reposFilePath = paths ? join(dirname(paths.rootRepo), "repos.json") : null;
  const templates = {
    commit_message: tfsId
      ? `feat(<scope>): <摘要>\n\nRefs: #${tfsId}`
      : "feat(<scope>): <摘要>\n\nRefs: #<tfs-id>",
    evidence_path: evidencePath,
    evidence_path_by_repo: evidencePathByRepo,
    pr_description_path_by_repo: Object.fromEntries(
      drafts.filter((d) => d.description).map((d) => [d.repo, d.description as string]),
    ),
    repos_file_path: reposFilePath,
    repos_manifest: {
      description: "多仓 PR 登记清单（--repos-file 读取）：JSON 数组，元素含 repo/candidate_commit/title，可选 source_branch/target_branch/description",
      file_mode_hint: "长 JSON 或含 Windows 路径/反斜杠一律写文件后传 --repos-file <path>；单业务仓可直接用 --repos-from-evidence --evidence <path>",
      entries_from_pr_prep_drafts: drafts.length,
    },
    evidence_contract: references.evidence_contract ?? null,
    local_validation_ref: {
      frontend: references.frontend_local_validation ?? null,
      backend: references.backend_local_validation ?? null,
    },
  };

  // 9. 下一步命令（路径全部预填，占位仅 evidence/repos 语义值）。
  const nextCommands: Record<string, string> = {
    issue_status: `rondo issue status --config ${quoted(configPath)} --issue ${issue}`,
  };
  const configArg = `--config ${configPath}`;
  if (effectiveChangeRef && taskRefs.length > 0) {
    const businessDrafts = drafts.filter((d) => d.repo !== "root");
    const singleBusiness = drafts.length === 1 && businessDrafts.length === 1;
    const reposArg = singleBusiness
      ? ` --repos-from-evidence`
      : reposFilePath && drafts.length > 0
        ? ` --repos-file ${reposFilePath}`
        : "";
    nextCommands.dev_evidence_init =
      `rondo dev evidence-init ${configArg} --issue ${issue} --change-ref ${effectiveChangeRef} --task-refs ${taskRefs.join(",")}` +
      (draftRepoNames.length > 0 ? ` --repos ${draftRepoNames.join(",")}` : "");
    if (paths) {
      nextCommands.dev_finish =
        `rondo dev finish ${configArg} --issue ${issue} --openspec-root ${paths.openspecRoot}` +
        ` --change-ref ${effectiveChangeRef} --task-refs ${taskRefs.join(",")}` +
        ` --evidence ${evidencePath ?? "<evidence.json>"}${reposArg}`;
    }
  }
  if (taskRefs.length > 0 && effectiveEngineerId) {
    nextCommands.dev_start =
      `rondo dev start ${configArg} --issue ${issue} --task-refs ${taskRefs.join(",")}` +
      ` --engineer-id ${effectiveEngineerId}` +
      (effectiveChangeRef ? ` --change-ref ${effectiveChangeRef}` : "");
  }

  const failed: string[] = [];
  const unknown: string[] = [];
  if (dispatchFailed) failed.push("dispatch");
  if (dispatchUnknown) unknown.push("dispatch");
  if (rootUnknown) unknown.push("root");
  if (changeUnknown) unknown.push("change");
  const result = dispatchFailed ? "FAIL" : unknown.length > 0 ? "UNKNOWN" : "PASS";
  const reasons: string[] = [];
  if (dispatchFailed || dispatchUnknown) {
    reasons.push(...((dispatch.reasons as string[] | undefined) ?? []));
  }
  if (rootUnknown) reasons.push(String((rootInfo.reason as string | undefined) ?? "根仓解析失败"));
  if (changeUnknown) reasons.push(String((change as Record<string, unknown> | null)?.reason ?? "Change 身份不唯一"));

  const payload: Record<string, unknown> = {
    result,
    issue,
    config_path: configPath,
    config_source: configSource,
    ...layoutFields,
    issue_facts: {
      id: issueRec.id,
      identifier: issueRec.identifier ?? null,
      status: issueRec.status ?? null,
      project_id: issueRec.project_id ?? null,
      assignee_id: issueRec.assignee_id ?? null,
      assignee_type: issueRec.assignee_type ?? null,
      tfs_id: tfsId,
      tfs_type: tfsType,
      change_kind: changeKind,
      change_ref: effectiveChangeRef,
      engineer_id: effectiveEngineerId,
    },
    root: rootInfo,
    change,
    dispatch,
    repos: reposOut,
    pr_prep_drafts: drafts,
    recovery,
    run_health: runHealth,
    templates,
    references,
    next_commands: nextCommands,
    failed,
    unknown,
    ...(reasons.length > 0 ? { reasons } : {}),
    duration_ms: Date.now() - startedAt,
  };
  if (result !== "PASS") {
    log(`${result}: ${reasons.join("；") || result}`);
  }
  const compact = flags.has("compact") || flags.has("summary");
  return writeOut(compact ? compactBriefPayload(payload) : payload, result === "PASS" ? 0 : result === "FAIL" ? 2 : 3);
}

export function registerDevBrief(group: Command): void {
  group
    .command("brief")
    .description("开发阶段一次性只读事实汇总（配置发现/派发预检/任务清单/仓库/pr-prep 草稿/模板）")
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
