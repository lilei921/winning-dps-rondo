/**
 * commands/workspace/agent-env-reconcile.ts — provision 的 agent env 收敛段
 * （docs/plans/agent级环境变量供给方案.md D2/D3/D5）。
 *
 * 收敛语义：
 * - 统一走 `agent env set`（replace 整图语义），create/update 同一路径（D2）；
 *   值经 --custom-env-stdin 传递，不进 argv（ps/shell history 可见面为零）。
 * - manifest 声明的键按声明收敛；远端未声明键以 "****" 保留（人工 UI 加的临时变量
 *   不被冲掉，列 unmanaged_remote）；manifest 声明过又删掉的键 = 收敛删除——
 *   "声明过"的状态由 overlay.agent_env_keys[agent]（上轮成功收敛的键名清单，只存键名）
 *   承载，无记录时全部未声明键一律保留（首跑安全缺省）。
 * - 收敛范围由 overlay "agent_env": true 开关钉死（仅 bot 工作区开启），
 *   个人工作区跳过整段——防共享 PAT 注入人类工作区导致 @me/作者身份换人。
 * - 写后回读核对：声明键值全部一致且删除键消失才算收敛，否则 UNKNOWN。
 * - dry-run：只做 get + diff，零写入。
 *
 * 报告纪律：只出键名，永不出值（updated 形如 `agent/X (env: +NEW ~CHANGED -REMOVED)`）。
 */

import { UnknownError } from "../../cli/errors.js";

/** "****" = 保留既有条目（CLI env set 的保留哨兵值，方案 D3 + 探针 6 实证）。 */
export const ENV_KEEP_SENTINEL = "****";

export interface EnvPlan {
  /** 声明键中远端缺失或值不同（待写入）。 */
  changedKeys: string[];
  /** 上轮声明过、本轮 manifest 已删（收敛删除，replace 图自然剔除）。 */
  removedKeys: string[];
  /** 远端存在但从未声明（以 **** 保留，列 unmanaged_remote）。 */
  retainedKeys: string[];
  /** 本轮须 set 的 replace 图；null = 已收敛零写入。 */
  setMap: Record<string, string> | null;
}

/**
 * env diff  planner（纯函数）：declared=解析后的声明键值，remote=env get 回读整图，
 * prevDeclaredKeys=overlay 记录的上轮声明键名（首跑传 []）。
 */
export function planEnvChanges(
  declared: Record<string, string>,
  remote: Record<string, string>,
  prevDeclaredKeys: readonly string[],
): EnvPlan {
  const changedKeys = Object.keys(declared)
    .filter((k) => remote[k] !== declared[k])
    .sort();
  const removedKeys = prevDeclaredKeys
    .filter((k) => !(k in declared))
    .sort();
  const retainedKeys = Object.keys(remote)
    .filter((k) => !(k in declared) && !prevDeclaredKeys.includes(k))
    .sort();
  if (changedKeys.length === 0 && removedKeys.length === 0) {
    return { changedKeys, removedKeys, retainedKeys, setMap: null };
  }
  const setMap: Record<string, string> = { ...declared };
  for (const k of retainedKeys) setMap[k] = ENV_KEEP_SENTINEL;
  return { changedKeys, removedKeys, retainedKeys, setMap };
}

/** env 能力门（方案 D5）：agent env 子命令自 multica CLI 0.10.0 起可用（仿 workflowCliSupported）。 */
export function agentEnvCliSupported(versionOutput: string): { supported: boolean; version: string | null } {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput);
  if (!m) return { supported: false, version: null };
  const version = `${m[1]}.${m[2]}.${m[3]}`;
  const supported = Number(m[1]) > 0 || Number(m[2]) >= 10;
  return { supported, version };
}

export interface AgentEnvReconcileDeps {
  dryRun: boolean;
  /** multica 工作区参数（["--workspace-id", <id>]）。 */
  wsArgs: string[];
  /** multica 全局参数（如 ["--profile", <name>]），追加到子命令前。 */
  cliArgs: string[];
  runJsonFn: (cmd: string[], what: string) => unknown;
  /** stdin 传值变体（值不落 argv）。 */
  runJsonStdinFn: (cmd: string[], what: string, stdin: string) => unknown;
  log: (msg: string) => void;
}

