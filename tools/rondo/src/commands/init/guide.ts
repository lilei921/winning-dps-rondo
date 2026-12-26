/**
 * init/guide.ts — fixpoint 交互代办执行器（rondo-init全链引导方案 §4/§4.2，Drop 2）。
 *
 * 状态机（方案 §4，不记步骤、状态驱动）：
 *   全图复探测 → 找下一个未满足节点 →
 *     可代办项：[y/N] 确认（--yes 无人值守安全项免问）→ 执行（人在环项 stdio 透传）→ 回读核对
 *     人工项：  打指引 → 原地等待（回车续跑 / s=跳过本支链 / Ctrl+C=130，无超时）
 *   → 直到没有可推进节点（不动点）
 *
 * 纪律（方案 §4.2/§7）：
 *   - 终止护栏：每节点每轮最多代办 1 次（失败可人工重试 1 次）；等待点连续两次回车
 *     状态无变化 → 主动询问是否跳过本支链——探测抖动不得导致重复代办/等待死循环。
 *   - fixpoint 是单跑与续跑的统一实现：中途 Ctrl+C 后重跑 rondo init，幂等探测从断点继续。
 *   - 非 TTY 永远没有等待循环；--yes 只覆盖"可直接代办"项，人在环项（inherit_stdio）恒跳过。
 *   - --home 下全禁代办（红线 7）——调用方（init.ts）保证 --home 不进本执行器。
 *
 * 动作实现（registry/corepack/machine-plan/profile 向导）由调用方经 actionFor 注入——
 * 本层只做调度与交互，不直接碰 npm/corepack/profile 文件，保持可测试。
 */

import { execa } from "execa";
import {
  buildReadiness,
  defaultReadinessProbes,
  resolveNodeInstall,
  withNodeInstall,
  type ChainId,
  type NodeInstall,
  type ReadinessContext,
  type ReadinessOptions,
  type ReadinessProbes,
  type ReadinessReport,
  type ReadyNode,
} from "./readiness.js";

export interface GuidedAction {
  /** 确认提示文案（[y/N] 前展示）。 */
  label: string;
  /** 执行 + 回读核对；返回 ok=false 时 detail 给失败原因（不得抛——抛了由执行器兜底记失败）。 */
  run(): Promise<{ ok: boolean; detail?: string }>;
  /** 凭证/浏览器步骤为 true：stdio 透传，--yes/非 TTY 恒跳过（红线 2）。 */
  inherit_stdio?: boolean;
}

/** 命令执行器（动作实现用；测试注入 stub）。 */
export type Runner = (
  cmd: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }>;

export const defaultRunner: Runner = async (cmd, args, opts) => {
  const timeoutMs = opts?.timeoutMs ?? 180000;
  // 同 doctor/probe.runProbe 的硬护栏：Windows 孙进程持管道时 execa 超时可能永不 settle，
  // 动作执行（corepack prepare 下载等）同样不得挂死引导循环。
  let timer: NodeJS.Timeout | null = null;
  const guard = new Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, code: null, stdout: "", stderr: `超时（>${Math.round(timeoutMs / 1000)}s，子进程未收敛）` });
    }, timeoutMs + 500);
    timer.unref?.();
  });
  const exec = (async () => {
    try {
      const r = await execa(cmd, args, {
        reject: false,
        timeout: timeoutMs,
        windowsHide: true,
        env: opts?.env,
      });
      return { ok: r.exitCode === 0, code: r.exitCode ?? null, stdout: r.stdout, stderr: r.stderr };
    } catch (exc) {
      return { ok: false, code: null, stdout: "", stderr: String(exc) };
    }
  })();
  const winner = await Promise.race([exec, guard]);
  if (timer) clearTimeout(timer);
  return winner;
};

export interface GuideEnv {
  /** 本轮解析到的 node 安装（候选位命中时动作要走工作前缀，chainEnv/chainBinary 用）。 */
  install: NodeInstall | null;
}

/** 动作工厂：为 actionable 节点提供 GuidedAction；返回 null = 本层无法代办（跳过计数，防死循环）。 */
export type ActionFactory = (node: ReadyNode, ctx: ReadinessContext, env: GuideEnv) => GuidedAction | null;

