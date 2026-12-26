/**
 * clients/required-checkouts.ts — 动作前置检出清单（MULT-10 O4）。
 *
 * 依据 Run 清单（.multica/project/resources.json）与 registry 的 repo_path，
 * 只读计算动作需要的仓库检出（root/business）：路径、是否存在、无凭据 URL、ref，
 * 以及缺检时的 `multica repo checkout <url>[ --ref <ref>]` 命令。
 *
 * 纯只读：不 checkout、不写盘、不改变任何判定/Gate。
 * 清单不可读/URL 含凭据或查询参数/同名歧义 → URL 置 null 并标 unresolved_reason，不猜。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { repoBasenameFromUrl, type ProjectResource } from "./runtime-paths.js";

export interface RunManifestCheckoutSnapshot {
  manifestPath: string | null;
  workDir: string | null;
  resources: ProjectResource[];
}

export interface RequiredCheckoutSpec {
  repo_key: string;
  role: "root" | "business";
  repo_path: string;
  checkout_path: string;
  ref?: string | null;
}

export interface RequiredCheckoutEntry {
  repo_key: string;
  role: "root" | "business";
  repo_path: string;
  checkout_path: string;
  repo_url: string | null;
  ref: string | null;
  present: boolean;
  next_command: string | null;
  unresolved_reason?: string;
}

export interface RequiredCheckoutsPlan {
  required_checkouts: RequiredCheckoutEntry[];
  next_commands: string[];
  missing: RequiredCheckoutEntry[];
  manifest_path: string | null;
}

/** 从 startDir 向上探测 Run 清单；只读、容错解析（非法 JSON → 空资源，不抛）。 */
export function readRunManifestForCheckouts(startDir: string = process.cwd()): RunManifestCheckoutSnapshot {
  let dir = resolve(startDir);
  for (;;) {
    const manifestPath = join(dir, ".multica", "project", "resources.json");
    if (existsSync(manifestPath)) {
      let resources: ProjectResource[] = [];
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { resources?: unknown };
        if (Array.isArray(parsed.resources)) {
          resources = parsed.resources.filter((r): r is ProjectResource =>
            !!r && typeof r === "object" && typeof (r as { resource_type?: unknown }).resource_type === "string");
        }
      } catch {
        resources = [];
      }
      return { manifestPath, workDir: dir, resources };
    }
    const parent = dirname(dir);
    if (parent === dir) return { manifestPath: null, workDir: null, resources: [] };
    dir = parent;
  }
}

/** 输出用 URL 脱敏闸：含凭据/查询/片段/空白/控制字符 → null（绝不把秘密写进 JSON/stdout）。 */
export function safeCheckoutUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  if (!url || /[\s\x00-\x1f]/.test(url)) return null;
  // SSH scp 形（git@host:path/repo.git）：@ 是 SSH 用户名（非口令），不含查询。
  if (!url.includes("://") && /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(url)) {
    return url.includes("?") || url.includes("#") ? null : url;
  }
  try {
    const parsed = new URL(url);
    if (!["http:", "https:", "ssh:", "git:"].includes(parsed.protocol)) return null;
    if (parsed.password || parsed.search || parsed.hash) return null;
    // http(s) 的 userinfo 常被用作 token/口令 → 拒绝；ssh/git 协议的 username（git@）非秘密。
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.username) return null;
    return url;
  } catch {
    return null;
  }
}

/** 按仓库 basename 在清单 github_repo 资源中匹配唯一 URL；0 或多于 1 条 → null（不猜）。 */
export function manifestRepoUrl(resources: readonly ProjectResource[] | null | undefined, repoPath: string): string | null {
  if (!resources || resources.length === 0) return null;
  const target = repoBasenameFromUrl(repoPath);
  if (!target) return null;
  const matches = resources.filter((r) => {
    if (r.resource_type !== "github_repo") return false;
    const url = r.resource_ref?.url;
    return typeof url === "string" && url.trim() !== "" && repoBasenameFromUrl(url) === target;
  });
  if (matches.length !== 1) return null;
  return safeCheckoutUrl(matches[0].resource_ref?.url);
}

/** checkout --ref 安全值：拒绝空白/控制/Shell 元字符与前导 -（避免输出可粘贴命令被注入）。 */
export function safeCheckoutRef(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const ref = raw.trim();
  if (!ref || ref.startsWith("-") || !/^[A-Za-z0-9._/@+-]+$/.test(ref)) return null;
  return ref;
}

