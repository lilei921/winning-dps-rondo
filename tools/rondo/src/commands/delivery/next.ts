/**
 * delivery next — 交付状态机只读下一动作判定（DL-2，MULT-2 全阶段耗时与 Token 优化方案）。
 *
 * 定位：Delivery Lead 每次被唤醒先调用本命令，一次读取 Issue 状态 + metadata，返回确定性结论：
 *   { action: "wait_human"|"dispatch_analysis"|"merge_approved"|"dispatch_dev"|"pr_materialize"|"reconcile"|"finalize"|"noop",
 *     reason, next_command?, blocked_by, state_summary }
 * 纯读取：零写入、零 TFS 调用、零 Run/Issue 创建；不解析自然语言，不替代任何 Gate/审批门。
 * wait_human / noop 时 Lead 应直接汇报并结束，不展开 dist/配置/明细探索。
 *
 * 用法：rondo delivery next [--config <repo-registry.json>] --issue <KEY> [--help]
 * 配置缺省走固定候选自动发现（<agent-root>/skills/{engineering,delivery,analysis}/config/repo-registry.json）。
 * 退出码：0 PASS / 2 FAIL（输入/配置缺失）/ 3 UNKNOWN / 64 用法错误。stdout 只出 JSON；日志走 stderr。
 */

import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { resolveRepoRegistryConfig, skillLayoutFields } from "../../clients/config-discovery.js";
import { MulticaClient } from "../../clients/multica.js";
import { planDeliveryNextCheckouts } from "../../clients/required-checkouts.js";

export type DeliveryNextAction =
  | "wait_human"
  | "resume_analysis"
  | "dispatch_analysis"
  | "merge_approved"
  | "dispatch_dev"
  | "pr_materialize"
  | "reconcile"
  | "finalize"
  | "noop";

export const DELIVERY_NEXT_ACTIONS: readonly DeliveryNextAction[] = [
  "wait_human", "resume_analysis", "dispatch_analysis", "merge_approved", "dispatch_dev",
  "pr_materialize", "reconcile", "finalize", "noop",
];

export const DELIVERY_NEXT_HELP = `用法: rondo delivery next [--config <repo-registry.json>] --issue <KEY> [--compact|--summary] [--help]

只读判定 Delivery Lead 当前下一次动作（零写入、零 TFS 调用）：
- action: wait_human | resume_analysis | dispatch_analysis | merge_approved | dispatch_dev | pr_materialize | reconcile | finalize | noop
- reason: 判定依据；next_command: 确定性下一命令（可执行时给出）
- blocked_by: 阻塞事实键；state_summary: Issue 状态与关键 metadata 摘要
- required_checkouts: 动作所需仓库检出（repo_url/ref/present/next_command；缺检时 next_commands 给出 multica repo checkout 命令，无凭据）
- 配置缺省按 cwd 向上固定候选自动发现（<agent-root>/skills/<skill>/config/repo-registry.json）；显式 --config 优先，无候选 fail-closed；输出 config_path/config_source 与当前工作区技能/契约根 skill_root/skills_root/contracts_root/contracts_references_root（不绑定具体 Agent 点目录名）。
- --compact/--summary：裁剪输出（保留 action/reason/next_command/next_commands/blocked_by/state_summary/required_checkouts/duration_ms）；
  一次完整消费输出，禁止经 head/tail 截断后重跑。
- wait_human / noop 时按 contracts/references/delivery-wait-contract.md 最小动作结束（探索 0；含必做回复与 activity 总 ≤5 工具 / ≤45s / ≤500k token，非闸门）。
- resume_analysis（todo + open_decisions_pending）按 contracts/references/analysis-open-decisions-contract.md 待定恢复段：先只读 pending-answers 确认 owner 有答复，确认后才置 in_progress → 定向 @Analysis Agent → activity；无答复保持等待，不置状态、不 @Analysis。
- dispatch_analysis 时按 contracts/references/analysis-dispatch-contract.md 由 Lead 置 in_progress → @Analysis Agent → activity。

退出码：0 PASS / 2 FAIL（配置缺失或非法）/ 3 UNKNOWN / 64 用法错误；stdout 只出 JSON。
`;

export interface DeliveryNextPlan {
  action: DeliveryNextAction;
  reason: string;
  next_command?: string;
  blocked_by: string[];
  state_summary: Record<string, unknown>;
}

function nonEmpty(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim() !== "";
}

