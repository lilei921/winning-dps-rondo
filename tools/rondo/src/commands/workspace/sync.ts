/**
 * workspace sync — Skill 资产工作区无关化的渲染 + 平台同步（方案：projects/multica/archive/docs-2026-10-26/workspace-skill-portability-plan.md §3.4，历史溯源）。
 *
 * （rondo 收编：实现位置为 @winning/skill-flow 包内 commands/workspace/sync.ts，
 * 原 projects/multica/scripts/sync-workspace.ts 在迁移窗口期保持有效。）
 *
 * 职责：repo-context.yaml（仓库身份/路径/交付分支，v0.7.0 起 target_branch 下沉至此；
 *   TS 原生解析 clients/repo-context.ts，零 python 前置——方案 docs/plans/provision仓登记双层收敛方案.md Drop 5）
 *   + base（runtime；delivery 段已退场为应急回落层）+ workspaces/<name>.json overlay
 *   → 渲染 8 份 repo-registry + 1 份 sync-config（本地运行与平台 upsert 同源）
 *   → 对 overlay.skills 已登记的 Skill 执行 skill update（SKILL.md）+ files upsert（全量）
 *   → reconcile：平台多出而仓内不存在的文件 files delete（仓内为准，列明 deleted_remote）
 *   → 回读校验：content_hash 逐文件比对，不一致 → exit 3。
 *
 * 用法：
 *   rondo workspace sync --workspace <name> [--skill <name>] [--local-only] [--profile <name>] [--dry-run] [--check] [--repo-context <path>]
 *   --profile     multica 配置 profile（云端/97 等多环境；追加到全部 multica 调用，缺省走 CLI 默认 profile）
 *   --repo-context 显式指定 repo-context.yaml 文件（多团队规格根自治，如 BI monorepo）；缺省读本仓自身
 *   --local-only  只渲染写本地，不动平台（本地运行就绪）
 *   --dry-run     不写盘不动平台，diff 走 stderr，stdout 仍只出 JSON 摘要
 *   --check       纯检测模式（方案：archive/docs-2026-10-26/workspace-provisioning-plan.md §1.3，历史溯源）：零写入，回读比对
 *                 平台实际状态（SKILL.md content_hash + 逐文件 hash），有漂移 → exit 2 列明
 *
 * 退出码：0 PASS / 2 漂移（--check）/ 3 UNKNOWN（缺文件/缺字段/命令失败/回读不符）/ 64 用法错误。
 * stdout 只出 JSON；日志走 stderr。
 *
 * 运行环境：Node ≥ 23.6 直跑（22.6+ 需 --experimental-strip-types）；只用可擦除类型注解；零 npm 依赖。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { runCommand, runJson } from "../../clients/spawn.js";
import { bindEnvironment, multicaPrefix, type MulticaEnvironment } from "../../clients/multica-environment.js";
import { loadRepoContext, validateDeliveryOverlay } from "../../clients/repo-context.js";
import { resolveMulticaRoot } from "../../clients/repo-root.js";
import { repoBasenameFromUrl } from "../../clients/runtime-paths.js";
import { validateContractsBindings, validateSkillReferences } from "./skill-refs.js";
import { parseValidationOverlay } from "../../clients/validation-config.js";
import { POLICY_FILE_NAME } from "../tfs/approval-policy.js";
import {
  assertOverlayAgainstRoleTemplate,
  interpolateTemplate,
  loadRoleTemplate,
  resolveRoleForRun,
  validateAdmissionTag,
  type Role,
  type RoleTemplate,
} from "./role-template.js";

// 根定位见 clients/repo-root.ts（npm pack 全局安装后不能按包内位置回推）。
// 模块级可变绑定由 main() 开头的 initRoots() 填充，helper 函数引用。
let REPO_ROOT = "";
let MONOREPO_ROOT = "";
let SHARED = "";
let SKILLS_ROOT = "";
function initRoots(): void {
  const r = resolveMulticaRoot();
  REPO_ROOT = r.multicaRoot;
  MONOREPO_ROOT = r.monorepoRoot;
  SHARED = join(REPO_ROOT, "workspace-skills", "_shared");
  SKILLS_ROOT = join(REPO_ROOT, "workspace-skills");
}

/** 消费 repo-registry.json 的 Skill（轮次优化重构：17→7 合并后，分析 / 研发 / 交付 / 平台周期四包各渲染同源配置） */
const REPO_REGISTRY_SKILLS = ["analysis", "engineering", "delivery", "platform-sync"];
/** 消费 sync-config.json 的 Skill（同源同内容，渲染目标随清单增长）：
 *  platform-sync 是 TFS 命令族与平台周期的配置源；delivery 供 finalize / pr materialize 的
 *  兄弟文件解析（2026-12-16 技能合并：原 tfs-sync / finalize-delivery / pull-request /
 *  bug-delivery / delivery-flow 五处渲染目标收敛为两个新包，防漏写前科由 sync-config 目标
 *  清单 + 全工作区 --check 兜底）。 */
const PLATFORM_SYNC_SKILL = "platform-sync";
const DELIVERY_SKILL = "delivery";
const SYNC_CONFIG_SKILLS = [PLATFORM_SYNC_SKILL, DELIVERY_SKILL] as const;

/** sync-config 渲染目标技能清单（纯函数）：scope 内命中即渲染，键序固定（字节稳定渲染依赖）。 */
export function syncConfigTargetSkills(scope: ReadonlySet<string>): string[] {
  return SYNC_CONFIG_SKILLS.filter((s) => scope.has(s));
}

