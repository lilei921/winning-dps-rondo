/**
 * clients/repo-context.ts — repo-context.yaml 的 TS 原生解析入口
 *（方案：docs/plans/provision仓登记双层收敛方案.md §4.2，v1.1 用户裁决）。
 *
 * rondo TS 侧唯一的 repo-context 解析实现；repo_registry.py 保留为 Python 消费方
 *（tools/migration/* 等）的只读查询门面，双侧并存的一致性守护：
 *   1. 顶层 version 字段即 schema 版本，已知兼容集合 {0.6.0, 0.7.0}——0.6.0 与 0.7.0
 *      唯一差异是业务仓无 target_branch，消费方按回落链处理；未知版本/缺 version 一律拒绝；
 *   2. 校验规则移植自 sync.ts renderRegistry（规则零变化），Python 侧维持轻校验不双写；
 *   3. clients/repo-context.test.ts 含双侧一致性测试（有 python 时与 repo_registry.py list
 *      输出逐字段 diff，CI/无 python 环境自动 skip）。
 *
 * schema 演进纪律：改 repo-context.yaml 结构 = 升 version + 同步升 KNOWN_CONTEXT_VERSIONS。
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parse } from "yaml";
import { UnknownError } from "../cli/errors.js";

/** 已知兼容的 repo-context schema 版本（0.6.0 = 业务仓无 target_branch，走回落链）。 */
export const KNOWN_CONTEXT_VERSIONS = ["0.6.0", "0.7.0"] as const;

const DEFAULT_REPO_TYPES = ["root-workspace", "common", "backend", "frontend"];

export interface RepoContextEntry {
  repoId: string;
  repoType: string;
  repoPath: string;
  repoUrl: string;
  responsibility: string;
  keywords: string[];
  notResponsibleFor: string[];
  tfsProject?: string;
  tfsCollection?: string;
  targetBranch?: string;
}

export interface RepoContext {
  version: string;
  /** 业务仓（repo_type != root-workspace），按文件原序 */
  repos: RepoContextEntry[];
  /** 唯一 root-workspace 条目；未登记为 undefined */
  root?: RepoContextEntry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new UnknownError(`${what} 必须是非空字符串`);
  return value;
}

function optionalString(value: unknown, what: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requiredString(value, what);
}

function requiredStringArray(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new UnknownError(`${what} 必须是字符串数组`);
  }
  return value as string[];
}

/** 解析并校验 repo-context.yaml；一切非法形态归 UnknownError（exit 3）。 */
export function loadRepoContext(contextPath: string): RepoContext {
  if (!existsSync(contextPath)) throw new UnknownError(`仓库映射事实源不存在: ${contextPath}`);
  let data: unknown;
  try {
    data = parse(readFileSync(contextPath, "utf8"));
  } catch (exc) {
    throw new UnknownError(`repo-context 不是合法 YAML (${contextPath}): ${exc}`);
  }
  if (!isRecord(data)) throw new UnknownError(`repo-context 顶层必须是映射: ${contextPath}`);

  // version 兼容闸门：缺字段/未知版本一律拒绝（拒绝静默误读；schema 演进须同步升已知集合）
  const version = data.version;
  if (version === undefined || version === null) {
    throw new UnknownError(`repo-context 缺 version 字段（v0.6.0 起既有文件均带，缺字段即非法文件）: ${contextPath}`);
  }
  if (typeof version !== "string" || !(KNOWN_CONTEXT_VERSIONS as readonly string[]).includes(version)) {
    throw new UnknownError(`repo-context version 不在已知兼容集合 ${KNOWN_CONTEXT_VERSIONS.join("/")}: ${JSON.stringify(version)}——schema 已演进，先升级 rondo`);
  }

  // repo_type 枚举取自文件自身 schema 段（单事实源），缺段回落内建四值
  let repoTypes = DEFAULT_REPO_TYPES;
  if (data.schema !== undefined) {
    if (!isRecord(data.schema)) throw new UnknownError("repo-context schema 必须是映射");
    repoTypes = requiredStringArray(data.schema.repo_type_values, "repo-context schema.repo_type_values");
  }

  const rawRepos = data.repos;
  if (rawRepos !== undefined && !Array.isArray(rawRepos)) throw new UnknownError("repo-context repos 必须是数组");

  const seenIds = new Set<string>();
  const seenPaths = new Map<string, string>();
  const repos: RepoContextEntry[] = [];
  const roots: RepoContextEntry[] = [];
  (rawRepos ?? []).forEach((raw: unknown, index: number) => {
    if (!isRecord(raw)) throw new UnknownError(`repo-context repos[${index}] 不是对象`);
    const repoId = requiredString(raw.repo_id, `repo-context repos[${index}].repo_id`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repoId) || repoId === "." || repoId === "..") {
      throw new UnknownError(`repo-context repo_id 含非法路径/身份字符: ${repoId}`);
    }
    if (seenIds.has(repoId)) throw new UnknownError(`repo-context 存在重复 repo_id: ${repoId}`);
    seenIds.add(repoId);
    const repoType = requiredString(raw.repo_type, `repo-context ${repoId}.repo_type`);
    if (!repoTypes.includes(repoType)) {
      throw new UnknownError(`repo-context ${repoId}.repo_type 非法: ${repoType}（schema.repo_type_values=${repoTypes.join("/")}）`);
    }
    const entry: RepoContextEntry = {
      repoId,
      repoType,
      repoPath: requiredString(raw.repo_path, `repo-context ${repoId}.repo_path`),
      repoUrl: requiredString(raw.repo_url, `repo-context ${repoId}.repo_url`),
      responsibility: requiredString(raw.responsibility, `repo-context ${repoId}.responsibility`),
      keywords: requiredStringArray(raw.keywords, `repo-context ${repoId}.keywords`),
      notResponsibleFor: requiredStringArray(raw.not_responsible_for, `repo-context ${repoId}.not_responsible_for`),
      ...(raw.tfs_project !== undefined && raw.tfs_project !== null
        ? { tfsProject: requiredString(raw.tfs_project, `repo-context ${repoId}.tfs_project`) } : {}),
      ...(raw.tfs_collection !== undefined && raw.tfs_collection !== null
        ? { tfsCollection: requiredString(raw.tfs_collection, `repo-context ${repoId}.tfs_collection`) } : {}),
      ...(raw.target_branch !== undefined && raw.target_branch !== null
        ? { targetBranch: requiredString(raw.target_branch, `repo-context ${repoId}.target_branch`) } : {}),
    };
    if (repoType === "root-workspace") {
      roots.push(entry);
      return;
    }
    // repo_path 必须 basename（相对 Run workdir 平铺检出，不得含路径分隔符）；root 的 "." 占位不受此限
    if (entry.repoPath === "." || entry.repoPath === ".." || entry.repoPath.trim() !== entry.repoPath
      || isAbsolute(entry.repoPath) || /[<>:"/\\|?*\0]/.test(entry.repoPath)) {
      throw new UnknownError(`repo-context ${repoId}.repo_path 必须是仓库 basename（相对 Run workdir 平铺检出，不得含路径分隔符）: ${entry.repoPath}`);
    }
    const normalizedPath = entry.repoPath.toLowerCase();
    const pathOwner = seenPaths.get(normalizedPath);
    if (pathOwner) throw new UnknownError(`repo-context repo_path 重复: ${pathOwner} 与 ${repoId} 均指向 ${entry.repoPath}`);
    seenPaths.set(normalizedPath, repoId);
    repos.push(entry);
  });
  if (roots.length > 1) throw new UnknownError(`repo-context 存在 ${roots.length} 条 root-workspace——违反每项目唯一规格根约束`);
  if (repos.length === 0) throw new UnknownError("repo-context 未登记任何非 root 仓库");
  return { version, repos, root: roots[0] };
}

