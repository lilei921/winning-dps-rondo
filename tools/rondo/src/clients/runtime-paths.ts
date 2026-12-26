/**
 * clients/runtime-paths.ts — RuntimePaths 解析（资源模型硬切换 v1.1 §0 决议② 落地）。
 *
 * 根仓路径唯一事实源 = Run 清单（平台注入的 .multica/project/resources.json，github_repo 资源）；
 * 检出由任务内 `multica repo checkout` 完成（平铺 <runDir>/workdir/<仓basename>/）。
 * 解析链（优先级序）：
 *   1. --root-repo 显式参数（仅本地测试/人工应急）；
 *   2. MULTICA_ROOT_REPO 环境变量；
 *   3. 从 cwd 向上探测 .multica/project/resources.json → 按配置 spec_root_repo（规格根仓 basename）
 *      匹配 github_repo 资源 → 根仓路径 = <清单 workdir>/<basename>。
 * 解析失败一律 UnknownError（exit 3），零写入，不回退旧静态路径；
 * 失败报错输出完整探测链（manifest 探测路径、资源统计）。
 * 收敛自原各脚本逐份复制的 resolveRuntimePaths（全仓唯一副本）。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { UnknownError } from "../cli/errors.js";
import { logLine } from "../cli/output.js";
import { runCommand } from "./spawn.js";
import type { BaseRegistryConfig } from "./config.js";

/** 输入路径绝对化（DL-3）：命令入口把相对路径按当前 cwd 解析为绝对路径，
 * 内部所有读取同一解析结果（避免 cwd 敏感/重复解析）。空值返回 ""。 */
export function absInputPath(input: string | null | undefined): string {
  const trimmed = typeof input === "string" ? input.trim() : "";
  return trimmed ? resolve(trimmed) : "";
}

/** 结构化根仓解析错误（DL-3）：code 供机器判定，next_command 为唯一恢复命令。 */
export class RootRepoError extends UnknownError {
  readonly code: string;
  readonly nextCommand?: string;
  /** missing_root_repo 时的检出 URL（原样来自 Run 清单，无凭据）；供调用方合成带真实 ref 的 next_command。 */
  readonly checkoutUrl?: string;
  constructor(code: string, message: string, nextCommand?: string, checkoutUrl?: string) {
    super(message);
    this.code = code;
    this.nextCommand = nextCommand;
    this.checkoutUrl = checkoutUrl;
  }
}

/** 把 RootRepoError 投影到命令 JSON（非 RootRepoError 返回空对象，不改变既有形状）。 */
export function rootRepoErrorFields(exc: unknown): Record<string, unknown> {
  if (!(exc instanceof RootRepoError)) return {};
  return { code: exc.code, ...(exc.nextCommand ? { next_command: exc.nextCommand } : {}) };
}

/**
 * --openspec-root 语义统一（0.1.5 起）：一律解释为「根仓路径」，自动归一到其 openspec/ 子目录；
 * 兼容存量直接传 openspec/ 目录的调用（归一为自身，不报错）。
 * 背景：该参数历史上两种实现并存——analysis validate / dev check-completion 按 openspec/ 目录
 * 解释（join(root,"changes")），change resolve-identity / update-progress 按根仓解释
 * （join(root,"openspec","changes")），同名参数两种语义导致误传根仓路径时 Gate 必 FAIL 且
 * 报错路径有误导性（WNDF-8 实测）。
 * 两种解释都定位不到 changes/ → UnknownError（exit 3），报错列出探测过的两个路径。
 */
export function resolveOpenspecRootDir(input: string): string {
  const resolved = resolve(input);
  const asRepoRoot = join(resolved, "openspec");
  if (existsSync(join(asRepoRoot, "changes"))) {
    if (asRepoRoot !== resolved) {
      logLine(`--openspec-root 已归一为 ${asRepoRoot}（传入的是根仓路径）`);
    }
    return asRepoRoot;
  }
  if (existsSync(join(resolved, "changes"))) {
    return resolved;
  }
  throw new UnknownError(
    `--openspec-root 无法定位 OpenSpec 目录：按根仓解释探测 ${asRepoRoot}、按 openspec/ 目录解释探测 ${resolved}，均不含 changes/ 子目录`,
  );
}