interface Overlay extends MulticaEnvironment {
  provisioning_required?: string[];
  workspace_id?: string;
  delivery_squad_id?: string;
  project?: string;
  skills?: Record<string, string>;
  /** D2（bot 自动跑方案 §10-D2）：overlay 级 WIQL 覆盖——字符串（单条 WIQL）或行数组，
   *  覆盖 base 的 tfs.query_command；缺省渲染 base（个人工作区行为零变化）。 */
  tfs_query?: string | string[];
  /** D4（同方案 §10-D4）：service account 身份串（bot 工作区用），渲染进 sync.service_account，
   *  供 reconcile 判定 tfs.assignee 刷新（SA 痕迹可被真人覆盖，人类 owner 不被覆盖）。 */
  service_account?: string;
  /** D11（同方案 §10-D11）：补标名单（AssignedTo 整串/unique name 清单）+ 准入标名。
   *  bot：渲染进 sync-config 顶层 tag_batch 段（tag 派生 admission_tag）；缺省不渲染（名单未配置 = 补标零写入）。
   *  角色模板路径下同一名单还决定 bot 查询范围（tfs_query 模板 {{assignees}} → AssignedTo IN，空名单哨兵零命中）。
   *  human（2026-12-07）：受限形态，只接受显式 tag（禁 assignees）；渲染 tag_batch { tag }，补标范围固定 @me。 */
  tag_batch?: { assignees?: string[]; tag?: string };
  /** D10/D13（同方案 §10-D10/D13）：审批桥关键词/超时与反向镜像作者映射（TFS unique name → 平台 member name/email）。
   *  渲染进 sync 段；缺省不渲染 = 桥/镜像读未配置自动 skipped（零写入语义）。mirror_map 是人工作区物件，bot overlay 不应配置。 */
  approval_keyword?: string;
  approval_timeout_hours?: number;
  approval_mirror_map?: Record<string, string>;
  /** 工作区角色（角色模板方案 §4-D1）：本次同步的模板依据；缺省 = legacy 路径（行为零变化）。
   *  CLI --role 只做断言，不参与模板选择。 */
  role?: Role;
  /** bot 准入标（角色模板方案 §4-D4）：tfs_query 模板插值与 tag_batch.tag 的单一事实源。 */
  admission_tag?: string;
}

function log(msg: string): void { process.stderr.write(msg + "\n"); }

function readJson(path: string, what: string): any {
  if (!existsSync(path)) throw new UnknownError(`${what} 不存在: ${path}`);
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (exc) { throw new UnknownError(`${what} 不是合法 JSON (${path}): ${exc}`); }
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

// --- 渲染 ---

/** D2：overlay.tfs_query 覆盖 base tfs.query_command 的 WIQL 文本（bot 工作区换 tag 查询；缺省返回 base 零变化）。
 *  接受单条字符串或行数组。base.query_command 形态 = 命令前缀 + "--wiql" + WIQL 单参数
 *  （如 ["rondo","query","--wiql","<WIQL>"]）；覆盖只换 WIQL（行数组 join "\n" 成单个 argv 元素），
 *  前缀原样保留；前缀推导不出（无 --wiql 参数位）→ fail-closed 抛错。 */
export function resolveTfsQuery(baseTfs: any, overlayTfsQuery?: string | string[]): any {
  if (overlayTfsQuery === undefined) return baseTfs;
  const lines = Array.isArray(overlayTfsQuery) ? overlayTfsQuery : [overlayTfsQuery];
  if (lines.length === 0 || lines.some((l) => typeof l !== "string" || !l.trim())) {
    throw new UnknownError("overlay.tfs_query 必须是非空字符串或非空字符串数组");
  }
  const baseCmd: unknown[] = Array.isArray(baseTfs?.query_command) ? baseTfs.query_command : [];
  const wi = baseCmd.indexOf("--wiql");
  if (wi <= 0) throw new UnknownError("base tfs.query_command 缺少 --wiql 参数位，无法安全覆盖 WIQL");
  // 单行 join（空格）：reconcile-workitem 以 argv 直传 WIQL，而 Windows 下 `rondo` 解析到
  // npm 的 rondo.cmd shim——cmd.exe 的 %* 无法安全透传含换行的参数（会在首个换行处截断，
  // TFS 报「应为字段名称」）。模板数组只为可读，渲染产物必须是单行。
  return { ...baseTfs, query_command: [...baseCmd.slice(0, wi + 1), lines.map((l) => l.trim()).join(" ")] };
}

interface RenderTarget { skill: string; relPath: string; content: string; }

/** D9 自动批 policy 渲染产物键（"skill/relPath" 形态，renderedContent 比对用）。 */
export const POLICY_RENDER_KEY = `${PLATFORM_SYNC_SKILL}/config/${POLICY_FILE_NAME}`;

/** D9：policy base → platform-sync config 渲染 target（纯函数，单测可直测）。
 *  bot 专属资产：仅 bot 角色模板在场时渲染；human/legacy 路径返回 null（不渲染不推），
 *  平台侧存量由 sync 的 delete reconcile 自动清理。内容逐字节复制 base（含 notes 与格式），
 *  仅做 JSON 合法性校验（非法 → fail-closed 抛错，不产出半个 target）。 */
export function policyRenderTarget(scope: ReadonlySet<string>, template: RoleTemplate | undefined, sharedDir: string): RenderTarget | null {
  if (template?.role !== "bot" || !scope.has(PLATFORM_SYNC_SKILL)) return null;
  const abs = join(sharedDir, "auto-approval-policy.base.json");
  if (!existsSync(abs)) throw new UnknownError(`auto-approval-policy base 不存在: ${abs}`);
  const content = readFileSync(abs, "utf8");
  try { JSON.parse(content); } catch (exc) { throw new UnknownError(`auto-approval-policy base 不是合法 JSON (${abs}): ${exc}`); }
  return { skill: PLATFORM_SYNC_SKILL, relPath: `config/${POLICY_FILE_NAME}`, content };
}

function requiredString(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new UnknownError(`${what} 必须是非空字符串`);
  return value;
}

/** D11 tag_batch 轻校验：assignees 若给必须是非空字符串数组（允许空数组 = 名单待配，渲染出来供人工核对）；
 *  tag 若给必须非空字符串。原样透传，不在这里补默认值（命名裁决在用户侧）。 */
function validateTagBatch(tb: { assignees?: string[]; tag?: string }): { assignees?: string[]; tag?: string } {
  if (tb.assignees !== undefined) {
    if (!Array.isArray(tb.assignees) || tb.assignees.some((a) => typeof a !== "string" || a.trim() === "")) {
      throw new UnknownError("overlay tag_batch.assignees 必须是字符串数组（元素非空）");
    }
  }
  if (tb.tag !== undefined) requiredString(tb.tag, "overlay tag_batch.tag");
  return tb;
}

/** D10/D13：approval 三键轻校验（fail-closed；渲染缺省 = 零写入语义）。 */
function validateApprovalTimeout(v: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new UnknownError("overlay approval_timeout_hours 必须是正数");
  }
  return v;
}
function validateMirrorMap(m: Record<string, string>): Record<string, string> {
  if (typeof m !== "object" || m === null || Array.isArray(m)) {
    throw new UnknownError("overlay approval_mirror_map 必须是对象（TFS unique name → member name/email）");
  }
  for (const [k, v] of Object.entries(m)) {
    if (k.trim() === "" || typeof v !== "string" || v.trim() === "") {
      throw new UnknownError("overlay approval_mirror_map 键值都必须是非空字符串");
    }
  }
  return m;
}

