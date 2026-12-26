/**
 * init/render.ts — 人类可读摘要渲染（纯函数，写 stderr；stdout JSON 契约不动）。
 *
 * 定位：init 是 rondo 唯一人类亲手跑的命令（装机），stderr 给"要动什么/怎么动/接下来做什么"，
 * stdout 的 JSON 留给管道与巡检聚合（terraform plan / -json 同构）。
 */

import type { ApplyResult, MachinePlan, PnpmPlan, ProfileRow, RestartOutcome } from "./machine-checks.js";
import type { ChainId, LevelId, ReadyNode, ReadinessReport } from "./readiness.js";

// ── 就绪度报告渲染（全链引导方案 §4 首屏）────────────────────────

const CHAIN_TITLE: Record<ChainId, string> = {
  multica: "multica 链",
  node_pnpm: "node/pnpm 链",
  external: "外挂",
};

const STATUS_SYMBOL: Record<ReadyNode["status"], string> = {
  ok: "✓",
  actionable: "✗",
  blocked: "◌",
  manual: "○",
  unknown: "？",
};

/** 级别短标签（达成行用——结果行不重复级别定义，定义只在未达成时的说明行出现）。 */
const LEVEL_LABEL: Record<LevelId, string> = {
  L0: "L0 能跑",
  L1: "L1 能构建",
  L2: "L2 能回写",
};

const LEVEL_DESC: Record<LevelId, string> = {
  L0: "L0 能跑（CLI+login+root+git）",
  L1: "L1 能构建（+node/pnpm/store/registry）",
  L2: "L2 能回写（+TFS PAT）",
};

function nodeTag(node: ReadyNode, labelOf: (id: string) => string): string {
  switch (node.status) {
    case "actionable":
      return node.id === "profile" ? "[可代办·需浏览器]" : "[可代办]";
    case "blocked":
      return `[等 ${(node.blocked_by ?? node.depends_on).map(labelOf).join("/")}]`;
    case "manual":
      return "[只能人工]";
    case "unknown":
      return "[探测失败]";
    default:
      return "";
  }
}

/** 就绪度首屏：三链分组树 + 达成级别 + 可代办数（方案 §4 mock）。 */
export function renderReadiness(report: ReadinessReport): string {
  const labelOf = (id: string): string => report.nodes.find((n) => n.id === id)?.id ?? id;
  const lines: string[] = ["环境就绪度（探测完成，未做任何变更）：", ""];
  for (const chain of ["multica", "node_pnpm", "external"] as const) {
    const group = report.nodes.filter((n) => n.chain === chain);
    if (group.length === 0) continue;
    lines.push(`  [${CHAIN_TITLE[chain]}]`);
    for (const node of group) {
      const tag = nodeTag(node, labelOf);
      lines.push(`  ${STATUS_SYMBOL[node.status]} ${node.detail}${tag ? `  ${tag}` : ""}`);
      for (const f of node.fix) lines.push(`    → ${f}`);
    }
    lines.push("");
  }
  const achieved = report.level_achieved;
  lines.push(
    achieved
      ? `就绪级别：${LEVEL_LABEL[achieved]} 已达成`
      : `就绪级别：未达成 L0——${LEVEL_DESC.L0}｜${LEVEL_DESC.L1}｜${LEVEL_DESC.L2}`,
  );
  if (report.actionable_count > 0) lines.push(`可代办 ${report.actionable_count} 项。`);
  return lines.join("\n");
}


/** 变更计数：profile 待写 + pnpm store 待钉死/迁移。版本不符只提示不代跑，不计入。 */
export function countChanges(plan: MachinePlan): number {
  return plan.profiles.filter((r) => r.action !== "already").length + (plan.pnpm.action === "migrate" ? 1 : 0);
}

function profileLine(row: ProfileRow, root: string): string {
  if (row.action === "already") return `  ✓ ${row.profile.padEnd(30)} 已就绪`;
  const from = row.current ?? "（未配置）";
  return `  → ${row.profile.padEnd(30)} ${from} → ${root}`;
}

function pnpmLines(pnpm: PnpmPlan): string[] {
  const lines: string[] = [];
  if (!pnpm.available) {
    lines.push(`  → pnpm 不可用（corepack 未启用？）——init 不代装，修复命令：`);
    for (const c of pnpm.fix_commands ?? []) lines.push(`    ${c}`);
    return lines;
  }
  lines.push(
    pnpm.version_ok
      ? `  ✓ 版本 ${pnpm.version} == 钉版`
      : `  ⚠ 版本 ${pnpm.version} ≠ 钉版 ${pnpm.pinned}（不代跑，apply 后给修复命令）`,
  );
  if (pnpm.action === "already") {
    lines.push(`  ✓ store ${pnpm.store_path} 已钉死且与 workspaces_root（${pnpm.root_volume}）同卷`);
  } else if (pnpm.store_dir_explicit === false) {
    lines.push(`  → store-dir 未钉死（缺省随当前目录所在盘漂移，当前解析 ${pnpm.store_path}）`);
    lines.push(`    将执行：pnpm config set store-dir ${pnpm.desired_store}`);
  } else {
    lines.push(`  → store ${pnpm.store_path}（${pnpm.store_volume}）与 workspaces_root（${pnpm.root_volume}）跨卷，硬链接失效`);
    lines.push(`    将执行：pnpm config set store-dir ${pnpm.desired_store}`);
  }
  return lines;
}

/** 本地短时刻（MM-DD HH:MM），staleness 行用；JSON 里保留完整 ISO。 */
function fmtTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** staleness 忠告（只读，不计变更数/缺口数）：daemon 在跑但配置在其启动后变更，未重启生效。
 *  覆盖"重启确认时取消 / 外部改 config"后的盲区——下次跑 init 零改动时也能看见。 */