export interface GuideDeps {
  readinessOpts: ReadinessOptions;
  probes?: ReadinessProbes;
  actionFor: ActionFactory;
  /** TTY 交互原语（init.ts 注入 readline 实现，ABORT_ERR → ExitSignal(130)；测试注入脚本化）。 */
  confirm: (question: string) => Promise<boolean>;
  /** 等待原语输入：返回 ""=回车续跑 / "s"=跳过本支链 / 其余=自由文本（如手动路径）。 */
  waitKey: (question: string) => Promise<string>;
  log: (line: string) => void;
  tty: boolean;
  yes: boolean;
  /** 等待提示（init.ts 注入 TTY spinner；缺省 no-op）。只包静默重活段（复探测/非透传动作），
   *  inherit_stdio 动作自带子进程输出，不包——帧会与子进程 stderr 打架。 */
  spinner?: (label: string) => () => void;
}

export interface GuideActionRecord {
  id: string;
  label: string;
  ok: boolean;
  detail?: string;
}

export interface GuideResult {
  final: ReadinessReport;
  actions: GuideActionRecord[];
  skipped_chains: ChainId[];
  /** 有动作执行失败（rc 映射用：apply 回读核对失败 → 2）。 */
  any_failed: boolean;
}

/** DAG 代办优先级（拓扑序）：上游先办，下游复探测后自然解锁。 */
const PICK_ORDER = ["multica_cli", "profile", "workspaces_root", "node", "npm_registry", "corepack", "pnpm", "pnpm_store", "git", "tfs_pat"];

/** 每节点尝试上限：1 次代办 + 失败后人机重试 1 次；人工等待节点第 3 次拾起前问跳过（终止护栏）。 */
const MAX_ACTION_ATTEMPTS = 2;
const MAX_WAIT_ENTERS = 2;