/** repo-context + delivery overlay 的单向投影；仓库身份、路径和 TFS 归属不在 base 双写。
 *  repoContextOverride（v0.7.0 多团队规格根自治）：显式指定其他团队的 repo-context.yaml
 *  文件路径，缺省读 MONOREPO_ROOT 自身。
 *  解析与校验在 clients/repo-context.ts（TS 原生 YAML 解析，方案：
 *  docs/plans/provision仓登记双层收敛方案.md §4.2/Drop 5）；本函数只做投影与渲染组装。 */
export function renderRegistry(base: any, repoContextOverride?: string): { registry: Record<string, Record<string, unknown>>; specRootRepo?: string; rootTargetBranch?: string } {
  const contextPath = repoContextOverride ?? join(MONOREPO_ROOT, "docs", "config", "repo-context.yaml");
  const ctx = loadRepoContext(contextPath);
  const repos = new Map(ctx.repos.map((r) => [r.repoId, r]));
  const delivery = validateDeliveryOverlay(base.delivery, new Set(repos.keys()));
  // M4：validation overlay 写任何渲染目标前全量严格校验，未知 repo/check/字段/预算直接抛错；
  // repo key 必须存在于 repo-context.yaml，只投影进对应 registry[repo].validation。
  const validationOverlay = parseValidationOverlay(base.validation, new Set(repos.keys()));

  // tfs_repo = repo_url 尾段去 .git（TFS git URL 的仓名即 CLI --repo 名）；单事实源在 repo_url，不再双写。
  const tfsRepoFromUrl = (repoId: string, repoUrl: string): string => {
    const tail = repoUrl.trim().replace(/\/+$/, "").split("/").pop() ?? "";
    const name = tail.replace(/\.git$/i, "");
    if (!name) throw new UnknownError(`repo-context ${repoId}.repo_url 无法派生 tfs_repo: ${repoUrl}`);
    return name;
  };

  const registry: Record<string, Record<string, unknown>> = {};
  for (const repoId of [...repos.keys()].sort()) {
    const repo = repos.get(repoId)!;
    const overlay = delivery[repoId] ?? {};
    // v0.7.0：default_target_branch 单一事实源 = repo-context.target_branch；
    // base delivery overlay 降级为回落/应急覆盖层（repo-context 未声明时才生效）。
    const defaultBranch = repo.targetBranch ?? overlay.defaultTargetBranch;
    registry[repoId] = {
      repo_path: repo.repoPath,
      repo_url: repo.repoUrl,
      repo_type: repo.repoType,
      tfs_repo: tfsRepoFromUrl(repoId, repo.repoUrl),
      ...(repo.tfsProject ? { tfs_project: repo.tfsProject } : {}),
      ...(defaultBranch ? { default_target_branch: defaultBranch } : {}),
      ...(validationOverlay[repoId] ? { validation: validationOverlay[repoId] } : {}),
    };
  }
  // 规格根仓 basename → 顶层 spec_root_repo：Run 内 runtime-paths 按它匹配 Run 清单 github_repo
  // 定位根仓检出（registry 表仍只投影业务仓，root 不进表——业务循环消费方按 repo_key 查表）。
  let specRootRepo: string | undefined;
  let rootTargetBranch: string | undefined;
  if (ctx.root) {
    specRootRepo = repoBasenameFromUrl(ctx.root.repoUrl);
    if (!specRootRepo) throw new UnknownError(`repo-context root-workspace repo_url 无法派生规格根仓 basename: ${ctx.root.repoUrl}`);
    // target_branch（v0.6.0）：规格根仓收敛分支；省略时消费方回落 master（方案 D2 行为零变化）。
    rootTargetBranch = ctx.root.targetBranch;
  }
  return { registry, specRootRepo, rootTargetBranch };
}

/** sync-config 渲染组装（纯函数，单测可直测）：base + overlay → merged。
 *  D2 tfs_query 覆盖、D4 service_account、D11 tag_batch 缺省均不渲染对应键（行为零变化）。 */
