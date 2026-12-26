/**
 * role-template.ts — 工作区角色模板（bot / human）加载与校验。
 *
 * 方案：docs/plans/工作区角色模板与策略命令落地方案.md §6 / §8 / §9。
 *
 * 角色模板只承载"角色形状与不变量"（查询模板、require/forbid、派生规则、缺省值），
 * 绝不承载实例绑定键（workspace_id / project / skills …）——出现即加载失败，杜绝复制串区。
 *
 * 选模板的依据是 overlay.role 这个工作区事实；CLI 的 --role 只做断言（resolveRoleForRun）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UnknownError } from "../../cli/errors.js";

export type Role = "bot" | "human";

const ROLES: readonly Role[] = ["bot", "human"];

/** 允许出现在角色模板顶层的最小键集；未知键一律拒绝（防拼写错误静默失效）。 */
const TEMPLATE_KEYS = new Set([
  "schema_version",
  "role",
  "tfs_query_template",
  "require",
  "forbid",
  "tag_batch_tag_from",
  "sync_defaults",
  "notes",
]);

/** 实例绑定键：模板出现即报错（这些值每工作区不同，必须留在 overlay）。 */
const BINDING_KEYS = new Set([
  "workspace_id",
  "project",
  "skills",
  "delivery_squad_id",
  "multica_profile",
  "multica_server_url",
  "agent_env",
  "agent_env_keys",
  "provisioning_required",
  "delivery",
  "runtime",
  "registry",
]);

/** bot 专属 overlay 键：无 role 时出现 → 视为配置不完整，要求先 policy set。 */
const BOT_ONLY_KEYS = ["service_account", "admission_tag", "tag_batch"] as const;

/** 模板占位符白名单（准入标 + 补标名单渲染后的 WIQL IN 列表）。 */
const PLACEHOLDER_KEYS = new Set(["admission_tag", "assignees"]);

const SCHEMA_VERSION = 1;

