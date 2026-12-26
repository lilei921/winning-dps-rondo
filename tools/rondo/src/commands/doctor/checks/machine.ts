/**
 * doctor/checks/machine.ts — machine 段（opt-in）：与 rondo init 同一份检查表（rondo-init装机收敛方案 §7.3）。
 *
 * 执行机本机配置（workspaces_root / pnpm store 同卷 / pnpm 钉版）的漂移检测。
 * 三项均 opt-in——不进入默认体检面（默认输出字节级不变），供给验收/排障时
 * --require machine_workspaces_root / machine_pnpm_store / machine_pnpm_version 点名启用。
 * machine_readiness（全链引导方案 §6）：同一份就绪度 DAG 探测挂为聚合项，PASS 判据=达成 L1。
 */

import { existsSync } from "node:fs";
import type { CheckOutcome } from "./registry.js";
import {
  PINNED_PNPM_VERSION,
  buildPnpmPlan,
  buildRootPlan,
  corepackFixCommands,
  defaultRoot,
  listProfiles,
  profilesDir,
  type ProfileRow,
} from "../../init/machine-checks.js";
import { buildReadiness } from "../../init/readiness.js";

const REMEDIATION = "rondo init --yes（先 rondo init 看计划）";

/** profiles 目录缺失时三项共同语义：本机非执行机或未 login，SKIP 不算坏。 */
function noProfilesOutcome(name: string, level: CheckOutcome["level"]): CheckOutcome {
  return { name, level, result: "SKIP", detail: "无 ~/.multica/profiles——本机未使用 multica CLI，machine 段不适用" };
}

export async function checkMachineWorkspacesRoot(): Promise<CheckOutcome> {
  const name = "machine_workspaces_root";
  if (!existsSync(profilesDir())) return noProfilesOutcome(name, "WARN");
  const root = defaultRoot();
  try {
    const rows = buildRootPlan(listProfiles(profilesDir()), root);
    const drift = rows.filter((r: ProfileRow) => r.action !== "already");
    if (drift.length === 0) {
      return { name, level: "WARN", result: "PASS", detail: `${rows.length} 个 profile workspaces_root 均为 ${root}` };
    }
    return {
      name,
      level: "WARN",
      result: "WARN",
      failure_kind: "drift",
      detail: `漂移 ${drift.length}/${rows.length}：${drift.map((r: ProfileRow) => `${r.profile}=${r.current ?? "（未配置）"}`).join(", ")}（约定 ${root}）`,
      remediation: REMEDIATION,
    };
  } catch (exc) {
    return { name, level: "WARN", result: "WARN", failure_kind: "check_error", detail: exc instanceof Error ? exc.message : String(exc) };
  }
}

export async function checkMachinePnpmStore(): Promise<CheckOutcome> {
  const name = "machine_pnpm_store";
  const plan = await buildPnpmPlan(defaultRoot());
  if (!plan.available) {
    return { name, level: "WARN", result: "SKIP", detail: plan.note ?? "pnpm 不可用", remediation: plan.fix_commands?.join(" && ") };
  }
  if (plan.action === "already") {
    return { name, level: "WARN", result: "PASS", detail: `store ${plan.store_path} 已显式配置且与 workspaces_root（${plan.root_volume}）同卷` };
  }
  const unpinned = plan.store_dir_explicit === false;
  return {
    name,
    level: "WARN",
    result: "WARN",
    failure_kind: unpinned ? "store_dir_unpinned" : "cross_volume",
    detail: unpinned
      ? `store-dir 未显式配置——缺省随 cwd 所在盘漂移（当前解析 ${plan.store_path}），在异盘目录运行 pnpm 即硬链接失效`
      : `store ${plan.store_path ?? "未知"}（${plan.store_volume}）与 workspaces_root（${plan.root_volume}）不同卷——硬链接失效，pnpm 收益归零`,
    remediation: REMEDIATION,
  };
}

export async function checkMachinePnpmVersion(): Promise<CheckOutcome> {
  const name = "machine_pnpm_version";
  const plan = await buildPnpmPlan(defaultRoot());
  if (!plan.available) {
    return { name, level: "WARN", result: "WARN", failure_kind: "unavailable", detail: plan.note ?? "pnpm 不可用", remediation: plan.fix_commands?.join(" && ") };
  }
  if (plan.version_ok) {
    return { name, level: "WARN", result: "PASS", detail: `pnpm ${plan.version} == 钉版 ${PINNED_PNPM_VERSION}` };
  }
  return {
    name,
    level: "WARN",
    result: "WARN",
    failure_kind: "version_mismatch",
    detail: `pnpm ${plan.version} ≠ 钉版 ${plan.pinned}（12.22.0 原生二进制与 Nexus 400 不兼容，不得升级钉版）`,
    remediation: corepackFixCommands(plan.pinned).join(" && "),
  };
}

/** 就绪度聚合项（全链引导方案）：与 rondo init 首屏同一份 DAG 探测。
 *  PASS 判据=达成 L1（能构建）；未达成列未满足节点（unknown 探测失败降级 WARN 不算未满足）。 */
export async function checkMachineReadiness(): Promise<CheckOutcome> {
  const name = "machine_readiness";
  try {
    const { report } = await buildReadiness();
    const unmet = report.nodes.filter((n) => n.status === "actionable" || n.status === "manual" || n.status === "blocked");
    if (report.level_achieved === "L1" || report.level_achieved === "L2") {
      const extra = unmet.length > 0 ? `（余 ${unmet.map((n) => n.id).join("/")} 未满足，仅影响 ${report.level_achieved === "L1" ? "L2" : "更高"} 级）` : "";
      return { name, level: "WARN", result: "PASS", detail: `就绪级别 ${report.level_achieved}${extra}` };
    }
    return {
      name,
      level: "WARN",
      result: "WARN",
      failure_kind: "readiness_unmet",
      detail: `就绪级别 ${report.level_achieved ?? "未达成 L0"}；未满足：${unmet.map((n) => `${n.id}（${n.status}）`).join(", ") || "无"}`,
      remediation: "rondo init（就绪度首屏 + 引导）",
    };
  } catch (exc) {
    return { name, level: "WARN", result: "WARN", failure_kind: "check_error", detail: exc instanceof Error ? exc.message : String(exc) };
  }
}