function parseList(raw: unknown, key: string): unknown[] {
  if (raw === undefined || raw === null || raw === "") return [];
  if (typeof raw !== "string") {
    throw new UnknownError(`metadata ${key} 不是字符串（事实不可确认）`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new UnknownError(`metadata ${key} 不是合法 JSON（事实不可确认）`); }
  if (!Array.isArray(parsed)) throw new UnknownError(`metadata ${key} 不是数组（事实不可确认）`);
  return parsed;
}

function activeDispatchCount(raw: unknown): number {
  return parseList(raw, "dev.dispatch").filter((d) => {
    if (!d || typeof d !== "object") return false;
    return (d as { active?: unknown }).active === true;
  }).length;
}

function approvalCommentRef(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") return "";
  try {
    const parsed = JSON.parse(raw) as { comment_ref?: unknown };
    return typeof parsed?.comment_ref === "string" ? parsed.comment_ref.trim() : "";
  } catch {
    return "";
  }
}

function shellDoubleQuote(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

/** 纯函数规划（单测锚点）：输入为 Issue 状态 + metadata + 配置绝对路径，输出确定性下一动作。 */
export function planDeliveryNext(input: {
  issueKey: string;
  status: string;
  metadata: Record<string, string | undefined>;
  configPath: string;
}): DeliveryNextPlan {
  const md = input.metadata ?? {};
  const status = String(input.status ?? "");
  const configArg = shellDoubleQuote(input.configPath);
  const issueArg = input.issueKey;
  const cmd = (sub: string): string => `rondo ${sub} --config ${configArg} --issue ${issueArg}`;

  const abandoned = parseList(md["pr.abandoned"], "pr.abandoned");
  const currentPrRaw = md["current_pr"];
  const currentPr = parseList(currentPrRaw, "current_pr");
  const dispatchActive = activeDispatchCount(md["dev.dispatch"]);
  const prPrep = parseList(md["pr_prep"], "pr_prep");
  const humanApproval = md["analysis.human_approval"];
  const hasApproval = nonEmpty(humanApproval);
  const hasMerge = nonEmpty(md["analysis.master_merge"]);
  const hasFinalizePending = nonEmpty(md["finalize.pending"]);
  const hasOpenDecisions = nonEmpty(md["analysis.open_decisions_pending"]);
  const gateResult = typeof md["analysis.gate.result"] === "string" && md["analysis.gate.result"].trim() !== ""
    ? md["analysis.gate.result"]
    : "missing";
  const hasGatePass = gateResult === "PASS";
  const tfsType = md["tfs.type"] ?? null;

  const state_summary: Record<string, unknown> = {
    status,
    analysis_gate_result: gateResult,
    human_approval: hasApproval,
    master_merge: hasMerge,
    open_decisions_pending: hasOpenDecisions,
    active_dispatches: dispatchActive,
    pr_prep_entries: prPrep.length,
    current_pr_entries: currentPr.length,
    pr_abandoned_entries: abandoned.length,
    finalize_pending: hasFinalizePending,
    tfs_type: tfsType,
  };

  // 1. done：仅清理残留 finalize.pending。
  if (status === "done") {
    if (hasFinalizePending) {
      return {
        action: "finalize",
        reason: "Issue 已 done 但 finalize.pending 残留；执行 finalize 核对并清理 pending",
        next_command: `${cmd("delivery finalize")} --phase all`,
        blocked_by: ["finalize.pending"],
        state_summary,
      };
    }
    return { action: "noop", reason: "Issue 已 done 且无 finalize.pending，无 Lead 动作", blocked_by: [], state_summary };
  }

  // 2. PR 废弃：等待 Human Decision（Lead 理解评论后 route-decision；本命令零写入不猜）。
  if (abandoned.length > 0) {
    return {
      action: "wait_human",
      reason: `存在 ${abandoned.length} 条 PR abandoned 事实，等待 Human Decision（理解评论后 route-decision）`,
      blocked_by: ["pr.abandoned"],
      state_summary,
    };
  }

  // 3. finalize.pending：收口中途，恢复收口（幂等）。
  if (hasFinalizePending) {
    return {
      action: "finalize",
      reason: "finalize.pending 在位，收口未完成/待清理",
      next_command: `${cmd("delivery finalize")} --phase all`,
      blocked_by: ["finalize.pending"],
      state_summary,
    };
  }

  // 4. 待定问题等待人类答复/恢复信号。
  if (hasOpenDecisions) {
    if (status === "todo") {
      return {
        action: "resume_analysis",
        reason: "待定答复恢复唤醒（todo + analysis.open_decisions_pending）：先只读 pending-answers 确认 owner 有答复，确认后才置 in_progress 并定向 @Analysis Agent；无答复保持等待不写状态；不得在 Issue 直接请求批准",
        next_command: `${cmd("analysis pending-answers")}`,
        blocked_by: ["analysis.open_decisions_pending"],
        state_summary,
      };
    }
    return {
      action: "wait_human",
      reason: "analysis.open_decisions_pending 在位，等待人类答复（不在 Issue 直接请求批准）",
      blocked_by: ["analysis.open_decisions_pending"],
      state_summary,
    };
  }

  // 5. blocked 无上述确定事实：等待人工解除。
  if (status === "blocked") {
    return {
      action: "wait_human",
      reason: "Issue 当前 blocked，等待人工解除或明确决定",
      blocked_by: ["issue.status=blocked"],
      state_summary,
    };
  }

  // 6. analysis_review：等待人工批准 → 合并 → 派发。
  if (status === "analysis_review") {
    if (!hasApproval) {
      return {
        action: "wait_human",
        reason: "分析已进入 analysis_review，等待 Human 批准（analysis.human_approval 未投影）",
        blocked_by: ["analysis.human_approval"],
        state_summary,
      };
    }
    if (!hasMerge) {
      return {
        action: "merge_approved",
        reason: "人工批准已投影，分析尚未合入收敛分支",
        next_command: `${cmd("analysis merge-approved")}`,
        blocked_by: ["analysis.master_merge"],
        state_summary,
      };
    }
    if (dispatchActive === 0) {
      const changeRef = nonEmpty(md["analysis.change_ref"]) ? ` --change-ref ${String(md["analysis.change_ref"]).trim()}` : " --change-ref <change_ref>";
      const commentRef = approvalCommentRef(humanApproval);
      const commentArg = commentRef ? ` --approved-comment-ref ${commentRef}` : " --approved-comment-ref <comment-id>";
      return {
        action: "dispatch_dev",
        reason: "批准已合并至收敛分支且无 active 派发；Lead 选人/任务集合后派发",
        next_command: `${cmd("dev materialize")}${changeRef} --task-refs <CSV> --engineer-id <uuid>${commentArg} --projection parent`,
        blocked_by: ["dev.dispatch"],
        state_summary,
      };
    }
    return {
      action: "noop",
      reason: `已有 ${dispatchActive} 条 active 派发（Issue 仍 analysis_review，等待后续状态推进）`,
      blocked_by: ["dev.dispatch:active"],
      state_summary,
    };
  }

  // 7. PR 准备事实已落但尚未登记 current_pr：物化 PR。
  if (prPrep.length > 0 && currentPrRaw === undefined) {
    return {
      action: "pr_materialize",
      reason: "pr_prep 已在位但 current_pr 未登记，物化/复用 PR",
      next_command: `rondo pr materialize --issue ${issueArg} --config ${configArg}`,
      blocked_by: ["current_pr"],
      state_summary,
    };
  }

  // 8. in_review：PR 终态对账（completed→finalize / abandoned→人工决定）。
  if (status === "in_review") {
    return {
      action: "reconcile",
      reason: "Issue 处于 in_review，由 PR 终态对账决定收口或等待",
      next_command: `${cmd("pr reconcile-status")} --apply`,
      blocked_by: ["pr.terminal-status"],
      state_summary,
    };
  }

  // 9. 开发中状态：有 active 派发时等待 Engineer/交付物；否则按批准事实推进。
  if (status === "in_progress" || status === "todo" || status === "backlog") {
    if (dispatchActive > 0) {
      return {
        action: "noop",
        reason: `已有 ${dispatchActive} 条 active 派发（Engineer/子任务执行中），无 Lead 确定性动作`,
        blocked_by: ["dev.dispatch:active"],
        state_summary,
      };
    }
    if (hasGatePass && hasApproval) {
      if (!hasMerge) {
        return {
          action: "merge_approved",
          reason: "批准已投影，分析尚未合入收敛分支",
          next_command: `${cmd("analysis merge-approved")}`,
          blocked_by: ["analysis.master_merge"],
          state_summary,
        };
      }
      const changeRef = nonEmpty(md["analysis.change_ref"]) ? ` --change-ref ${String(md["analysis.change_ref"]).trim()}` : " --change-ref <change_ref>";
      const commentRef = approvalCommentRef(humanApproval);
      const commentArg = commentRef ? ` --approved-comment-ref ${commentRef}` : " --approved-comment-ref <comment-id>";
      return {
        action: "dispatch_dev",
        reason: "批准已合并至收敛分支且无 active 派发；Lead 选人/任务集合后派发",
        next_command: `${cmd("dev materialize")}${changeRef} --task-refs <CSV> --engineer-id <uuid>${commentArg} --projection parent`,
        blocked_by: ["dev.dispatch"],
        state_summary,
      };
    }
    if (tfsType === "Bug") {
      return {
        action: "noop",
        reason: "独立 Bug 交付由 Bug Fix Agent 处理（无 OpenSpec/分析门），Lead 暂无确定性动作",
        blocked_by: [],
        state_summary,
      };
    }
    return {
      action: "dispatch_analysis",
      reason: `Issue 状态 ${status} 且尚未形成批准/派发事实（analysis.gate.result=${gateResult}），等待 Analysis 阶段完成；由 Lead 置 in_progress 并 @Analysis Agent 派发正式分析（步骤见 contracts/references/analysis-dispatch-contract.md）`,
      blocked_by: ["analysis.gate.result"],
      state_summary,
    };
  }

  return { action: "noop", reason: `无可判定的确定性下一动作（status=${status || "空"}）`, blocked_by: [], state_summary };
}

const COMPACT_NEXT_KEYS = [
  "result", "issue", "issue_id", "read_only", "action", "reason",
  "next_command", "next_commands", "blocked_by", "state_summary",
  "required_checkouts", "skill_root", "skills_root", "contracts_root",
  "contracts_references_root", "duration_ms",
] as const;

/** --compact/--summary：仅保留动作判定与下一步执行必需字段（不改变判定逻辑）。 */
export function compactDeliveryNextPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of COMPACT_NEXT_KEYS) {
    if (key in payload) out[key] = payload[key];
  }
  out.compact = true;
  return out;
}