export interface RoleTemplate {
  schema_version: number;
  role: Role;
  tfs_query_template?: string[];
  require?: string[];
  forbid?: string[];
  tag_batch_tag_from?: "admission_tag";
  sync_defaults?: { approval_keyword?: string; approval_timeout_hours?: number };
  notes?: string;
}

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function roleTemplatePath(sharedDir: string, role: Role): string {
  return join(sharedDir, "templates", "roles", `${role}.json`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new UnknownError(`${what} 必须是非空字符串`);
  return value.trim();
}

/** TFS 标记值校验：非空、不含标记分隔符 `;` / `,`（标记本身不能携带这两个字符）。 */
export function validateAdmissionTag(value: unknown): string {
  const tag = nonEmptyString(value, "admission_tag");
  if (tag.includes(";") || tag.includes(",")) {
    throw new UnknownError(`admission_tag 不能包含 ';' 或 ','（TFS 标记分隔符）: ${JSON.stringify(tag)}`);
  }
  return tag;
}

function stringArray(value: unknown, what: string, allowEmpty = false): string[] {
  if (!Array.isArray(value)) throw new UnknownError(`${what} 必须是字符串数组`);
  if (!allowEmpty && value.length === 0) throw new UnknownError(`${what} 不能为空数组`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") throw new UnknownError(`${what} 的元素必须是非空字符串`);
    out.push(item);
  }
  return out;
}

/** 未知占位符拒绝：渲染期插错变量会生成语义错误的 WIQL，必须在加载期拦住。 */
function validatePlaceholders(lines: readonly string[], what: string): void {
  for (const line of lines) {
    for (const m of line.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
      if (!PLACEHOLDER_KEYS.has(m[1])) throw new UnknownError(`${what} 含未知占位符 {{${m[1]}}}（仅支持 ${[...PLACEHOLDER_KEYS].join(" / ")}）`);
    }
    if (line.includes("{{") && !/\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/.test(line)) {
      throw new UnknownError(`${what} 含无法解析的占位符: ${JSON.stringify(line)}`);
    }
  }
}

/** 模板纯校验（单测入口；不读文件）。 */
export function validateRoleTemplate(raw: unknown, expectedRole: Role): RoleTemplate {
  if (!isPlainObject(raw)) throw new UnknownError(`角色模板 ${expectedRole} 必须是 JSON 对象`);
  for (const key of Object.keys(raw)) {
    if (BINDING_KEYS.has(key)) throw new UnknownError(`角色模板 ${expectedRole} 不得包含实例绑定键: ${key}`);
    if (!TEMPLATE_KEYS.has(key)) throw new UnknownError(`角色模板 ${expectedRole} 含未知键: ${key}`);
  }
  if (raw.schema_version !== SCHEMA_VERSION) {
    throw new UnknownError(`角色模板 ${expectedRole} 的 schema_version 必须是 ${SCHEMA_VERSION}（收到: ${JSON.stringify(raw.schema_version)}）`);
  }
  if (raw.role !== expectedRole) {
    throw new UnknownError(`角色模板 ${expectedRole} 的 role 字段不一致（收到: ${JSON.stringify(raw.role)}）`);
  }

  const tpl: RoleTemplate = { schema_version: SCHEMA_VERSION, role: expectedRole };

  if (raw.tfs_query_template !== undefined) {
    if (expectedRole !== "bot") throw new UnknownError(`角色模板 ${expectedRole} 不允许 tfs_query_template（仅 bot）`);
    tpl.tfs_query_template = stringArray(raw.tfs_query_template, `角色模板 ${expectedRole} 的 tfs_query_template`);
    validatePlaceholders(tpl.tfs_query_template, `角色模板 ${expectedRole} 的 tfs_query_template`);
  }

  if (raw.require !== undefined) {
    tpl.require = stringArray(raw.require, `角色模板 ${expectedRole} 的 require`, true);
  }
  if (raw.forbid !== undefined) {
    tpl.forbid = stringArray(raw.forbid, `角色模板 ${expectedRole} 的 forbid`, true);
  }
  const requireSet = new Set(tpl.require ?? []);
  const overlap = (tpl.forbid ?? []).filter((k) => requireSet.has(k));
  if (overlap.length > 0) {
    throw new UnknownError(`角色模板 ${expectedRole} 的 require 与 forbid 重叠: ${overlap.join(", ")}`);
  }

  if (raw.tag_batch_tag_from !== undefined) {
    if (raw.tag_batch_tag_from !== "admission_tag") {
      throw new UnknownError(`角色模板 ${expectedRole} 的 tag_batch_tag_from 只允许 "admission_tag"`);
    }
    if (expectedRole !== "bot") throw new UnknownError(`角色模板 ${expectedRole} 不允许 tag_batch_tag_from（仅 bot）`);
    tpl.tag_batch_tag_from = "admission_tag";
  }

  if (raw.sync_defaults !== undefined) {
    if (!isPlainObject(raw.sync_defaults)) throw new UnknownError(`角色模板 ${expectedRole} 的 sync_defaults 必须是对象`);
    for (const key of Object.keys(raw.sync_defaults)) {
      if (key !== "approval_keyword" && key !== "approval_timeout_hours") {
        throw new UnknownError(`角色模板 ${expectedRole} 的 sync_defaults 含未知键: ${key}`);
      }
    }
    const defaults: NonNullable<RoleTemplate["sync_defaults"]> = {};
    if (raw.sync_defaults.approval_keyword !== undefined) {
      defaults.approval_keyword = nonEmptyString(raw.sync_defaults.approval_keyword, `角色模板 ${expectedRole} 的 sync_defaults.approval_keyword`);
    }
    if (raw.sync_defaults.approval_timeout_hours !== undefined) {
      const v = raw.sync_defaults.approval_timeout_hours;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        throw new UnknownError(`角色模板 ${expectedRole} 的 sync_defaults.approval_timeout_hours 必须是正数`);
      }
      defaults.approval_timeout_hours = v;
    }
    if (Object.keys(defaults).length > 0) tpl.sync_defaults = defaults;
  }

  if (raw.notes !== undefined) {
    if (typeof raw.notes !== "string") throw new UnknownError(`角色模板 ${expectedRole} 的 notes 必须是字符串`);
    tpl.notes = raw.notes;
  }

  return tpl;
}

