/**
 * commands/workspace/resources-reconcile.ts — 两层仓登记 reconcile 的纯函数 planner
 *（方案：docs/plans/provision仓登记双层收敛方案.md §4.3）。
 *
 * 层① 项目资源（github_repo 挂载）与层② 工作区仓清单（daemon 白名单 + .repos 缓存
 * 数据源）的 diff 计算；只出计划，不执行平台写入。语义与
 * tools/migration/remount_resources.py / sync_workspace_repos.py 逐条对齐：
 *   - add-only 收敛；local_directory / stray 只列明不摘（provision「多出不删」纪律）；
 *   - ref 漂移（URL 匹配但 ref 不符）单列 resource_ref_drift，不进四分类——
 *     零平台写入的条目进 updated 会误导调用方（方案 v1.2 归类纪律）。
 */

import type { DesiredRepo } from "../../clients/repo-context.js";

/** `multica project resource list` 条目契约（只取本模块消费字段）。 */
export interface ProjectResourceCurrent {
  id: string;
  resource_type?: string;
  label?: string;
  resource_ref?: { url?: string; ref?: string } | null;
}

export interface ResourceRefDrift {
  repoId: string;
  url: string;
  mountedRef?: string;
  desiredRef: string;
}

export interface ResourcePlan {
  /** desired 中 URL 未挂 → 待挂 */
  add: DesiredRepo[];
  /** URL 已挂且 ref 一致 */
  unchanged: DesiredRepo[];
  /** URL 已挂但 ref 漂移 → 只列明不自动改（remove+add 有摘挂窗口期，方案裁决点 D） */
  refDrift: ResourceRefDrift[];
  /** 迁移遗留 local_directory → 列明（摘除是 Phase 4 迁移动作，留 Python 脚本） */
  localDirectory: Array<{ id: string; label?: string }>;
  /** 已挂 github_repo 但 URL 不在 desired → 列明不中止（方案裁决点 A） */
  strayGithubRepo: Array<{ id: string; url?: string; ref?: string }>;
}

export function planResourceChanges(desired: DesiredRepo[], current: ProjectResourceCurrent[]): ResourcePlan {
  const github = current.filter((r) => r.resource_type === "github_repo");
  const mountedByUrl = new Map(github.map((r) => [r.resource_ref?.url, r]));
  const desiredUrls = new Set(desired.map((d) => d.url));

  const plan: ResourcePlan = { add: [], unchanged: [], refDrift: [], localDirectory: [], strayGithubRepo: [] };
  for (const d of desired) {
    const hit = mountedByUrl.get(d.url);
    if (!hit) {
      plan.add.push(d);
    } else {
      const mountedRef = hit.resource_ref?.ref || undefined;
      if (mountedRef === d.ref) {
        plan.unchanged.push(d);
      } else {
        plan.refDrift.push({ repoId: d.repoId, url: d.url, mountedRef, desiredRef: d.ref });
      }
    }
  }
  for (const r of current) {
    if (r.resource_type === "local_directory") {
      plan.localDirectory.push({ id: r.id, label: r.label });
    } else if (r.resource_type === "github_repo") {
      const url = r.resource_ref?.url;
      if (!url || !desiredUrls.has(url)) {
        plan.strayGithubRepo.push({ id: r.id, url, ref: r.resource_ref?.ref });
      }
    }
    // 其余资源类型（非 github_repo/local_directory）不参与本层 reconcile，原样保留
  }
  return plan;
}

export interface WorkspaceRepoPlan {
  /** desired 中缺失 → 待 repo add */
  add: string[];
  /** 已一致 */
  unchanged: string[];
  /** 清单有但 desired 无 → 缺省只列明；--prune-repos 才摘 */
  stray: string[];
}

export function planWorkspaceRepoChanges(desiredUrls: string[], currentUrls: string[]): WorkspaceRepoPlan {
  const current = new Set(currentUrls);
  const desired = new Set(desiredUrls);
  return {
    add: desiredUrls.filter((u) => !current.has(u)),
    unchanged: desiredUrls.filter((u) => current.has(u)),
    stray: currentUrls.filter((u) => !desired.has(u)),
  };
}