export function renderSyncConfig(base: any, overlay: Overlay): any {
  return {
    tfs: resolveTfsQuery(base.tfs, overlay.tfs_query),
    multica: {
      cli: base.multica?.cli,
      ...(overlay.multica_profile ? { multica_profile: overlay.multica_profile } : {}),
      ...(overlay.multica_server_url ? { multica_server_url: overlay.multica_server_url } : {}),
      workspace_id: overlay.workspace_id,
      project: overlay.project,
      intake_agent: base.multica?.intake_agent,
      initial_status: base.multica?.initial_status,
      cli_note: base.multica?.cli_note,
    },
    sync: (() => {
      // D4 service_account + D10/D13 approval 三键：缺省一律不渲染（= 消费方 skipped 零写入语义）；
      // 无任何 overlay 键时返回 base.sync 原对象（行为零变化，对象同一性有断言钉死）。
      const extra: Record<string, unknown> = {};
      if (overlay.service_account) extra.service_account = overlay.service_account;
      if (overlay.approval_keyword !== undefined) extra.approval_keyword = requiredString(overlay.approval_keyword, "overlay approval_keyword");
      if (overlay.approval_timeout_hours !== undefined) extra.approval_timeout_hours = validateApprovalTimeout(overlay.approval_timeout_hours);
      if (overlay.approval_mirror_map !== undefined) extra.approval_mirror_map = validateMirrorMap(overlay.approval_mirror_map);
      return Object.keys(extra).length > 0 ? { ...base.sync, ...extra } : base.sync;
    })(),
    // D11：补标段原样透传到顶层（缺段不渲染 = 补标 autopilot 读到未配置，零写入）。
    ...(overlay.tag_batch ? { tag_batch: validateTagBatch(overlay.tag_batch) } : {}),
  };
}

/** D11 补标名单校验（角色模板路径）：只校验 assignees，tag 不从这里取（由 admission_tag 派生）。 */
export function validateTagBatchAssignees(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((a) => typeof a !== "string" || a.trim() === "")) {
    throw new UnknownError("tag_batch.assignees 必须是字符串数组（元素非空）");
  }
  return value.slice();
}

/** 准入标单一事实源（2026-12-07）：base.admission.tag 必填。bot 的 admission_tag 与 human 的
 *  tag_batch.tag 在渲染期都必须与之相等——漂移 → fail-closed，两区永不静默跑错标。 */
function baseAdmissionTag(base: any): string {
  const tag = base?.admission?.tag;
  if (typeof tag !== "string" || tag.trim() === "") {
    throw new UnknownError("sync-config base 缺少 admission.tag（准入标单一事实源）");
  }
  return validateAdmissionTag(tag);
}

/** WIQL 字符串字面量：单引号包裹，内部单引号双写（WIQL 转义规则）。 */
function wiqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** D11 补标名单 → WIQL IN 列表（单引号包裹、逗号分隔，整串或 unique name 皆可，P12 实证）。
 *  空名单渲染为不可能命中的哨兵 `'__none__'`：查询/补标语义一致 = 待配零命中、零写入。 */
export function formatAssigneesForWiql(assignees: readonly string[]): string {
  if (assignees.length === 0) return wiqlLiteral("__none__");
  return assignees.map(wiqlLiteral).join(", ");
}

/** 按角色模板解析生效 WIQL：显式覆盖 > 模板插值 > 回落 base。 */
export function resolveTfsQueryForRole(overlay: Overlay, template: RoleTemplate): string | string[] | undefined {
  if (overlay.tfs_query !== undefined) return overlay.tfs_query;
  if (template.tfs_query_template !== undefined) {
    const admissionTag = validateAdmissionTag(overlay.admission_tag);
    const assignees = formatAssigneesForWiql(validateTagBatchAssignees(overlay.tag_batch?.assignees ?? []));
    return interpolateTemplate(template.tfs_query_template, { admission_tag: admissionTag, assignees });
  }
  return undefined;
}

/** 角色模板路径的 sync-config 渲染（纯函数）：base + 角色模板 + overlay → merged。
 *  与 legacy renderSyncConfig 的差异只有三处：WIQL 可由模板插值、tag_batch.tag 派生、
 *  sync 段可吃模板缺省值；键序保持字节稳定。 */
export function renderSyncConfigWithRole(base: any, template: RoleTemplate, overlay: Overlay): any {
  assertOverlayAgainstRoleTemplate(overlay as unknown as Record<string, unknown>, template);
  const tfsQuery = resolveTfsQueryForRole(overlay, template);
  const defaults = template.sync_defaults ?? {};
  return {
    tfs: resolveTfsQuery(base.tfs, tfsQuery),
    multica: {
      cli: base.multica?.cli,
      ...(overlay.multica_profile ? { multica_profile: overlay.multica_profile } : {}),
      ...(overlay.multica_server_url ? { multica_server_url: overlay.multica_server_url } : {}),
      workspace_id: overlay.workspace_id,
      project: overlay.project,
      intake_agent: base.multica?.intake_agent,
      initial_status: base.multica?.initial_status,
      cli_note: base.multica?.cli_note,
    },
    sync: (() => {
      const extra: Record<string, unknown> = {};
      if (overlay.service_account) extra.service_account = overlay.service_account;
      const keyword = overlay.approval_keyword ?? defaults.approval_keyword;
      if (keyword !== undefined) extra.approval_keyword = requiredString(keyword, "overlay approval_keyword");
      const timeout = overlay.approval_timeout_hours ?? defaults.approval_timeout_hours;
      if (timeout !== undefined) extra.approval_timeout_hours = validateApprovalTimeout(timeout);
      if (overlay.approval_mirror_map !== undefined) extra.approval_mirror_map = validateMirrorMap(overlay.approval_mirror_map);
      return Object.keys(extra).length > 0 ? { ...base.sync, ...extra } : base.sync;
    })(),
    // bot：tag_batch 始终渲染（空名单也出，autopilot 报“待配、零写入”）；tag 派生自 admission_tag，
    // 且必须等于 base admission.tag（单一事实源，漂移 fail-closed）。
    // human（2026-12-07）：仅当 overlay 显式配置 tag_batch 时渲染受限形态 { tag }（无 assignees，
    // 补标范围固定 @me），tag 同样必须等于 base admission.tag。
    ...(template.role === "bot"
      ? {
          tag_batch: {
            assignees: validateTagBatchAssignees(overlay.tag_batch?.assignees ?? []),
            tag: (() => {
              const tag = validateAdmissionTag(overlay.admission_tag);
              const canonical = baseAdmissionTag(base);
              if (tag !== canonical) {
                throw new UnknownError(`bot admission_tag (${tag}) 与 base admission.tag (${canonical}) 不一致（准入标单一事实源）`);
              }
              return tag;
            })(),
          },
        }
      : overlay.tag_batch !== undefined
        ? {
            tag_batch: {
              tag: (() => {
                const tag = validateAdmissionTag((overlay.tag_batch as { tag?: unknown }).tag);
                const canonical = baseAdmissionTag(base);
                if (tag !== canonical) {
                  throw new UnknownError(`human tag_batch.tag (${tag}) 与 base admission.tag (${canonical}) 不一致（准入标单一事实源）`);
                }
                return tag;
              })(),
            },
          }
        : {}),
  };
}