/** 从 _shared 目录加载角色模板；文件缺失/非法 JSON/校验失败一律 UnknownError。 */
export function loadRoleTemplate(sharedDir: string, role: Role): RoleTemplate {
  const path = roleTemplatePath(sharedDir, role);
  if (!existsSync(path)) throw new UnknownError(`角色模板不存在: ${path}（请确认 _shared/templates/roles/${role}.json）`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (exc) {
    throw new UnknownError(`角色模板不是合法 JSON (${path}): ${exc}`);
  }
  return validateRoleTemplate(raw, role);
}

/** 占位符插值：仅替换白名单键；值为空或残留占位符 → fail-closed。 */
export function interpolateTemplate(lines: readonly string[], vars: Record<string, string>): string[] {
  return lines.map((line) => {
    let out = line;
    for (const [key, value] of Object.entries(vars)) {
      if (typeof value !== "string" || value.trim() === "") {
        throw new UnknownError(`模板占位符 ${key} 的值为空，无法渲染`);
      }
      out = out.replaceAll(`{{${key}}}`, value);
    }
    if (/\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/.test(out)) {
      throw new UnknownError(`模板残留未解析占位符: ${JSON.stringify(out)}`);
    }
    return out;
  });
}

export function hasBotOnlyKeys(overlay: Record<string, unknown>): boolean {
  return BOT_ONLY_KEYS.some((key) => overlay[key] !== undefined);
}

/** 取 overlay 的“点路径”值（require/forbid 支持 tag_batch.assignees 形态）。 */
function overlayValue(overlay: Record<string, unknown>, key: string): unknown {
  const parts = key.split(".");
  let cur: unknown = overlay;
  for (const part of parts) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** 按模板 require/forbid 校验 overlay；任何违反 → UnknownError（调用方映射 exit 3）。 */
export function assertOverlayAgainstRoleTemplate(overlay: Record<string, unknown>, template: RoleTemplate): void {
  if (overlay.role !== template.role) {
    throw new UnknownError(`overlay.role (${JSON.stringify(overlay.role)}) 与角色模板 ${template.role} 不一致`);
  }
  for (const key of template.forbid ?? []) {
    if (overlayValue(overlay, key) !== undefined) {
      throw new UnknownError(`${template.role} 工作区禁止配置 ${key}（角色模板 forbid）`);
    }
  }
  for (const key of template.require ?? []) {
    const value = overlayValue(overlay, key);
    if (value === undefined) throw new UnknownError(`${template.role} 工作区缺少必需配置 ${key}（先执行 rondo workspace policy set）`);
    if (key === "service_account") nonEmptyString(value, "service_account");
    if (key === "admission_tag") validateAdmissionTag(value);
    if (key === "tag_batch.assignees") {
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
        throw new UnknownError("tag_batch.assignees 必须是字符串数组（元素非空）");
      }
    }
  }
  if (overlay.admission_tag !== undefined) validateAdmissionTag(overlay.admission_tag);
  // human 受限 tag_batch（2026-12-07）：仅支持显式 tag 形态——无 assignees（补标范围固定 @me），
  // 且 tag 形状与准入标同规（非空、不含 ';'/','）。bot 形态不在此校验（tag 派生、名单另行校验）。
  if (template.role === "human" && overlay.tag_batch !== undefined) {
    const tb = overlay.tag_batch;
    if (!isPlainObject(tb)) throw new UnknownError("human 工作区的 tag_batch 必须是对象（仅支持 tag 键）");
    const extra = Object.keys(tb).filter((k) => k !== "tag");
    if (extra.length > 0) {
      throw new UnknownError(`human 工作区的 tag_batch 仅支持 tag，禁止: ${extra.join(", ")}（补标范围固定 @me）`);
    }
    const tag = tb.tag;
    if (typeof tag !== "string" || tag.trim() === "") throw new UnknownError("human 工作区的 tag_batch.tag 必须是非空字符串");
    if (tag.includes(";") || tag.includes(",")) {
      throw new UnknownError(`human 工作区的 tag_batch.tag 不能包含 ';' 或 ','（TFS 标记分隔符）: ${JSON.stringify(tag)}`);
    }
  }
}

/**
 * 选择本次运行的角色：overlay.role 是唯一事实；--role 仅断言。
 * - overlay 有 role：与 CLI 不一致 → 失败；
 * - overlay 无 role：CLI 给了 → 要求先 policy set（不代写）；含 bot 专属键 → 同样要求先 policy set；
 * - 其余 → undefined（legacy human 路径，行为零变化）。
 */
export function resolveRoleForRun(
  overlay: Record<string, unknown>,
  cliRole: string | undefined,
  context = "workspace",
): Role | undefined {
  if (cliRole !== undefined && !isRole(cliRole)) {
    throw new UnknownError(`--role 只接受 bot | human（收到: ${JSON.stringify(cliRole)}）`);
  }
  const overlayRole = overlay.role;
  if (overlayRole !== undefined && !isRole(overlayRole)) {
    throw new UnknownError(`${context} overlay.role 非法: ${JSON.stringify(overlayRole)}（只接受 bot | human）`);
  }
  if (isRole(overlayRole)) {
    if (cliRole !== undefined && cliRole !== overlayRole) {
      throw new UnknownError(`role 断言失败：overlay.role=${overlayRole}，--role=${cliRole}`);
    }
    return overlayRole;
  }
  if (cliRole !== undefined) {
    throw new UnknownError(`${context} overlay 未记录 role；请先执行 rondo workspace policy set --workspace <name> --role ${cliRole}（policy 是唯一 role 写入者）`);
  }
  if (hasBotOnlyKeys(overlay)) {
    throw new UnknownError(`${context} overlay 含 bot 专属键（service_account/admission_tag/tag_batch）但未记录 role；请先执行 rondo workspace policy set --workspace <name> --role bot ...`);
  }
  return undefined;
}