function log(msg: string): void { process.stderr.write(msg + "\n"); }

async function main(argv: string[]): Promise<number> {
  const startedAt = Date.now();
  const durationMs = (): number => Date.now() - startedAt;
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(DELIVERY_NEXT_HELP);
    return 0;
  }
  let configRaw = "";
  let configFlagSeen = false;
  let issueArg = "";
  let compact = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config") { configFlagSeen = true; configRaw = argv[++i] ?? ""; continue; }
    if (a === "--issue") { issueArg = argv[++i] ?? ""; continue; }
    if (a === "--compact" || a === "--summary") { compact = true; continue; }
    if (a.startsWith("--")) {
      process.stderr.write(`未知参数: ${a}\n${DELIVERY_NEXT_HELP}`);
      return 64;
    }
    process.stderr.write(`未知位置参数: ${a}\n${DELIVERY_NEXT_HELP}`);
    return 64;
  }
  if ((configFlagSeen && !configRaw.trim()) || !issueArg) {
    process.stderr.write(DELIVERY_NEXT_HELP);
    return 64;
  }
  const resolved = resolveRepoRegistryConfig(configRaw || undefined);
  if (!resolved.ok || !resolved.cfg || !resolved.configPath) {
    const payload: Record<string, unknown> = {
      result: "FAIL",
      code: resolved.code ?? "config_missing",
      issue: issueArg,
      reason: resolved.reason ?? "配置不可用",
      config_source: resolved.source,
      duration_ms: durationMs(),
    };
    if (resolved.configPath) payload.config_path = resolved.configPath;
    if (resolved.probes) payload.probes = resolved.probes.slice(0, 8);
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return 2;
  }
  const config = resolved.configPath;
  try {
    const client = new MulticaClient(resolved.cfg.runtime);
    const issue = client.getIssue(issueArg);
    const issueKey = issue.identifier ?? issueArg;
    const layoutFields = skillLayoutFields(config, "delivery");
    const plan = planDeliveryNext({
      issueKey,
      status: String(issue.status ?? ""),
      metadata: issue.metadata ?? {},
      configPath: config,
    });
    const checkouts = planDeliveryNextCheckouts({
      action: plan.action,
      metadata: issue.metadata ?? {},
      cfg: resolved.cfg as unknown as Parameters<typeof planDeliveryNextCheckouts>[0]["cfg"],
    });
    const fullPayload = {
      result: "PASS",
      issue: issueKey,
      issue_id: issue.id,
      read_only: true,
      config_path: config,
      config_source: resolved.source,
      ...layoutFields,
      ...plan,
      required_checkouts: checkouts.required_checkouts,
      next_commands: checkouts.next_commands,
      duration_ms: durationMs(),
    };
    process.stdout.write(JSON.stringify(compact ? compactDeliveryNextPayload(fullPayload) : fullPayload, null, 2) + "\n");
    return 0;
  } catch (exc) {
    if (exc instanceof UnknownError) {
      log(`UNKNOWN: ${exc.message}`);
      process.stdout.write(JSON.stringify({
        result: "UNKNOWN", issue: issueArg, reason: exc.message, duration_ms: durationMs(),
      }, null, 2) + "\n");
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=delivery。 */
export function registerDeliveryNext(group: Command): void {
  group
    .command("next")
    .description("交付状态机只读下一动作判定（wait_human / dispatch_analysis / merge_approved / dispatch_dev / pr_materialize / reconcile / finalize / noop）")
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