export interface AgentEnvReconcileResult {
  /** 四分类报告条目（updated/unchanged 归属由调用方按 changed 判定）；dry-run 同样出报告。 */
  report: string;
  /** 是否发生了（或将发生，dry-run）写入。 */
  changed: boolean;
  /** 本轮声明键名清单（供 overlay.agent_env 落账；dry-run 也返回预期值，由调用方决定不写）。 */
  declaredKeys: string[];
  /** 保留的未声明远端键（调用方列 unmanaged_remote）。 */
  retainedKeys: string[];
}

/**
 * 单 agent env 收敛：get 回读 → plan →（非 dry-run）stdin set → 回读核对。
 * 值只在 stdin 载荷与回读响应中 transient 存在，永不出现在日志/报告。
 */
export function reconcileAgentEnv(
  agentName: string,
  agentId: string,
  declared: Record<string, string>,
  prevDeclaredKeys: readonly string[],
  deps: AgentEnvReconcileDeps,
): AgentEnvReconcileResult {
  const CLI = deps.cliArgs;
  const getCmd = (): string[] => ["multica", ...CLI, "agent", "env", "get", agentId, ...deps.wsArgs, "--output", "json"];
  const remoteOut = deps.runJsonFn(getCmd(), `agent env get ${agentName}`) as { custom_env?: Record<string, string> };
  const remote = remoteOut.custom_env ?? {};
  const plan = planEnvChanges(declared, remote, prevDeclaredKeys);
  const declaredKeys = Object.keys(declared).sort();
  const report =
    `agent/${agentName} (env: ` +
    [
      ...plan.changedKeys.map((k) => (k in remote ? `~${k}` : `+${k}`)),
      ...plan.removedKeys.map((k) => `-${k}`),
    ].join(" ") +
    ")";

  if (plan.setMap === null) {
    return { report: `agent/${agentName} (env)`, changed: false, declaredKeys, retainedKeys: plan.retainedKeys };
  }
  if (deps.dryRun) {
    return { report, changed: true, declaredKeys, retainedKeys: plan.retainedKeys };
  }

  // replace 图经 stdin 传递——argv 零值暴露（D2）；载荷只含声明键新值 + 保留键哨兵。
  deps.runJsonStdinFn(
    ["multica", ...CLI, "agent", "env", "set", agentId, ...deps.wsArgs, "--custom-env-stdin", "--output", "json"],
    `agent env set ${agentName}`,
    JSON.stringify(plan.setMap),
  );

  // 写后回读核对：声明键值一致 ∧ 删除键消失 ∧ 保留键仍在（哨兵语义未被服务端改动）。
  const afterOut = deps.runJsonFn(getCmd(), `agent env get ${agentName} 回读核对`) as { custom_env?: Record<string, string> };
  const after = afterOut.custom_env ?? {};
  const badDeclared = declaredKeys.filter((k) => after[k] !== declared[k]);
  const badRemoved = plan.removedKeys.filter((k) => k in after);
  const badRetained = plan.retainedKeys.filter((k) => !(k in after));
  if (badDeclared.length > 0 || badRemoved.length > 0 || badRetained.length > 0) {
    const parts: string[] = [];
    if (badDeclared.length > 0) parts.push(`声明键未收敛: ${badDeclared.join(", ")}`);
    if (badRemoved.length > 0) parts.push(`删除键仍在: ${badRemoved.join(", ")}`);
    if (badRetained.length > 0) parts.push(`保留键丢失: ${badRetained.join(", ")}`);
    throw new UnknownError(`agent ${agentName} env 写后回读未收敛: ${parts.join("；")}`);
  }
  deps.log(`agent ${agentName} env 已收敛（${report}）`);
  return { report, changed: true, declaredKeys, retainedKeys: plan.retainedKeys };
}
