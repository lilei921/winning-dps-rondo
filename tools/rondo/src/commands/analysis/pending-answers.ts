/**
 * analysis pending-answers —— 待定恢复只读事实入口（MULT-9 全流程优化 P0-1）。
 *
 *   rondo analysis pending-answers --issue <KEY>
 *     [--config <repo-registry.json>] [--workspace-id <id>]
 *     [--openspec-root <path>] [--root-repo <path>]
 *     [--summary-parent <comment-id>] [--help]
 *
 * 只读：输出 issue / pending / TFS 最新【bot 待定】mark（rev 最大）与其后 owner 答复原文
 * （复用 planAnswerApproval 的 mark/owner 语义：latestOpenDecisionsMark + assigneeMatches +
 * normalizeCommentLines）、Change/OpenSpec 路径与确定性下一步命令。零 metadata/文件/TFS 写。
 *
 * fail-closed：配置缺失/非法 → FAIL 2；平台/TFS 不可读 → UNKNOWN 3；
 * pending 缺失、mark 缺失、无 owner 答复、根仓/Change 不可解析 → FAIL 2；Issue 非 in_progress
 * 仅记入 preconditions（只读事实仍返回，写/续跑命令不给出），不因状态拒绝读取。
 * stdout 仅 JSON；日志走 stderr。退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { resolveRepoRegistryConfig } from "../../clients/config-discovery.js";
import type { BaseRegistryConfig } from "../../clients/config.js";
import { MulticaClient, type IssueRecord } from "../../clients/multica.js";
import {
  absInputPath,
  resolveOpenspecRootDir,
  resolveRuntimePaths,
  rootRepoErrorFields,
  RootRepoError,
  type RuntimePaths,
} from "../../clients/runtime-paths.js";
import { TfsClient } from "../../tfs/client.js";
import {
  assigneeMatches,
  getWorkItemUpdates,
  type WorkItemUpdate,
} from "../../tfs/api/workitem.js";
import {
  latestOpenDecisionsMark,
  normalizeCommentLines,
  OPEN_DECISIONS_PENDING_KEY,
} from "../tfs/approval-bridge.js";
import { resolveChangeDir } from "../delivery/finalize.js";
import { helpText, wantsHelp } from "./contract.js";

export const PENDING_ANSWERS_SCHEMA_VERSION = "analysis-pending-answers/v1";
export const PENDING_ANSWERS_LIMITS = {
  max_bytes: 16 * 1024,
  target_bytes: 12 * 1024,
  max_answers_kept: 4,
  max_lines_per_answer: 10,
  max_line_chars: 240,
} as const;

export interface PendingMarkFact {
  rev: number;
  at: string;
  author: string;
}

export interface PendingAnswerFact {
  rev: number;
  at: string;
  author: string;
  lines: string[];
  truncated?: true;
}

export interface PendingAnswersFacts {
  mark: PendingMarkFact | null;
  answers: PendingAnswerFact[];
}

/**
 * 纯判定（与 planAnswerApproval 语义同构）：latest mark 取 rev 最大【bot 待定】评论块；
 * 其后作者匹配 owner（tfs.assignee，assigneeMatches 三形态）的 History 增量 = 答复。
 * 每条答复按行数/行长截断并标 truncated:true。
 */
export function planPendingAnswers(input: {
  updates: readonly WorkItemUpdate[];
  owner: string | null | undefined;
}): PendingAnswersFacts {
  const markUpdate = latestOpenDecisionsMark(input.updates);
  if (!markUpdate) return { mark: null, answers: [] };
  const mark: PendingMarkFact = {
    rev: markUpdate.rev,
    at: markUpdate.at,
    author: markUpdate.author,
  };
  const owner = (input.owner ?? "").trim();
  if (!owner) return { mark, answers: [] };
  const answers: PendingAnswerFact[] = [];
  for (const u of input.updates) {
    if (u.rev <= markUpdate.rev) continue;
    if (u.historyNew === undefined) continue;
    if (!assigneeMatches(owner, u.author)) continue;
    let truncated = false;
    let lines = normalizeCommentLines(u.historyNew as string);
    if (lines.length > PENDING_ANSWERS_LIMITS.max_lines_per_answer) {
      lines = lines.slice(0, PENDING_ANSWERS_LIMITS.max_lines_per_answer);
      truncated = true;
    }
    lines = lines.map((line) => {
      if (line.length > PENDING_ANSWERS_LIMITS.max_line_chars) {
        truncated = true;
        return line.slice(0, PENDING_ANSWERS_LIMITS.max_line_chars) + "…";
      }
      return line;
    });
    answers.push({
      rev: u.rev,
      at: u.at,
      author: u.author,
      lines,
      ...(truncated ? { truncated: true as const } : {}),
    });
  }
  return { mark, answers };
}