export interface RuntimePaths {
  rootRepo: string;
  openspecRoot: string;
  projectId: string;
  source: "explicit_arg" | "env_var" | "run_manifest";
}

/** Run 清单（.multica/project/resources.json）平台注入形态（0.9.0 实测）。 */
export interface ProjectResource {
  id?: string;
  resource_type?: string;
  resource_ref?: { url?: string; ref?: string };
}

interface ProjectManifest {
  project_id?: string;
  project_title?: string;
  resources?: ProjectResource[];
}

/** 从 github_repo URL 推导检出目录 basename：去 .git 后缀取末段，百分号编码解码为字面字符。 */
export function repoBasenameFromUrl(url: string): string {
  let tail = url.trim().replace(/[?#].*$/, "").replace(/[\\/]+$/, "");
  if (/\.git$/i.test(tail)) tail = tail.slice(0, -4);
  const cut = Math.max(tail.lastIndexOf("/"), tail.lastIndexOf("\\"));
  if (cut !== -1) tail = tail.slice(cut + 1);
  else {
    // scp 形无斜杠 SSH（git@host:repo）——冒号为路径起点；http(s)://、ssh:// 形态已被斜杠分支覆盖
    const colon = tail.lastIndexOf(":");
    if (colon !== -1) tail = tail.slice(colon + 1);
  }
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

/** §4.6 路径校验：绝对路径 → 目录存在 → Git 根仓（rev-parse --show-toplevel 归一化比对）。 */
export function validateRootRepo(rootRepo: string, origin: string): string {
  if (!isAbsolute(rootRepo)) {
    throw new RootRepoError("invalid_root_repo", `根仓路径不是当前系统语义下的绝对路径（${origin}）: ${rootRepo}`);
  }
  const resolvedRoot = resolve(rootRepo);
  if (!existsSync(resolvedRoot)) {
    throw new RootRepoError("missing_root_repo", `根仓目录不存在（${origin}）: ${resolvedRoot}`);
  }
  // 用 git 自身判定根仓：--show-prefix 为空 = 当前目录即 toplevel。天然免疫 Windows 8.3 短名/
  // 大小写/符号链接差异（§4.6-3/5）；返回值采用 git 给出的规范 toplevel。
  // 仅设置 Git 子进程 cwd，避免 MXC 对只读目录执行 git -C 时拒绝访问；不改变调用方 cwd。
  const top = runCommand(["git", "rev-parse", "--show-toplevel"], resolvedRoot);
  if (top.status !== 0 || !top.stdout.trim()) {
    throw new RootRepoError("invalid_root_repo", `根仓路径不是 Git 仓（${origin}）: ${resolvedRoot}: ${top.stderr.trim() || top.stdout.trim()}`);
  }
  const prefix = runCommand(["git", "rev-parse", "--show-prefix"], resolvedRoot);
  if (prefix.status !== 0 || prefix.stdout.trim() !== "") {
    throw new RootRepoError("invalid_root_repo", `根仓路径不是 Git 根仓（指向仓内子目录 ${prefix.stdout.trim() || "?"}，${origin}）: ${resolvedRoot}（git toplevel=${top.stdout.trim()}）`);
  }
  return top.stdout.trim();
}

/**
 * 硬切换后解析链（设计方案 v1.1 §0 决议②）：
 *   显式 rootRepoArg（仅本地测试/人工应急）→ MULTICA_ROOT_REPO →
 *   cwd 向上探测 Run 清单 → spec_root_repo 匹配 github_repo → <workdir>/<basename>。
 * need 声明命令实际消费的派生目录（当前仅 "openspec"），仅在消费时校验存在性（§4.6-4）。
 */
export function resolveRuntimePaths(
  cfg: BaseRegistryConfig,
  opts: {
    issue?: { project_id?: string | null };
    projectId?: string;
    rootRepoArg?: string;
    need?: Array<"openspec">;
  },
): RuntimePaths {
  const need = opts.need ?? [];
  const fallbackProjectId = opts.projectId ?? opts.issue?.project_id ?? "";
  const finish = (rootRepo: string, projectId: string, source: RuntimePaths["source"], origin: string): RuntimePaths => {
    const root = validateRootRepo(rootRepo, origin);
    const paths: RuntimePaths = {
      rootRepo: root,
      openspecRoot: join(root, "openspec"),
      projectId,
      source,
    };
    if (need.includes("openspec") && !existsSync(paths.openspecRoot)) {
      throw new UnknownError(`openspec/ 目录不存在（${origin}）: ${paths.openspecRoot}`);
    }
    return paths;
  };

  if (opts.rootRepoArg) {
    return finish(opts.rootRepoArg, fallbackProjectId, "explicit_arg", "--root-repo 显式覆盖");
  }

  const envRoot = process.env.MULTICA_ROOT_REPO?.trim();
  if (envRoot) {
    return finish(envRoot, fallbackProjectId, "env_var", "MULTICA_ROOT_REPO 环境变量");
  }

  // Run 清单：从 cwd 向上探测 .multica/project/resources.json（平台 0.9.0 注入于 <runDir>/workdir/）。
  const probes: string[] = [];
  let dir = resolve(process.cwd());
  for (;;) {
    const candidate = join(dir, ".multica", "project", "resources.json");
    probes.push(candidate);
    if (existsSync(candidate)) {
      return finishFromManifest(candidate, dir, cfg, fallbackProjectId, finish);
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const shown = probes.slice(0, 5).join("  ←  ");
  throw new RootRepoError(
    "run_manifest_missing",
    `cwd 向上未找到 Run 清单 .multica/project/resources.json（探测 ${probes.length} 级: ${shown}${probes.length > 5 ? "  ← …" : ""}）` +
    `——须在任务 Run workdir 内执行，或用 --root-repo / MULTICA_ROOT_REPO 覆盖`,
  );
}

/** 清单解析 + spec_root_repo 唯一匹配 + 检出存在性校验。探测链与资源统计全量进报错。 */
function finishFromManifest(
  manifestPath: string,
  workDir: string,
  cfg: BaseRegistryConfig,
  fallbackProjectId: string,
  finish: (rootRepo: string, projectId: string, source: RuntimePaths["source"], origin: string) => RuntimePaths,
): RuntimePaths {
  let manifest: ProjectManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ProjectManifest;
  } catch (exc) {
    throw new RootRepoError("run_manifest_invalid", `Run 清单解析失败 ${manifestPath}: ${exc instanceof Error ? exc.message : String(exc)}`);
  }
  const resources = Array.isArray(manifest.resources) ? manifest.resources : [];
  const repos = resources.filter((r) => r.resource_type === "github_repo" && typeof r.resource_ref?.url === "string" && r.resource_ref.url !== "");
  const specName = cfg.spec_root_repo?.trim();
  if (!specName) {
    throw new RootRepoError(
      "spec_root_repo_missing",
      `配置缺少 spec_root_repo（规格根仓 basename）——Run 清单有 ${repos.length} 条 github_repo` +
      `（${repos.map((r) => repoBasenameFromUrl(r.resource_ref!.url!)).join(", ") || "<无>"}），无法定位规格根仓`,
    );
  }
  const matched = repos.filter((r) => repoBasenameFromUrl(r.resource_ref!.url!) === specName);
  const origin = `Run 清单 ${manifestPath}`;
  if (matched.length === 0) {
    throw new RootRepoError(
      "root_repo_not_in_manifest",
      `Run 清单无规格根仓 github_repo（basename=${specName}）——清单 ${repos.length} 条 github_repo: ` +
      `${repos.map((r) => repoBasenameFromUrl(r.resource_ref!.url!)).join(", ") || "<无>"}（确认 spec_root_repo 配置与平台资源挂载）`,
    );
  }
  if (matched.length > 1) {
    throw new RootRepoError("root_repo_ambiguous", `Run 清单匹配到 ${matched.length} 条 basename=${specName} 的 github_repo——违反每项目唯一规格根约束（资源 ${matched.map((r) => r.id ?? "?").join(", ")}）`);
  }
  const url = matched[0].resource_ref!.url!;
  const rootRepo = join(workDir, specName);
  if (!existsSync(rootRepo)) {
    throw new RootRepoError(
      "missing_root_repo",
      `规格根仓未检出: ${rootRepo}——在 Run 内先执行 multica repo checkout ${url} --ref <ref>`,
      `multica repo checkout ${url} --ref <ref>`,
      url,
    );
  }
  const projectId = manifest.project_id ?? fallbackProjectId;
  return finish(rootRepo, projectId, "run_manifest", `${origin}（project=${projectId || "?"}）`);
}