/** delivery overlay（repo-registry.base.json 的应急回落层，常规为空）的校验与窄化。
 *  规则与 sync.ts renderRegistry 一致：键必须存在于 repo-context 业务仓；值只允许
 *  default_target_branch 字段；字段存在时必须非空字符串。 */
export function validateDeliveryOverlay(delivery: unknown, businessRepoIds: ReadonlySet<string>): Record<string, { defaultTargetBranch?: string }> {
  if (delivery === undefined || delivery === null) return {};
  if (!isRecord(delivery)) throw new UnknownError("repo-registry base.delivery 必须是对象");
  const out: Record<string, { defaultTargetBranch?: string }> = {};
  for (const [repoId, raw] of Object.entries(delivery)) {
    if (!businessRepoIds.has(repoId)) {
      throw new UnknownError(`delivery overlay 含 repo-context 不存在的仓库键: ${repoId}（拒绝陈旧 repo_key）`);
    }
    if (!isRecord(raw)) throw new UnknownError(`delivery overlay ${repoId} 必须是对象`);
    for (const key of Object.keys(raw)) {
      if (key !== "default_target_branch") {
        throw new UnknownError(`delivery overlay ${repoId}.${key} 不允许：overlay 只保留 default_target_branch；tfs_repo 已退场（渲染时自 repo_url 尾段派生），其余字段属 repo-context`);
      }
    }
    out[repoId] = raw.default_target_branch !== undefined
      ? { defaultTargetBranch: requiredString(raw.default_target_branch, `delivery overlay ${repoId}.default_target_branch`) }
      : {};
  }
  return out;
}

/** 项目资源挂载目标（层① reconcile 的 desired）。 */
export interface DesiredRepo {
  repoId: string;
  url: string;
  ref: string;
}

/**
 * desired 投影（与 tools/migration/remount_resources.py 逐条对齐）：
 *   root：root.target_branch ?? "master"；
 *   业务仓：target_branch ?? delivery[repo_id].default_target_branch ?? fallbackRef，
 *   无 target_branch 且无 overlay 条目时经 warn() 打忠告（remount 同款）。
 * 含 root（python 侧同样挂载 root 为 github_repo 资源）。
 */
export function desiredResourceRepos(
  ctx: RepoContext,
  delivery: Record<string, { defaultTargetBranch?: string }>,
  fallbackRef: string,
  warn: (msg: string) => void,
): DesiredRepo[] {
  const out: DesiredRepo[] = [];
  if (ctx.root) out.push({ repoId: ctx.root.repoId, url: ctx.root.repoUrl, ref: ctx.root.targetBranch ?? "master" });
  for (const repo of ctx.repos) {
    const overlay = delivery[repo.repoId];
    const ref = repo.targetBranch ?? overlay?.defaultTargetBranch ?? fallbackRef;
    if (!repo.targetBranch && overlay === undefined) {
      warn(`warn: ${repo.repoId} 无 target_branch/overlay，ref 回退 ${fallbackRef}`);
    }
    out.push({ repoId: repo.repoId, url: repo.repoUrl, ref });
  }
  return out;
}

/** 工作区仓清单（层② reconcile 的 desired）：全部 repo_url，含 root（sync_workspace_repos.py 同款）。 */
export function desiredWorkspaceRepoUrls(ctx: RepoContext): string[] {
  return [...(ctx.root ? [ctx.root.repoUrl] : []), ...ctx.repos.map((r) => r.repoUrl)];
}