function staleLines(plan: MachinePlan): string[] {
  if (plan.daemon_stale.length === 0) return [];
  const lines = ["", "⚠ daemon 在跑但配置未生效（配置在其启动后变更，重启才吃到）："];
  for (const s of plan.daemon_stale) {
    lines.push(`  → ${s.profile}（PID ${s.pid}；daemon 启动 ${fmtTime(s.daemon_started)}，配置变更 ${fmtTime(s.config_mtime)}）`);
    lines.push(`    重启生效：multica --profile ${s.profile} daemon restart`);
  }
  return lines;
}

/** 零变更收敛文案：首屏就绪度已给出全量明细，零变更时不再重复渲染 plan 段
 *  （同一信息讲两遍，用户会下意识找差异）；staleness 忠告（如有）仍带。 */
export function renderAllReady(plan: MachinePlan): string {
  return ["全部就绪，无需变更。体检：rondo init --check", ...staleLines(plan)].join("\n");
}

/** plan 摘要：变更清单 + 下一步命令。 */
export function renderPlan(plan: MachinePlan): string {
  const lines: string[] = ["rondo init — 装机配置计划（未做任何变更）", ""];
  lines.push(`workspaces_root 统一约定 → ${plan.target_root}`);
  for (const row of plan.profiles) lines.push(profileLine(row, plan.target_root));
  lines.push("", "pnpm");
  lines.push(...pnpmLines(plan.pnpm));
  lines.push("");
  const n = countChanges(plan);
  lines.push(n === 0 ? "全部就绪，无需变更。体检：rondo init --check" : `共 ${n} 项变更。确认后执行：rondo init --yes`);
  lines.push(...staleLines(plan));
  return lines.join("\n");
}

/** CLI 命令展示：含空格（如用户名带空格的内嵌位路径）时加引号。 */
function q(cmd: string): string {
  return /\s/.test(cmd) ? `"${cmd}"` : cmd;
}

/** apply 摘要：做了什么（旧值→新值）+ daemon 重启结果 + 用户接下来必须手动做的事。
 *  cliCmd=解析到的 multica 调用名（PATH 名或兜底位绝对路径），restart 指引必须与 init 实际使用的一致。 */
export function renderApply(plan: MachinePlan, applied: ApplyResult, restarts: RestartOutcome[] = [], cliCmd: string = "multica"): string {
  const lines: string[] = [];
  const changedRows = plan.profiles.filter((r) => applied.changed_profiles.includes(r.profile));
  if (changedRows.length === 0 && !applied.store_migrated) {
    lines.push("rondo init — 全部已就绪，未做任何变更。");
  } else {
    lines.push("rondo init — 执行完成", "");
    for (const row of changedRows) {
      lines.push(`✓ ${row.profile.padEnd(24)} workspaces_root: ${row.current ?? "（未配置）"} → ${plan.target_root}`);
    }
    if (applied.store_migrated) {
      lines.push(`✓ pnpm store-dir → ${plan.pnpm.desired_store}（旧 store 内容不搬，首次 install 重新下载一次）`);
    }
  }

  // daemon 重启结果（仅本次改动的 profile）
  const restartLines: string[] = [];
  for (const r of restarts) {
    if (r.state === "restarted") restartLines.push(`  ✓ ${r.profile} 已重启生效`);
    else if (r.state === "not_running") restartLines.push(`  ✓ ${r.profile} 未在运行，下次启动自动生效（无需重启）`);
    else if (r.state === "skipped_running") restartLines.push(`  → ${r.profile} 在运行未重启：${q(cliCmd)} --profile ${r.profile} daemon restart`);
    else restartLines.push(`  ✗ ${r.profile} 重启失败${r.detail ? `：${r.detail}` : ""}——手动执行 ${q(cliCmd)} --profile ${r.profile} daemon restart`);
  }
  if (restartLines.length > 0) lines.push("", "daemon：", ...restartLines);

  const pendingRestart = restarts.filter((r) => r.state === "skipped_running" || r.state === "failed");
  const steps: string[][] = [];
  if (pendingRestart.length > 0) {
    steps.push(["重启未生效的 daemon（配置启动时才解析；重启会杀在跑任务，确认空闲）：", ...pendingRestart.map((r) => `  ${q(cliCmd)} --profile ${r.profile} daemon restart`)]);
  }
  if (plan.pnpm.fix_commands) {
    steps.push([`⚠ pnpm ${plan.pnpm.version ?? "不可用"} ≠ 钉版 ${plan.pnpm.pinned}，手动执行：`, ...plan.pnpm.fix_commands.map((c) => `  ${c}`)]);
  }
  steps.push(["复验：rondo init --check"]);
  if (steps.length > 1) {
    lines.push("", "接下来请手动完成：");
    steps.forEach((block, i) => {
      lines.push(`  ${i + 1}. ${block[0]}`, ...block.slice(1).map((l) => `  ${l}`));
    });
  } else if (changedRows.length > 0 || applied.store_migrated) {
    lines.push("", "复验：rondo init --check");
  }
  return lines.join("\n");
}

/** --check 摘要：体检报告。 */
export function renderCheck(plan: MachinePlan, gaps: string[]): string {
  const base =
    gaps.length === 0
      ? [`rondo init — 体检通过：workspaces_root（${plan.profiles.length} 个 profile）、pnpm store、钉版全部就绪`]
      : [`rondo init — 体检发现 ${gaps.length} 项缺口`, ...gaps.map((g) => `  ✗ ${g}`), "修复：rondo init --yes"];
  return [...base, ...staleLines(plan)].join("\n");
}