/** 纯函数规划：逐项给出检出路径/URL/ref/是否已检出/缺检命令。 */
export function planRequiredCheckouts(input: {
  specs: readonly RequiredCheckoutSpec[];
  resources?: readonly ProjectResource[] | null;
  manifestPath?: string | null;
}): RequiredCheckoutsPlan {
  const resources = input.resources ?? [];
  const entries: RequiredCheckoutEntry[] = [];
  const nextCommands: string[] = [];
  const missing: RequiredCheckoutEntry[] = [];
  for (const spec of input.specs) {
    const rawRef = typeof spec.ref === "string" && spec.ref.trim() !== "" ? spec.ref.trim() : null;
    const ref = rawRef === null ? null : safeCheckoutRef(rawRef);
    const present = existsSync(spec.checkout_path) && existsSync(join(spec.checkout_path, ".git"));
    const repoUrl = manifestRepoUrl(resources, spec.repo_path);
    let nextCommand: string | null = null;
    let unresolved: string | undefined;
    if (!present) {
      if (rawRef !== null && ref === null) {
        unresolved = "invalid_ref";
      } else if (repoUrl) {
        nextCommand = `multica repo checkout ${repoUrl}${ref ? ` --ref ${ref}` : ""}`;
        if (!nextCommands.includes(nextCommand)) nextCommands.push(nextCommand);
      } else {
        unresolved = resources.length === 0 ? "run_manifest_or_resource_missing" : "repo_url_unavailable";
      }
    }
    const entry: RequiredCheckoutEntry = {
      repo_key: spec.repo_key,
      role: spec.role,
      repo_path: spec.repo_path,
      checkout_path: spec.checkout_path,
      repo_url: repoUrl,
      ref,
      present,
      next_command: nextCommand,
      ...(unresolved ? { unresolved_reason: unresolved } : {}),
    };
    entries.push(entry);
    if (!present) missing.push(entry);
  }
  return {
    required_checkouts: entries,
    next_commands: nextCommands,
    missing,
    manifest_path: input.manifestPath ?? null,
  };
}

/** 只读解析 analysis.source.branch（best effort；非法返回 null，不抛）。 */
export function analysisSourceBranch(metadata: Record<string, unknown> | null | undefined): string | null {
  const raw = metadata?.["analysis.source"];
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed = JSON.parse(raw) as { branch?: unknown };
    return safeCheckoutRef(parsed.branch);
  } catch {
    return null;
  }
}

/** 解析 current_pr/pr_prep 的 repo_key 列表（best effort；仅返回非空字符串，不抛）。 */
export function metadataRepoKeys(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const keys: string[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const key = (item as { repo_key?: unknown }).repo_key;
      if (typeof key === "string" && key.trim() !== "" && !keys.includes(key.trim())) keys.push(key.trim());
    }
    return keys;
  } catch {
    return [];
  }
}

interface RegistryLike {
  registry?: Record<string, { repo_path?: unknown; default_target_branch?: unknown } | undefined>;
  spec_root_repo?: string;
}

export interface ActionCheckoutPlanInput {
  action: string;
  metadata: Record<string, unknown>;
  cfg: RegistryLike;
  startDir?: string;
}

/**
 * delivery next 的动作所需检出清单（只读纯规划）：
 *   merge_approved / dispatch_dev → 根仓（ref=analysis.source.branch）；
 *   finalize → 根仓 + current_pr 各业务仓（无 current_pr 时仅根仓，免 PR 路由）。
 * 其余动作不要求 checkout（返回空数组）。
 */
export function planDeliveryNextCheckouts(input: ActionCheckoutPlanInput): RequiredCheckoutsPlan {
  const snapshot = readRunManifestForCheckouts(input.startDir);
  const workDir = snapshot.workDir ?? resolve(input.startDir ?? process.cwd());
  const rootRef = analysisSourceBranch(input.metadata);
  const specs: RequiredCheckoutSpec[] = [];
  const needRoot = input.action === "merge_approved" || input.action === "dispatch_dev" || input.action === "finalize";
  if (needRoot) {
    const specName = typeof input.cfg.spec_root_repo === "string" ? input.cfg.spec_root_repo.trim() : "";
    if (specName) {
      specs.push({
        repo_key: "root",
        role: "root",
        repo_path: specName,
        checkout_path: join(workDir, specName),
        ref: rootRef,
      });
    }
  }
  if (input.action === "finalize") {
    for (const repoKey of metadataRepoKeys(input.metadata["current_pr"])) {
      const repoPath = input.cfg.registry?.[repoKey]?.repo_path;
      if (typeof repoPath !== "string" || repoPath.trim() === "") continue;
      specs.push({
        repo_key: repoKey,
        role: "business",
        repo_path: repoPath.trim(),
        checkout_path: join(workDir, repoPath.trim()),
        ref: null,
      });
    }
  }
  return planRequiredCheckouts({
    specs,
    resources: snapshot.resources,
    manifestPath: snapshot.manifestPath,
  });
}

/** 单仓/根仓辅助：检查并返回命令（供 finalize reconcile 等失败提示）。 */
export function missingCheckoutCommand(input: {
  repoKey: string;
  role: "root" | "business";
  repoPath: string;
  checkoutPath: string;
  ref?: string | null;
  resources?: readonly ProjectResource[] | null;
  manifestPath?: string | null;
}): { plan: RequiredCheckoutsPlan; entry: RequiredCheckoutEntry } {
  const plan = planRequiredCheckouts({
    specs: [{
      repo_key: input.repoKey,
      role: input.role,
      repo_path: input.repoPath,
      checkout_path: input.checkoutPath,
      ref: input.ref ?? null,
    }],
    resources: input.resources,
    manifestPath: input.manifestPath,
  });
  return { plan, entry: plan.required_checkouts[0] };
}