/** 紧凑序列化并硬性限流（≤16KB；必要时截断行/丢弃较旧答复并标 truncated）。 */
export function fitPendingPayload(payload: Record<string, unknown>): string {
  const fits = (): string => JSON.stringify(payload);
  let out = fits();
  const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
  if (bytes(out) <= PENDING_ANSWERS_LIMITS.max_bytes) return out;
  const tfs = payload["tfs"] as {
    answers?: PendingAnswerFact[];
    answers_omitted?: number;
  } | null;
  const answers = Array.isArray(tfs?.answers) ? tfs!.answers! : null;
  if (!answers) return out;
  for (const a of answers) {
    if (a.lines.length > 4) a.lines = a.lines.slice(0, 4);
    a.lines = a.lines.map((l) => (l.length > 120 ? l.slice(0, 120) + "…" : l));
    a.truncated = true;
  }
  out = fits();
  if (bytes(out) <= PENDING_ANSWERS_LIMITS.max_bytes) return out;
  while (answers.length > 1 && bytes(out) > PENDING_ANSWERS_LIMITS.max_bytes) {
    answers.shift();
    if (tfs) tfs.answers_omitted = (tfs.answers_omitted ?? 0) + 1;
    out = fits();
  }
  if (bytes(out) > PENDING_ANSWERS_LIMITS.max_bytes && answers.length > 0) {
    for (const a of answers) {
      a.lines = [];
      a.truncated = true;
    }
    out = fits();
  }
  return out;
}

interface PendingAnswersArgs {
  issue: string;
  config?: string;
  workspaceId?: string;
  openspecRoot?: string;
  rootRepo?: string;
  summaryParent?: string;
}

const VALUE_FLAGS: Record<string, keyof PendingAnswersArgs> = {
  "--issue": "issue",
  "--config": "config",
  "--workspace-id": "workspaceId",
  "--openspec-root": "openspecRoot",
  "--root-repo": "rootRepo",
  "--summary-parent": "summaryParent",
};

function parsePendingArgs(argv: string[]): { ok: true; opts: PendingAnswersArgs } | { ok: false; message: string } {
  const opts: Partial<PendingAnswersArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const key = VALUE_FLAGS[arg];
    if (!key) return { ok: false, message: `未知参数: ${arg}` };
    if (opts[key] !== undefined) return { ok: false, message: `${arg} 只能指定一次` };
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      return { ok: false, message: `${arg} 需要非空值` };
    }
    const value = next.trim();
    if (!value) return { ok: false, message: `${arg} 需要非空值` };
    opts[key] = value;
    i++;
  }
  if (!opts.issue) return { ok: false, message: "缺少 --issue" };
  return { ok: true, opts: opts as PendingAnswersArgs };
}

interface FilePathFact {
  path: string | null;
  exists: boolean;
}

function fileFact(path: string | null): FilePathFact {
  if (!path) return { path: null, exists: false };
  return { path, exists: existsSync(path) };
}

function buildPaths(rootRepo: string | null, openspecRoot: string | null, changeDir: string | null) {
  const changeFile = (rel: string): FilePathFact =>
    fileFact(changeDir ? join(changeDir, rel) : null);
  return {
    root_repo: rootRepo,
    openspec_root: openspecRoot,
    change_dir: changeDir,
    facts: changeFile("analysis-handoff.json"),
    ai_review: changeFile(join("review", "ai-review.md")),
    proposal: changeFile("proposal.md"),
    tasks: changeFile("tasks.md"),
  };
}