function renderConfigs(overlay: Overlay, scope: Set<string>, repoContextPath?: string, template?: RoleTemplate): RenderTarget[] {
  if (!overlay.workspace_id) throw new UnknownError("overlay 缺少 workspace_id");
  const targets: RenderTarget[] = [];

  const needRegistry = REPO_REGISTRY_SKILLS.some((s) => scope.has(s));
  if (needRegistry) {
    if (!overlay.delivery_squad_id) {
      throw new UnknownError("overlay 缺少 delivery_squad_id（repo-registry 渲染必需； Squad 未建时先只同步其他 Skill）");
    }
    const base = readJson(join(SHARED, "repo-registry.base.json"), "repo-registry base");
    requiredString(base.runtime?.multica_cli, "repo-registry base.runtime.multica_cli");
    const { registry, specRootRepo, rootTargetBranch } = renderRegistry(base, repoContextPath);
    // 显式构造键序，保证渲染产物字节稳定（MG-1 与存量逐字节比对依赖键序）
    // rondo：base 省略时默认 "rondo"（PATH 解析；非标准安装配置绝对路径）。
    // rondo 合并后 tfs_cli / skill_flow 两键退场，统一为 rondo（TFS 调用进程内化）。
    const rondo = typeof base.runtime?.rondo === "string" && base.runtime.rondo.trim()
      ? base.runtime.rondo : "rondo";
    const merged = {
      runtime: {
        multica_cli: base.runtime.multica_cli,
        ...(overlay.multica_profile ? { multica_profile: overlay.multica_profile } : {}),
        ...(overlay.multica_server_url ? { multica_server_url: overlay.multica_server_url } : {}),
        workspace_id: overlay.workspace_id,
        rondo,
        delivery_squad_id: overlay.delivery_squad_id,
      },
      // PR 废弃恢复方案 M1：bot 身份串随 repo-registry 下发——`rondo pr reconcile-status` 的
      // abandoned 分支据此判断是否执行 TFS 三合一（个人工作区缺省 = skipped 零写入）。
      ...(overlay.service_account ? { sync: { service_account: overlay.service_account } } : {}),
      // 机器路径已全部退场：根仓路径运行时解析；registry 是 repo-context + delivery overlay 的渲染投影。
      registry,
      ...(specRootRepo ? { spec_root_repo: specRootRepo } : {}),
      // 规格根仓收敛分支（v0.6.0）：缺省省略 → rondo 消费方回落 master（方案 D2 行为零变化）。
      ...(rootTargetBranch ? { root_target_branch: rootTargetBranch } : {}),
    };
    const content = JSON.stringify(merged, null, 2) + "\n";
    for (const skill of REPO_REGISTRY_SKILLS) {
      if (scope.has(skill)) targets.push({ skill, relPath: "config/repo-registry.json", content });
    }
  }

  const syncConfigSkills = syncConfigTargetSkills(scope);
  if (syncConfigSkills.length > 0) {
    if (!overlay.project) {
      throw new UnknownError("overlay 缺少 project（sync-config 渲染必需；项目未建时先跳过 platform-sync/delivery）");
    }
    const base = readJson(join(SHARED, "sync-config.base.json"), "sync-config base");
    const merged = template ? renderSyncConfigWithRole(base, template, overlay) : renderSyncConfig(base, overlay);
    const content = JSON.stringify(merged, null, 2) + "\n";
    for (const skill of syncConfigSkills) targets.push({ skill, relPath: "config/sync-config.json", content });
  }

  // D9 自动批 policy：bot 角色专属渲染出口（human/legacy 路径 null，见 policyRenderTarget 注释）
  const policyTarget = policyRenderTarget(scope, template, SHARED);
  if (policyTarget) targets.push(policyTarget);
  return targets;
}

/** 仓内 Skill 清单：workspace-skills/ 下排除 _shared 的目录；SKILL.md = content，其余文件全量 = skill files */
function listSkillFiles(skill: string): string[] {
  const dir = join(SKILLS_ROOT, skill);
  if (!existsSync(dir)) throw new UnknownError(`Skill 目录不存在: ${dir}`);
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.filter((p) => p !== "SKILL.md");
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { out[key] = next; i++; }
      else out[key] = true;
    }
  }
  return out;
}

