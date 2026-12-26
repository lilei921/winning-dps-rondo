/**
 * autopilot-roles.ts — autopilot 清单的工作区角色过滤（2026-12-07）。
 *
 * 诉求：provisioning.json 的 autopilots 是两区共享的全量清单，但 bot 专属自动化
 * （如 TFS Approval Bridge：两个子命令在人工作区硬性 NOOP）不应在人工作区生成。
 *
 * 语义（fail-safe）：
 *   条目未声明 roles → 两区都生成（缺省向后兼容）；
 *   条目声明 roles → 仅当运行工作区的 role 已记录且命中时才生成；
 *   role 未记录（旧 overlay）→ 声明 roles 的条目一律不生成（宁可少建不可乱建）。
 *
 * 校验：roles 若声明必须是 bot|human 的非空去重数组——空数组/非法值/重复值一律
 * manifest 静态校验失败，防拼写错误静默停用自动化。
 */

import type { Role } from "./role-template.js";

export interface RoleScopedAutopilot {
  title: string;
  /** 缺省 = 全角色；声明后仅命中角色生成（bot | human）。 */
  roles?: readonly string[];
}

/** manifest 静态校验：返回问题清单（空 = 合法）。校验全量条目，与角色过滤无关。 */
export function validateAutopilotRoles(autopilots: readonly RoleScopedAutopilot[]): string[] {
  const problems: string[] = [];
  for (const ap of autopilots) {
    if (ap.roles === undefined) continue;
    if (!Array.isArray(ap.roles) || ap.roles.length === 0) {
      problems.push(`autopilot ${ap.title} 的 roles 必须是非空数组（bot|human）`);
      continue;
    }
    const bad = ap.roles.filter((r) => r !== "bot" && r !== "human");
    if (bad.length > 0) problems.push(`autopilot ${ap.title} 的 roles 含非法值: ${JSON.stringify(bad)}`);
    if (new Set(ap.roles).size !== ap.roles.length) problems.push(`autopilot ${ap.title} 的 roles 含重复值`);
  }
  return problems;
}

/** 按运行工作区 role 过滤（role 未记录时只放行未声明 roles 的条目）。保持原清单顺序。 */
export function filterAutopilotsByRole<T extends RoleScopedAutopilot>(autopilots: readonly T[], role: Role | undefined): T[] {
  return autopilots.filter((ap) => ap.roles === undefined || (role !== undefined && ap.roles.includes(role)));
}