export async function runGuide(deps: GuideDeps): Promise<GuideResult> {
  const base = deps.probes ?? defaultReadinessProbes;
  const attempts = new Map<string, number>();
  const skipped = new Set<ChainId>();
  const actions: GuideActionRecord[] = [];
  let lastReport: ReadinessReport | null = null;
  let lastCtx: ReadinessContext | null = null;

  const tries = (id: string) => attempts.get(id) ?? 0;
  const bump = (id: string) => attempts.set(id, tries(id) + 1);
  const spin = deps.spinner ?? (() => () => {});

  /** 全图复探测：每轮重新解析 node 候选链（等待期间用户可能刚装好），路由工作前缀。 */
  const reprobe = async (): Promise<{ report: ReadinessReport; ctx: ReadinessContext; install: NodeInstall | null }> => {
    const stop = spin("复探测环境就绪度");
    try {
      const install = await resolveNodeInstall(base.cmd);
      const probes = withNodeInstall(base, install);
      const opts: ReadinessOptions = { ...deps.readinessOpts };
      if (install && install.source === "candidate") opts.node_note = "（候选位命中：新装未入本进程 PATH，重开终端全效）";
      const { report, context } = await buildReadiness(opts, probes);
      return { report, ctx: context, install };
    } finally {
      stop();
    }
  };

  /** 下一个可推进节点：可代办（尝试未超限）按拓扑序优先；其后 TTY 人工等待项。 */
  const pickNext = (report: ReadinessReport): ReadyNode | null => {
    const alive = report.nodes.filter((n) => !skipped.has(n.chain));
    const actionable = alive
      .filter((n) => n.status === "actionable" && tries(n.id) < MAX_ACTION_ATTEMPTS)
      .sort((a, b) => PICK_ORDER.indexOf(a.id) - PICK_ORDER.indexOf(b.id));
    if (actionable.length > 0) return actionable[0]!;
    if (deps.tty && !deps.yes) {
      const manual = alive
        .filter((n) => n.status === "manual" && tries(n.id) < MAX_WAIT_ENTERS + 1)
        .sort((a, b) => PICK_ORDER.indexOf(a.id) - PICK_ORDER.indexOf(b.id));
      if (manual.length > 0) return manual[0]!;
    }
    return null;
  };

  // fixpoint 主循环；轮次上限是纯防御（正常终止靠 pickNext=null）
  for (let round = 0; round < 40; round++) {
    const { report, ctx, install } = await reprobe();
    lastReport = report;
    lastCtx = ctx;
    const next = pickNext(report);
    if (!next) break;

    if (next.status === "actionable") {
      const action = deps.actionFor(next, ctx, { install });
      if (!action) {
        // 无动作实现——不可能是代码路径（actionable 节点必有工厂），防御性跳过
        attempts.set(next.id, MAX_ACTION_ATTEMPTS);
        continue;
      }
      if (deps.yes && action.inherit_stdio) {
        // --yes 无人值守：人在环项（浏览器凭证）恒跳过只打指引（红线 2，方案 §4.2）
        deps.log(`  → 跳过人在环项 ${next.id}（--yes 无人值守）：${next.fix.join("；")}`);
        attempts.set(next.id, MAX_ACTION_ATTEMPTS);
        continue;
      }
      if (!deps.yes) {
        const go = await deps.confirm(`→ ${action.label}？[y/N] `);
        if (!go) {
          deps.log(`  ↷ 已跳过 ${next.id}${next.fix.length > 0 ? `，手动：${next.fix.join("；")}` : ""}`);
          attempts.set(next.id, MAX_ACTION_ATTEMPTS); // 用户明确拒绝——本轮不再拾起（降级渲染见最终报告）
          continue;
        }
      } else {
        deps.log(`→ ${action.label}（--yes）`);
      }
      bump(next.id);
      // 确认后的执行段也包等待提示（corepack/pnpm prepare 等可达数秒）；
      // inherit_stdio 动作自带终端输出，不包。
      const stop = action.inherit_stdio ? () => {} : spin(action.label);
      let result: { ok: boolean; detail?: string };
      try {
        result = await action.run();
      } catch (exc) {
        result = { ok: false, detail: exc instanceof Error ? exc.message : String(exc) };
      } finally {
        stop();
      }
      actions.push({ id: next.id, label: action.label, ok: result.ok, ...(result.detail ? { detail: result.detail } : {}) });
      if (!result.ok) {
        const retryLeft = tries(next.id) < MAX_ACTION_ATTEMPTS;
        deps.log(`  ✗ ${action.label} 失败${result.detail ? `：${result.detail}` : ""}${retryLeft ? "（下轮可重试一次）" : ""}`);
        if (!retryLeft && next.fix.length > 0) deps.log(`    手动：${next.fix.join("；")}`);
      } else {
        deps.log(`  ✓ ${action.label}`);
      }
      continue;
    }

    // 人工等待项（仅 TTY 且非 --yes 才会被 pickNext 选出）
    for (const f of next.fix) deps.log(`  → ${f}`);
    if (tries(next.id) >= MAX_WAIT_ENTERS) {
      // 连续两次回车无状态变化——主动询问跳过（终止护栏）
      const skipIt = await deps.confirm(`已等待两次仍未探测到 ${next.id} 就绪。跳过本支链？[y/N] `);
      if (skipIt) {
        skipped.add(next.chain);
        deps.log(`  ↷ 已跳过 ${next.chain === "node_pnpm" ? "node/pnpm" : next.chain} 支链（可重跑 rondo init 断点续跑）`);
      }
      bump(next.id); // 无论跳过与否都不再拾起（拒绝跳过=维持现状到不动点）
      continue;
    }
    bump(next.id);
    const ans = (await deps.waitKey(`[${next.id}] 完成上述步骤后按回车继续探测；s=跳过本支链；Ctrl+C 退出 `)).trim().toLowerCase();
    if (ans === "s") {
      skipped.add(next.chain);
      deps.log(`  ↷ 已跳过 ${next.chain === "node_pnpm" ? "node/pnpm" : next.chain} 支链`);
    }
  }

  if (!lastReport || !lastCtx) {
    const { report, ctx } = await reprobe();
    lastReport = report;
    lastCtx = ctx;
  }
  return {
    final: lastReport,
    actions,
    skipped_chains: [...skipped],
    any_failed: actions.some((a) => !a.ok),
  };
}