export async function main(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(helpText("analysis pending-answers"));
    return 0;
  }
  const startedAt = Date.now();
  const parsed = parsePendingArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.message}\n${helpText("analysis pending-answers")}`);
    return 64;
  }
  const opts = parsed.opts;
  const emit = (payload: Record<string, unknown>, exitCode: number): number => {
    process.stdout.write(fitPendingPayload(payload) + "\n");
    return exitCode;
  };

  // P1-1：配置显式优先、缺省自动发现；缺失/非法 fail-closed。
  const resolvedCfg = resolveRepoRegistryConfig(opts.config);
  if (!resolvedCfg.ok || !resolvedCfg.cfg || !resolvedCfg.configPath) {
    return emit({
      schema_version: PENDING_ANSWERS_SCHEMA_VERSION,
      read_only: true,
      result: "FAIL",
      issue: opts.issue,
      code: resolvedCfg.code ?? "config_missing",
      reasons: [resolvedCfg.reason ?? "配置不可用"],
      ...(resolvedCfg.code === "config_missing"
        ? { hint: "Windows Git Bash 路径先用 cygpath -w 转换，或省略 --config 走自动发现（固定候选 .claude/skills/{engineering,delivery,analysis}/config/repo-registry.json）" }
        : {}),
      config_source: resolvedCfg.source,
      ...(resolvedCfg.configPath ? { config_path: resolvedCfg.configPath } : {}),
      ...(resolvedCfg.probes ? { probes: resolvedCfg.probes.slice(0, 8) } : {}),
      duration_ms: Date.now() - startedAt,
    }, 2);
  }
  const cfg: BaseRegistryConfig = resolvedCfg.cfg;
  const configPath = resolvedCfg.configPath;
  const configSource = resolvedCfg.source;

  let issueRec: IssueRecord;
  try {
    issueRec = new MulticaClient(cfg.runtime).getIssue(opts.issue);
  } catch (exc) {
    const reason = exc instanceof Error ? exc.message : String(exc);
    return emit({
      schema_version: PENDING_ANSWERS_SCHEMA_VERSION,
      read_only: true,
      result: "UNKNOWN",
      issue: opts.issue,
      code: "issue_read",
      reasons: [reason],
      config_path: configPath,
      config_source: configSource,
      duration_ms: Date.now() - startedAt,
    }, 3);
  }
  const issueKey = issueRec.identifier ?? opts.issue;
  const metadata = (issueRec.metadata ?? {}) as Record<string, string>;
  const status = String(issueRec.status ?? "");
  const workspaceId = (opts.workspaceId ?? (typeof cfg.runtime?.workspace_id === "string" ? cfg.runtime.workspace_id : "") ?? "").trim();
  const pendingRaw = metadata[OPEN_DECISIONS_PENDING_KEY];
  const pendingPresent = typeof pendingRaw === "string" && pendingRaw.trim() !== "";
  const tfsIdRaw = typeof metadata["tfs.id"] === "string" ? metadata["tfs.id"].trim() : "";
  const tfsIdValid = /^\d+$/.test(tfsIdRaw);
  const ownerRaw = typeof metadata["tfs.assignee"] === "string" ? metadata["tfs.assignee"].trim() : "";
  const changeRef = typeof metadata["analysis.change_ref"] === "string" ? metadata["analysis.change_ref"].trim() : "";
  const summaryParent = opts.summaryParent ?? "<trigger-comment-id>";

  // 根仓 / openspec 解析（--openspec-root 显式优先；否则由 resolveRuntimePaths 派生的 openspecRoot）。
  let runtimePaths: RuntimePaths | null = null;
  let rootRepo: string | null = null;
  let openspecRoot: string | null = null;
  let rootError: { code: string; reason: string; next_command?: string } | null = null;
  try {
    runtimePaths = resolveRuntimePaths(cfg, {
      issue: { project_id: issueRec.project_id },
      rootRepoArg: opts.rootRepo ? absInputPath(opts.rootRepo) : undefined,
      need: [],
    });
    rootRepo = runtimePaths.rootRepo;
    openspecRoot = runtimePaths.openspecRoot;
  } catch (exc) {
    const fields = rootRepoErrorFields(exc);
    const reason = exc instanceof Error ? exc.message : String(exc);
    if (exc instanceof RootRepoError) {
      rootError = {
        code: typeof fields.code === "string" ? fields.code : "root_repo_unresolved",
        reason,
        ...(typeof fields.next_command === "string" ? { next_command: fields.next_command } : {}),
      };
    } else {
      return emit({
        schema_version: PENDING_ANSWERS_SCHEMA_VERSION,
        read_only: true,
        result: "UNKNOWN",
        issue: issueKey,
        issue_id: issueRec.id,
        code: "root_repo_resolve",
        reasons: [reason],
        config_path: configPath,
        config_source: configSource,
        duration_ms: Date.now() - startedAt,
      }, 3);
    }
  }
  if (!rootError && rootRepo) {
    if (opts.openspecRoot) {
      try {
        openspecRoot = resolveOpenspecRootDir(absInputPath(opts.openspecRoot));
      } catch (exc) {
        rootError = {
          code: "openspec_root_invalid",
          reason: exc instanceof Error ? exc.message : String(exc),
        };
      }
    } else if (runtimePaths) {
      openspecRoot = runtimePaths.openspecRoot;
    }
  }

  // Change 目录解析（必须可唯一确定；否则待定恢复无法定位 facts）。
  let changeDir: string | null = null;
  let changeError: { code: string; reason: string } | null = null;
  if (!changeRef) {
    changeError = { code: "change_ref_missing", reason: "metadata analysis.change_ref 缺失" };
  } else if (runtimePaths && rootRepo && openspecRoot) {
    try {
      changeDir = resolveChangeDir({ ...runtimePaths, rootRepo, openspecRoot }, changeRef).dir;
    } catch (exc) {
      changeError = {
        code: "change_dir_unresolved",
        reason: exc instanceof Error ? exc.message : String(exc),
      };
    }
  } else {
    changeError = { code: "change_dir_unresolved", reason: "根仓/openspec 未解析，无法定位 Change 目录" };
  }

  const workspaceOk = workspaceId !== "";
  const rootOk = rootRepo !== null && openspecRoot !== null && rootError === null;
  const statusOk = status === "in_progress";
  const changeOk = changeDir !== null && changeError === null;
  const tfsIdOk = tfsIdValid;
  const ownerOk = ownerRaw !== "";

  let mark: PendingMarkFact | null = null;
  let answers: PendingAnswerFact[] = [];
  let tfsRead = false;
  let tfsReadError: string | null = null;

  // P0-1 评审修正：Issue 状态只作前置事实回显；读取答复不因非 in_progress 被阻断（写守卫仍在 analysis stage/run）。
  const preFailed = !workspaceOk || !rootOk || !pendingPresent || !changeOk || !tfsIdOk || !ownerOk;
  if (!preFailed) {
    try {
      const updates = await getWorkItemUpdates(new TfsClient(), Number(tfsIdRaw));
      const planned = planPendingAnswers({ updates, owner: ownerRaw });
      mark = planned.mark;
      answers = planned.answers;
      tfsRead = true;
    } catch (exc) {
      tfsReadError = exc instanceof Error ? exc.message : String(exc);
    }
  }

  const ownerAnswerOk = tfsRead && answers.length > 0;
  const preconditions: Array<Record<string, unknown>> = [
    {
      name: "issue_status",
      ok: statusOk,
      expected: "in_progress",
      observed: status,
    },
    {
      name: "pending_present",
      ok: pendingPresent,
    },
    {
      name: "owner_answer_present",
      ok: ownerAnswerOk,
      ...(tfsRead && answers.length === 0
        ? { reason: "【bot 待定】后无 owner 答复评论" }
        : !tfsRead && tfsReadError === null
          ? { reason: "未读取（前置条件未满足，TFS 未查询）" }
          : {}),
    },
    {
      name: "root_repo",
      ok: rootOk,
      ...(rootError ? { code: rootError.code, reason: rootError.reason } : {}),
    },
    {
      name: "change_dir",
      ok: changeOk,
      ...(changeError ? { code: changeError.code, reason: changeError.reason } : {}),
      ...(changeDir ? { path: changeDir } : {}),
    },
    {
      name: "workspace_id",
      ok: workspaceOk,
    },
    {
      name: "tfs_id",
      ok: tfsIdOk,
    },
    {
      name: "tfs_assignee",
      ok: ownerOk,
    },
  ];

  const tfsOut = {
    id: tfsIdRaw || null,
    owner: ownerRaw || null,
    mark,
    answers,
  };
  const pendingOut = {
    key: OPEN_DECISIONS_PENDING_KEY,
    value: typeof pendingRaw === "string" ? pendingRaw : null,
    present: pendingPresent,
  };
  const pathsOut = buildPaths(rootRepo, openspecRoot, changeDir);
  // 仅 PASS（全部硬性前置满足）才给出下一步命令；FAIL 不预支写/续跑动作。
  const nextCommands: Record<string, string> = {};

  const base: Record<string, unknown> = {
    schema_version: PENDING_ANSWERS_SCHEMA_VERSION,
    read_only: true,
    issue: issueKey,
    issue_id: issueRec.id,
    workspace_id: workspaceId || null,
    config_path: configPath,
    config_source: configSource,
    issue_status: status,
    tfs: tfsOut,
    change_ref: changeRef || null,
    change_dir: changeDir,
    paths: pathsOut,
    pending: pendingOut,
    preconditions,
    next_commands: nextCommands,
    duration_ms: Date.now() - startedAt,
  };

  if (tfsReadError !== null) {
    return emit({
      ...base,
      result: "UNKNOWN",
      code: "tfs_read",
      reasons: [tfsReadError],
    }, 3);
  }

  const reasons: string[] = [];
  if (!workspaceOk) reasons.push("workspace_id 缺失（--workspace-id 与 registry runtime.workspace_id 均无值）");
  if (!rootOk && rootError) reasons.push(`根仓/openspec 不可解析: ${rootError.reason}`);
  if (!pendingPresent) reasons.push(`metadata ${OPEN_DECISIONS_PENDING_KEY} 缺失（未在待定态）`);
  if (!changeOk && changeError) reasons.push(`Change 目录不可确认: ${changeError.reason}`);
  if (!tfsIdOk) reasons.push("metadata tfs.id 缺失或非法");
  if (!ownerOk) reasons.push("metadata tfs.assignee（owner）缺失");
  if (tfsRead && mark === null) reasons.push("TFS updates 中无【bot 待定】评论块（mark 缺失）");
  if (tfsRead && mark !== null && answers.length === 0) reasons.push("【bot 待定】后无 owner 答复评论");

  let code: string | null = null;
  if (!workspaceOk) code = "workspace_id_missing";
  else if (!rootOk) code = rootError?.code ?? "root_repo_unresolved";
  else if (!pendingPresent) code = "pending_missing";
  else if (!changeOk) code = changeError?.code ?? "change_dir_unresolved";
  else if (!tfsIdOk) code = "tfs_id_missing";
  else if (!ownerOk) code = "tfs_assignee_missing";
  else if (mark === null) code = "mark_missing";
  else if (answers.length === 0) code = "owner_answer_missing";

  if (code !== null) {
    let hint: string;
    if (code === "owner_answer_missing" || code === "mark_missing") {
      hint = "保持等待状态：等待 owner 在 TFS【bot 待定】评论后答复；确认答复前不得置 in_progress、清 pending 或伪造答复。";
    } else if (code === "pending_missing") {
      hint = "metadata analysis.open_decisions_pending 不在位：当前不在待定恢复态，按正常分析/等待流程处理。";
    } else if (rootError?.next_command) {
      hint = `先执行返回的 next_command 修复根仓路径后再重试本命令。`;
    } else {
      hint = "核对输入（Issue/--config/--workspace-id/--root-repo）后重试；本命令零写入。";
    }
    return emit({
      ...base,
      result: "FAIL",
      code,
      reasons,
      hint,
      ...(rootError?.next_command ? { next_command: rootError.next_command } : {}),
    }, 2);
  }

  const factsPath = pathsOut.facts.path as string;
  // 仅 in_progress 才给出写/续跑命令；非 in_progress 仍返回 PASS 事实供 Lead 先确认答复。
  if (statusOk) {
    nextCommands.analysis_run = [
      "rondo", "analysis", "run",
      "--issue", issueKey,
      "--facts", factsPath,
      "--workspace-id", workspaceId,
      "--openspec-root", openspecRoot as string,
      "--registry-config", configPath,
      "--root-repo", rootRepo as string,
      "--summary-parent", summaryParent,
    ].join(" ");
    if (pendingPresent && ownerAnswerOk) {
      nextCommands.delete_pending =
        `multica issue metadata delete ${issueRec.id} --key ${OPEN_DECISIONS_PENDING_KEY}` +
        (workspaceId ? ` --workspace-id ${workspaceId}` : "") + " --output json";
    }
  }
  return emit({
    ...base,
    next_commands: nextCommands,
    result: "PASS",
  }, 0);
}

/** commander 注册：group=analysis。 */
export function registerAnalysisPendingAnswers(group: Command): void {
  group
    .command("pending-answers")
    .description("待定恢复只读事实入口（最新【bot 待定】mark + owner 答复原文 + Change/root 路径与下一步命令）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