function main(rawArgs: string[]): number {
  const args = parseArgs(rawArgs);
  if (typeof args.workspace !== "string" || !args.workspace) {
    process.stderr.write(
      "用法: rondo workspace sync --workspace <name> [--skill <name>] [--local-only] [--profile <name>] [--dry-run] [--check] [--role bot|human] [--repo-context <repo-context.yaml 路径>]\n",
    );
    return 64;
  }
  const localOnly = args["local-only"] === true;
  const dryRun = args["dry-run"] === true;
  // --repo-context（v0.7.0 多团队规格根自治）：显式指定 repo-context.yaml 文件
  //（如 BI monorepo 的 docs/config/repo-context.yaml）；缺省读本仓自身。
  let repoContextPath: string | undefined;
  if (typeof args["repo-context"] === "string") {
    repoContextPath = resolve(args["repo-context"]);
    if (!existsSync(repoContextPath)) {
      process.stderr.write(`--repo-context 文件不存在: ${repoContextPath}\n`);
      return 64;
    }
  }
  // --profile：multica 配置 profile（云端/97 等多环境，自带 server_url+token）；缺省走 CLI 默认 profile
  let MC: string[] = [];
  const checkMode = args.check === true;
  const noWrite = dryRun || checkMode;

  try {
    initRoots();
    const overlayPath = join(SHARED, "workspaces", `${args.workspace}.json`);
    const overlay = readJson(overlayPath, `工作区 overlay ${args.workspace}`) as Overlay;

    // 角色模板（方案 §4-D1）：overlay.role 选模板，--role 仅断言；无 role 且无 bot 键 = legacy human 路径。
    const cliRole = args.role === undefined ? undefined : typeof args.role === "string" ? args.role : "";
    const role = resolveRoleForRun(overlay as unknown as Record<string, unknown>, cliRole, `工作区 ${args.workspace}`);
    const roleTemplate = role ? loadRoleTemplate(SHARED, role) : undefined;

    if (overlay.provisioning_required?.length) {
      throw new UnknownError(`工作区需先 provision 补齐 Skills: ${overlay.provisioning_required.join(", ")}`);
    }
    if ((args.profile !== undefined || process.env.RONDO_MULTICA_PROFILE) && !overlay.multica_server_url) {
      throw new UnknownError("overlay 尚未绑定环境；请先用指定 profile 执行 workspace provision");
    }
    // 离线渲染保持零平台调用；显式 profile 必须先由 provision 绑定，避免产生跨环境配置。
    if (localOnly || dryRun) {
      if (args.profile !== undefined && args.profile !== overlay.multica_profile) {
        throw new UnknownError("离线同步的 profile 未绑定；请先为该环境执行 workspace provision");
      }
    } else {
      Object.assign(overlay, bindEnvironment(overlay, args.profile, prefix => {
        const cp = runCommand([...prefix, "config", "show"]);
        if (cp.status !== 0) throw new UnknownError("multica config show 失败");
        return process.env.MULTICA_SERVER_URL || /^server_url:\s*(\S+)$/m.exec(cp.stdout)?.[1] || "";
      }));
    }
    MC = multicaPrefix({ multica_cli: "multica", ...overlay });
    // 全量同步前发现旧 overlay 缺少受管 Skills 时停止；不能静默发布不完整的 Analyst。
    const manifestPath = join(SHARED, "provisioning.json");
    const manifest = existsSync(manifestPath) ? readJson(manifestPath, "provisioning manifest") : undefined;
    if (args.skill === undefined && manifest) {
      const managed = manifest.managed_skills as string[];
      const missing = managed.filter(name => !overlay.skills?.[name]);
      if (missing.length) throw new UnknownError(`overlay 缺少受管 Skills: ${missing.join(", ")}；先运行 workspace provision`);
    }

    // 范围：overlay.skills 已登记的 Skill；--skill 进一步收窄
    const registered = Object.keys(overlay.skills ?? {});
    let scope = registered;
    if (typeof args.skill === "string") {
      if (!registered.includes(args.skill)) {
        throw new UnknownError(`Skill ${args.skill} 未在 overlay ${args.workspace} 的 skills 映射登记`);
      }
      scope = [args.skill];
    }
    const scopeSet = new Set(scope);

    if (!localOnly) {
      // M6 发布前闸（F6 防复发）：references 引用完整性——包内引用必须包内存在，
      // 跨包引用必须在 skillsRoot 存在；--dry-run 只报告不阻断，正式同步/检测列全量后阻断，local-only 保持仅渲染
      const refProblems = scope.flatMap((s) => validateSkillReferences(SKILLS_ROOT, s));
      if (refProblems.length > 0) {
        const report = refProblems.map((p) => `  ${p.skill}/${p.file} -> ${p.ref}（${p.kind}）`).join("\n");
        if (dryRun) log(`references 引用问题 ${refProblems.length} 处（dry-run 仅报告）:\n${report}`);
        else throw new UnknownError(`Skill references 引用缺页 ${refProblems.length} 处，阻断发布：\n${report}`);
      }
      // 契约集中防漂移（轮次优化重构 §7.3#6）：contracts 指针目标必须存在，且绑定该包的 Agent 必须绑定 contracts
      if (manifest) {
        const agents = Array.isArray(manifest.agents) ? manifest.agents : [];
        const contractProblems = validateContractsBindings(SKILLS_ROOT, agents, scope);
        if (contractProblems.length > 0) {
          const report = contractProblems
            .map((p) => p.kind === "missing_contract"
              ? `  ${p.skill}/${p.file} -> ${p.ref}（契约文件缺失）`
              : `  Agent ${p.agent} 绑定 ${p.skill} 但未绑定 contracts（指针 ${p.skill}/${p.file} -> ${p.ref}）`)
            .join("\n");
          if (dryRun) log(`契约指针/绑定问题 ${contractProblems.length} 处（dry-run 仅报告）:\n${report}`);
          else throw new UnknownError(`契约指针/绑定问题 ${contractProblems.length} 处，阻断发布：\n${report}`);
        }
      }
    }

    // --- 渲染 ---
    const rendered = renderConfigs(overlay, scopeSet, repoContextPath, roleTemplate);
    const renderedPaths: string[] = [];
    const renderedContent = new Map<string, string>(); // "skill/relPath" → 渲染内容（--check 比对用）
    const changes: Array<{ target: RenderTarget; abs: string; old: Buffer | null }> = [];
    for (const t of rendered) {
      const abs = join(SKILLS_ROOT, t.skill, t.relPath);
      renderedPaths.push(`${t.skill}/${t.relPath}`);
      renderedContent.set(`${t.skill}/${t.relPath}`, t.content);
      const old = existsSync(abs) ? readFileSync(abs) : null;
      if (old?.toString("utf8") === t.content) {
        log(`渲染 ${t.skill}/${t.relPath}: 无变化`);
        continue;
      }
      changes.push({ target: t, abs, old });
      if (noWrite) {
        log(`渲染 ${t.skill}/${t.relPath}: DIFF（旧 ${old === null ? "<不存在>" : old.length + " bytes"} → 新 ${Buffer.byteLength(t.content)} bytes）`);
      }
    }
    if (!noWrite && changes.length > 0) {
      const tempPaths: string[] = [];
      const committed: Array<{ abs: string; old: Buffer | null }> = [];
      try {
        // 先完成全部临时文件写入，再同目录原子替换；失败时恢复已替换文件，避免半套配置。
        changes.forEach((change, index) => {
          mkdirSync(dirname(change.abs), { recursive: true });
          const temp = `${change.abs}.sync-${process.pid}-${index}.tmp`;
          tempPaths.push(temp);
          writeFileSync(temp, change.target.content, "utf8");
        });
        changes.forEach((change, index) => {
          renameSync(tempPaths[index], change.abs);
          committed.push({ abs: change.abs, old: change.old });
          log(`渲染 ${change.target.skill}/${change.target.relPath}: 已写入（${change.target.content.length} chars）`);
        });
      } catch (exc) {
        const rollbackErrors: string[] = [];
        for (const temp of tempPaths) {
          try { rmSync(temp, { force: true }); } catch (rollback) { rollbackErrors.push(String(rollback)); }
        }
        for (const change of committed.reverse()) {
          try {
            if (change.old === null) rmSync(change.abs, { force: true });
            else writeFileSync(change.abs, change.old);
          } catch (rollback) { rollbackErrors.push(String(rollback)); }
        }
        throw new UnknownError(`本地渲染写入失败，已执行回滚: ${exc}${rollbackErrors.length ? `；回滚异常: ${rollbackErrors.join("；")}` : ""}`);
      }
    }

    // D9：human/legacy 路径下清理 policy 渲染残留（bot sync 曾写盘的渲染产物）。
    // 本路径不渲染它，残留若被下方 walk 捡到会误推人工作区；check/dry-run（noWrite）不动盘，
    // 由 walk 排除兜底（见 localByPath 构建处注释）。
    if (!noWrite && !renderedContent.has(POLICY_RENDER_KEY)) {
      const stale = join(SKILLS_ROOT, PLATFORM_SYNC_SKILL, "config", POLICY_FILE_NAME);
      if (existsSync(stale)) {
        rmSync(stale, { force: true });
        log(`渲染 ${POLICY_RENDER_KEY}: 本路径（human/legacy）不渲染，已清理本地残留渲染产物`);
      }
    }

    const skippedUnregistered = readdirSync(SKILLS_ROOT)
      .filter((d) => d !== "_shared" && statSync(join(SKILLS_ROOT, d)).isDirectory())
      .filter((d) => !registered.includes(d));

    if (localOnly || dryRun) {
      process.stdout.write(JSON.stringify({
        result: "PASS",
        workspace: args.workspace,
        mode: localOnly ? "local-only" : "dry-run",
        rendered: renderedPaths,
        skipped_unregistered: skippedUnregistered,
      }, null, 2) + "\n");
      return 0;
    }

    // --- 平台同步 / 检测 ---
    // 显式 workspace 纪律（红线 2）：skill 各子命令按 CLI 默认工作区解析，跨工作区必须显式带 --workspace-id
    const WS = ["--workspace-id", overlay.workspace_id as string];


    const synced: string[] = [];
    const deletedRemote: string[] = [];
    const mismatches: string[] = [];
    const drifts: string[] = [];
    const unchangedFiles: string[] = [];
    for (const skill of scope) {
      const skillId = (overlay.skills as Record<string, string>)[skill];
      const skillDir = join(SKILLS_ROOT, skill);
      const skillMd = join(skillDir, "SKILL.md");
      if (!existsSync(skillMd)) throw new UnknownError(`Skill ${skill} 缺 SKILL.md`);
      const skillMdHash = sha256(readFileSync(skillMd));

      // 本地事实集：仓内文件 + 渲染产物覆盖（--check 时渲染产物可能未写盘，以内存内容为准）
      const localByPath = new Map<string, { abs: string; hash: string; size: number }>();
      for (const rel of listSkillFiles(skill)) {
        // D9：bot 专属 policy 渲染产物——本次未渲染（human/legacy 路径，或 check/dry-run 未写盘的
        // 残留）一律排除出本地事实集；平台侧存量由下方 delete reconcile 自动清理。
        if (`${skill}/${rel}` === POLICY_RENDER_KEY && !renderedContent.has(POLICY_RENDER_KEY)) continue;
        const abs = join(skillDir, rel);
        const buf = readFileSync(abs);
        localByPath.set(rel, { abs, hash: sha256(buf), size: buf.length });
      }
      for (const [key, content] of renderedContent) {
        if (!key.startsWith(skill + "/")) continue;
        const rel = key.slice(skill.length + 1);
        const buf = Buffer.from(content, "utf8");
        localByPath.set(rel, { abs: join(skillDir, rel), hash: sha256(buf), size: buf.length });
      }

      // 回读平台实际状态（回读式 diff 的唯一比对依据；SKILL.md 经 skill get 的 content_hash 比对）
      const getOut = runJson([...MC, "skill", "get", skillId, ...WS, "--output", "json"], `skill get ${skill}`, undefined, { transient: true }) as Record<string, any>;
      const preListOut = runJson([...MC, "skill", "files", "list", skillId, ...WS, "--output", "json"], `files list ${skill}`, undefined, { transient: true }) as any;
      const preRemote = (Array.isArray(preListOut) ? preListOut : preListOut.files ?? []) as Array<Record<string, any>>;
      const preByPath = new Map(preRemote.map((rf) => [rf.path, rf]));

      if (checkMode) {
        if (typeof getOut.content_hash === "string" && getOut.content_hash !== skillMdHash) {
          drifts.push(`${skill}/SKILL.md: 内容不符（平台 ${getOut.content_hash.slice(0, 12)}… != 仓内 ${skillMdHash.slice(0, 12)}…）`);
        }
        for (const [rel, f] of localByPath) {
          const rf = preByPath.get(rel);
          if (!rf) drifts.push(`${skill}/${rel}: 平台缺失（待 upsert）`);
          else if (typeof rf.content_hash === "string" && rf.content_hash !== f.hash) {
            drifts.push(`${skill}/${rel}: 内容不符（平台 ${rf.content_hash.slice(0, 12)}… != 仓内 ${f.hash.slice(0, 12)}…）`);
          }
        }
        for (const rf of preRemote) if (!localByPath.has(rf.path)) drifts.push(`${skill}/${rf.path}: 平台多余（待 delete）`);
        continue;
      }

      // hash 预比对：未变化跳过（provisioning 方案 §1.3；语义不变，末尾回读校验保留）
      if (typeof getOut.content_hash === "string" && getOut.content_hash === skillMdHash) {
        log(`${skill}/SKILL.md: 未变化，跳过 update`);
        unchangedFiles.push(`${skill}/SKILL.md`);
      } else {
        runJson([...MC, "skill", "update", skillId, ...WS, "--content-file", skillMd, "--output", "json"], `skill update ${skill}`);
      }
      for (const [rel, f] of localByPath) {
        const rf = preByPath.get(rel);
        if (rf && typeof rf.content_hash === "string" && rf.content_hash === f.hash) {
          log(`${skill}/${rel}: 未变化，跳过 upsert`);
          unchangedFiles.push(`${skill}/${rel}`);
          continue;
        }
        runJson(
          [...MC, "skill", "files", "upsert", skillId, ...WS, "--path", rel, "--content-file", f.abs, "--output", "json"],
          `files upsert ${skill}/${rel}`,
        );
      }

      // reconcile + 回读校验（post list：以上写入后的平台实际状态）
      const listOut = runJson([...MC, "skill", "files", "list", skillId, ...WS, "--output", "json"], `files list ${skill}`, undefined, { transient: true }) as any;
      const remoteFiles = (Array.isArray(listOut) ? listOut : listOut.files ?? []) as Array<Record<string, any>>;
      for (const rf of remoteFiles) {
        const local = localByPath.get(rf.path);
        if (!local) {
          // files delete 无 --output flag（0.6.1 实测），按退出码判定
          const del = runCommand([...MC, "skill", "files", "delete", skillId, ...WS, rf.id]);
          if (del.status !== 0) {
            throw new UnknownError(`files delete ${skill}/${rf.path} 命令失败 rc=${del.status}: ${del.stderr.trim() || del.stdout.trim()}`);
          }
          deletedRemote.push(`${skill}/${rf.path}`);
        } else if (typeof rf.content_hash === "string" && rf.content_hash !== local.hash) {
          mismatches.push(`${skill}/${rf.path}: content_hash 不符（remote ${rf.content_hash.slice(0, 12)}… != local ${local.hash.slice(0, 12)}…）`);
        } else if (typeof rf.size === "number" && rf.size !== local.size) {
          mismatches.push(`${skill}/${rf.path}: size 不符（remote ${rf.size} != local ${local.size}）`);
        }
      }
      synced.push(skill);
    }

    if (checkMode) {
      process.stdout.write(JSON.stringify({
        result: drifts.length > 0 ? "DRIFT" : "PASS",
        workspace: args.workspace,
        mode: "check",
        checked: scope,
        drifts,
        skipped_unregistered: skippedUnregistered,
      }, null, 2) + "\n");
      return drifts.length > 0 ? 2 : 0;
    }

    if (mismatches.length > 0) {
      process.stdout.write(JSON.stringify({
        result: "UNKNOWN",
        reason: "回读校验不符（如实列明；修复后重跑本脚本幂等）",
        workspace: args.workspace,
        synced,
        deleted_remote: deletedRemote,
        mismatches,
        skipped_unregistered: skippedUnregistered,
      }, null, 2) + "\n");
      return 3;
    }
    process.stdout.write(JSON.stringify({
      result: "PASS",
      workspace: args.workspace,
      rendered: renderedPaths,
      synced,
      deleted_remote: deletedRemote,
      unchanged_files: unchangedFiles.length,
      skipped_unregistered: skippedUnregistered,
    }, null, 2) + "\n");
    return 0;
  } catch (exc) {
    if (exc instanceof UnknownError) {
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }, null, 2) + "\n");
      log(`UNKNOWN: ${exc.message}`);
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=workspace；参数解析沿用原脚本实现以保证契约逐字节等价。 */
export function registerWorkspaceSync(group: Command): void {
  group
    .command("sync")
    .description("Skill 资产渲染 + 平台同步")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
