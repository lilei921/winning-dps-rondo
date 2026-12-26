/**
 * policy.ts — 工作区策略命令（角色模板方案 §7）：overlay 中“策略键”的唯一写入者。
 *
 *   rondo workspace policy get    --workspace <name> [--json] [--effective]
 *   rondo workspace policy set    --workspace <name> [参数...] [--dry-run]
 *   rondo workspace policy unset  --workspace <name> --key <key>
 *
 * 职责边界：
 *   - 只写策略键（role / service_account / admission_tag / tag_batch.assignees /
 *     approval_* / tfs_query）；绑定键（workspace_id / project / skills / squad …）归 provision 独占。
 *   - tag_batch.tag 不落盘：由 admission_tag 在渲染期派生（方案 §4-D4）。
 *   - tfs_query 只接受文件输入（--tfs-query-file），不接受命令行多行 SQL。
 *
 * 退出码：0 成功 / 3 校验或状态冲突（UNKNOWN）/ 64 用法错误。
 * stdout 只出 JSON；日志走 stderr。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { resolveMulticaRoot } from "../../clients/repo-root.js";
import {
  assertOverlayAgainstRoleTemplate,
  isRole,
  loadRoleTemplate,
  validateAdmissionTag,
  type Role,
  type RoleTemplate,
} from "./role-template.js";

const POLICY_KEYS = [
  "role",
  "service_account",
  "admission_tag",
  "tag_batch",
  "approval_mirror_map",
  "approval_keyword",
  "approval_timeout_hours",
  "tfs_query",
] as const;

const UNSET_KEYS = new Set([
  "role",
  "service_account",
  "admission_tag",
  "tag_batch",
  "tag_batch.assignees",
  "tfs_query",
  "approval_mirror_map",
  "approval_keyword",
  "approval_timeout_hours",
]);

class UsageError extends Error {}

type Overlay = Record<string, unknown>;

export interface PolicyChange {
  key: string;
  op: "set" | "unset";
  value?: unknown;
}

export interface PolicySetInput {
  role?: string;
  serviceAccount?: string;
  admissionTag?: string;
  members?: Array<{ key: string; value: string }>;
  unsetMembers?: string[];
  addAssignees?: string[];
  removeAssignees?: string[];
  assignees?: string[]; // --tag-batch-assignees-file 的整表替换结果
  /** human 受限补标：显式 tag（bot 的 tag 由 admission_tag 派生，不收此键）。 */
  tagBatchTag?: string;
  tfsQueryLines?: string[];
  clearTfsQuery?: boolean;
  approvalKeyword?: string;
  approvalTimeoutHours?: number;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function nonEmpty(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new UnknownError(`${what} 必须是非空字符串`);
  return value.trim();
}

/** 经办人身份归一：`Name <DOMAIN\user>` 或裸 unique name → 小写尾段（用于去重/按名单删除）。 */
export function assigneeIdentity(entry: string): string {
  const m = entry.match(/<([^<>]+)>/);
  let v = m ? m[1] : entry;
  v = v.split("\\").pop() ?? v;
  return v.trim().toLowerCase();
}

function validateAssignees(value: unknown, what: string): string[] {
  if (!Array.isArray(value)) throw new UnknownError(`${what} 必须是字符串数组`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") throw new UnknownError(`${what} 的元素必须是非空字符串`);
    out.push(item.trim());
  }
  return out;
}

function parseMember(raw: string): { key: string; value: string } {
  const i = raw.indexOf("=");
  if (i <= 0 || i === raw.length - 1) throw new UsageError(`--member 需为 <tfsUnique>=<memberName|email>（收到: ${raw}）`);
  const key = raw.slice(0, i).trim().toLowerCase();
  const value = raw.slice(i + 1).trim();
  if (!key || !value) throw new UsageError(`--member 的键值都必须非空（收到: ${raw}）`);
  return { key, value };
}

/** 策略写入主逻辑（纯函数）：patch 合并 + 角色不变量校验。 */
export function applyPolicySet(current: Overlay, input: PolicySetInput): { next: Overlay; changes: PolicyChange[] } {
  const changes: PolicyChange[] = [];
  const out: Overlay = clone(current);

  const targetRole = (input.role ?? (typeof out.role === "string" ? out.role : undefined)) as string | undefined;
  if (targetRole !== undefined && !isRole(targetRole)) {
    throw new UnknownError(`--role 只接受 bot | human（收到: ${JSON.stringify(targetRole)}）`);
  }
  if (targetRole === undefined) {
    throw new UnknownError("policy set 需要在 overlay 记录 role 或显式传 --role bot|human（policy 是唯一 role 写入者）");
  }

  const botOnly = input.serviceAccount !== undefined || input.admissionTag !== undefined
    || (input.addAssignees?.length ?? 0) > 0 || (input.removeAssignees?.length ?? 0) > 0
    || input.assignees !== undefined;
  const humanOnly = (input.members?.length ?? 0) > 0 || (input.unsetMembers?.length ?? 0) > 0
    || input.approvalKeyword !== undefined || input.approvalTimeoutHours !== undefined;
  if (targetRole === "bot" && humanOnly) {
    throw new UnknownError("bot 工作区禁止 approval_* / --member 配置（反向镜像是人工作区物件）");
  }
  if (targetRole === "bot" && input.tagBatchTag !== undefined) {
    throw new UnknownError("bot 工作区的 tag 由 admission_tag 派生，禁止 --tag-batch-tag");
  }
  if (targetRole === "human" && botOnly) {
    throw new UnknownError("human 工作区禁止 service_account / admission_tag / 补标名单配置（仅支持 --tag-batch-tag）");
  }

  const prevRole = typeof current.role === "string" ? current.role : undefined;
  if (input.role !== undefined && prevRole !== undefined && prevRole !== input.role) {
    if (input.role === "human") {
      const leftovers = ["service_account", "admission_tag", "tag_batch"].filter((k) => current[k] !== undefined);
      if (leftovers.length > 0) throw new UnknownError(`role 切换 bot→human 前须先 unset: ${leftovers.join(", ")}`);
    } else {
      if (current.approval_mirror_map !== undefined) {
        throw new UnknownError("role 切换 human→bot 前须先 unset approval_mirror_map");
      }
    }
  }

  if (input.role !== undefined) {
    out.role = input.role;
    changes.push({ key: "role", op: "set", value: input.role });
  }

  if (input.serviceAccount !== undefined) {
    out.service_account = nonEmpty(input.serviceAccount, "service_account");
    changes.push({ key: "service_account", op: "set", value: out.service_account });
  }
  if (input.admissionTag !== undefined) {
    out.admission_tag = validateAdmissionTag(input.admissionTag);
    changes.push({ key: "admission_tag", op: "set", value: out.admission_tag });
  }

  // tag_batch：bot 只保留 assignees（tag 派生、note 说明不落渲染产物）；
  // human 为受限形态（2026-12-07），只写显式 tag，补标范围固定 @me。
  if (targetRole === "bot") {
    const currentTb = (current.tag_batch ?? {}) as { assignees?: unknown };
    let list = validateAssignees(currentTb.assignees ?? [], "tag_batch.assignees");
    if (input.assignees !== undefined) {
      list = validateAssignees(input.assignees, "tag_batch.assignees");
    } else {
      const removeKeys = new Set((input.removeAssignees ?? []).map((a) => assigneeIdentity(a)));
      if (removeKeys.size > 0) list = list.filter((a) => !removeKeys.has(assigneeIdentity(a)));
      for (const a of input.addAssignees ?? []) {
        const entry = nonEmpty(a, "--add-tag-batch-assignee");
        if (!list.some((x) => assigneeIdentity(x) === assigneeIdentity(entry))) list.push(entry);
      }
    }
    out.tag_batch = { assignees: list };
    changes.push({ key: "tag_batch.assignees", op: "set", value: list });
  }
  if (targetRole === "human" && input.tagBatchTag !== undefined) {
    const tag = nonEmpty(input.tagBatchTag, "--tag-batch-tag");
    if (tag.includes(";") || tag.includes(",")) {
      throw new UnknownError(`--tag-batch-tag 不能包含 ';' 或 ','（TFS 标记分隔符）: ${JSON.stringify(tag)}`);
    }
    out.tag_batch = { tag };
    changes.push({ key: "tag_batch.tag", op: "set", value: tag });
  }

  if ((input.members?.length ?? 0) > 0 || (input.unsetMembers?.length ?? 0) > 0) {
    const map = { ...((out.approval_mirror_map as Record<string, string> | undefined) ?? {}) };
    for (const key of input.unsetMembers ?? []) delete map[key.trim().toLowerCase()];
    for (const member of input.members ?? []) map[member.key] = member.value;
    if (Object.keys(map).length > 0) out.approval_mirror_map = map;
    else delete out.approval_mirror_map;
    changes.push({ key: "approval_mirror_map", op: "set", value: out.approval_mirror_map ?? {} });
  }

  if (input.approvalKeyword !== undefined) {
    out.approval_keyword = nonEmpty(input.approvalKeyword, "approval_keyword");
    changes.push({ key: "approval_keyword", op: "set", value: out.approval_keyword });
  }
  if (input.approvalTimeoutHours !== undefined) {
    if (!Number.isFinite(input.approvalTimeoutHours) || input.approvalTimeoutHours <= 0) {
      throw new UnknownError("approval_timeout_hours 必须是正数");
    }
    out.approval_timeout_hours = input.approvalTimeoutHours;
    changes.push({ key: "approval_timeout_hours", op: "set", value: out.approval_timeout_hours });
  }

  if (input.clearTfsQuery && input.tfsQueryLines !== undefined) {
    throw new UsageError("--clear-tfs-query 与 --tfs-query-file 不能同时使用");
  }
  if (input.clearTfsQuery) {
    delete out.tfs_query;
    changes.push({ key: "tfs_query", op: "unset" });
  } else if (input.tfsQueryLines !== undefined) {
    if (input.tfsQueryLines.length === 0) throw new UnknownError("--tfs-query-file 内容为空，拒绝写入");
    out.tfs_query = input.tfsQueryLines.slice();
    changes.push({ key: "tfs_query", op: "set", value: out.tfs_query });
  }

  // 角色不变量（写入前最后一道闸）：bot 必填、human 禁 bot 物件。
  if (out.role === "bot") {
    if (out.service_account === undefined) throw new UnknownError("bot 工作区缺少 service_account（--service-account）");
    nonEmpty(out.service_account, "service_account");
    validateAdmissionTag(out.admission_tag);
    if (out.approval_mirror_map !== undefined) throw new UnknownError("bot 工作区禁止 approval_mirror_map");
  } else {
    for (const key of ["service_account", "admission_tag"]) {
      if (out[key] !== undefined) throw new UnknownError(`human 工作区禁止 ${key}`);
    }
    if (out.tag_batch !== undefined) {
      const tb = out.tag_batch as Record<string, unknown>;
      const extra = Object.keys(tb).filter((k) => k !== "tag");
      if (extra.length > 0) throw new UnknownError(`human 工作区 tag_batch 仅支持 tag，禁止: ${extra.join(", ")}`);
      nonEmpty(tb.tag, "human tag_batch.tag");
    }
  }

  return { next: out, changes };
}

/** policy unset（纯函数）。 */
export function applyPolicyUnset(current: Overlay, key: string): { next: Overlay; changes: PolicyChange[] } {
  if (!UNSET_KEYS.has(key)) throw new UsageError(`--key 不支持: ${key}（可选: ${[...UNSET_KEYS].join(", ")}）`);
  const out: Overlay = clone(current);
  const changes: PolicyChange[] = [];
  if (key === "tag_batch.assignees") {
    if (current.role === "human") {
      throw new UsageError("human 工作区不存在 tag_batch.assignees（补标范围固定 @me）；删除整个补标配置请用 --key tag_batch");
    }
    out.tag_batch = { assignees: [] };
    changes.push({ key, op: "set", value: [] });
  } else {
    delete out[key];
    changes.push({ key, op: "unset" });
  }
  return { next: out, changes };
}

/** policy get 的策略键投影（绑定键不输出）。 */
export function pickPolicyKeys(overlay: Overlay): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of POLICY_KEYS) {
    if (overlay[key] === undefined) continue;
    if (key === "tag_batch") {
      const tb = overlay.tag_batch as { assignees?: unknown; tag?: unknown };
      out.tag_batch = overlay.role === "human"
        ? { tag: tb.tag }
        : { assignees: Array.isArray(tb.assignees) ? tb.assignees : [] };
    } else {
      out[key] = overlay[key];
    }
  }
  return out;
}

/** policy get --effective（纯函数）：生效 WIQL/补标/不变量 + 来源层。 */
export function effectivePolicy(overlay: Overlay, template: RoleTemplate | undefined): Record<string, unknown> {
  const role = typeof overlay.role === "string" ? overlay.role : undefined;
  let querySource: "overlay" | "role_template" | "base";
  let effectiveTfsQuery: string[] | undefined;
  if (overlay.tfs_query !== undefined) {
    querySource = "overlay";
    const q = overlay.tfs_query;
    effectiveTfsQuery = Array.isArray(q) ? q.slice() : String(q).split(/\r?\n/);
  } else if (template?.tfs_query_template !== undefined) {
    querySource = "role_template";
    const tag = validateAdmissionTag(overlay.admission_tag);
    effectiveTfsQuery = template.tfs_query_template.map((l) => l.replaceAll("{{admission_tag}}", tag));
  } else {
    querySource = "base";
  }

  let tagBatch: Record<string, unknown> | null;
  if (template?.role === "bot") {
    const tb = (overlay.tag_batch ?? {}) as { assignees?: unknown };
    const assignees = Array.isArray(tb.assignees) ? tb.assignees : [];
    tagBatch = {
      assignees,
      tag: validateAdmissionTag(overlay.admission_tag),
      effective: assignees.length > 0 ? "active" : "pending_assignees",
    };
  } else if (template?.role === "human") {
    // human 受限补标：显式 tag + 固定本人范围（@me），无名单。
    const tb = (overlay.tag_batch ?? {}) as { tag?: unknown };
    tagBatch = tb.tag !== undefined ? { tag: tb.tag, scope: "assignee_self", effective: "active" } : null;
  } else {
    tagBatch = null;
  }

  let invariants: { ok: boolean; problems: string[] };
  if (template) {
    try {
      assertOverlayAgainstRoleTemplate(overlay, template);
      invariants = { ok: true, problems: [] };
    } catch (exc) {
      invariants = { ok: false, problems: [exc instanceof Error ? exc.message : String(exc)] };
    }
  } else {
    invariants = { ok: true, problems: [] };
  }

  return {
    role: role ?? null,
    query_source: querySource,
    ...(effectiveTfsQuery ? { effective_tfs_query: effectiveTfsQuery } : {}),
    tag_batch: tagBatch,
    approval_mirror_map_size: Object.keys((overlay.approval_mirror_map as Record<string, string> | undefined) ?? {}).length,
    invariants,
  };
}

// ---------------------------------------------------------------------------
// CLI 参数解析与命令注册
// ---------------------------------------------------------------------------

interface Parsed {
  values: Map<string, string[]>;
  flags: Set<string>;
}

const VALUE_FLAGS = new Set([
  "workspace",
  "role",
  "service-account",
  "admission-tag",
  "member",
  "unset-member",
  "add-tag-batch-assignee",
  "remove-tag-batch-assignee",
  "tag-batch-assignees-file",
  "tag-batch-tag",
  "tfs-query-file",
  "approval-keyword",
  "approval-timeout-hours",
  "key",
]);
const BOOLEAN_FLAGS = new Set(["json", "effective", "dry-run", "clear-tfs-query"]);

function parseArgv(argv: string[]): Parsed {
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new UsageError(`无法识别的参数: ${arg}`);
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) { flags.add(key); continue; }
    if (!VALUE_FLAGS.has(key)) throw new UsageError(`未知参数: --${key}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) throw new UsageError(`--${key} 缺少值`);
    const list = values.get(key) ?? [];
    list.push(next);
    values.set(key, list);
    i++;
  }
  return { values, flags };
}

function one(parsed: Parsed, key: string): string | undefined {
  return parsed.values.get(key)?.[0];
}
function many(parsed: Parsed, key: string): string[] {
  return parsed.values.get(key) ?? [];
}

function readLines(path: string, what: string, allowEmpty: boolean): string[] {
  if (!existsSync(path)) throw new UsageError(`${what} 文件不存在: ${path}`);
  const lines = readFileSync(path, "utf8")
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  if (!allowEmpty && lines.length === 0) throw new UnknownError(`${what} 文件为空，拒绝写入: ${path}`);
  return lines;
}

function overlayPath(shared: string, workspace: string): string {
  return join(shared, "workspaces", `${workspace}.json`);
}

function readOverlay(path: string, workspace: string, required: boolean): Overlay {
  if (!existsSync(path)) {
    if (required) throw new UnknownError(`工作区 overlay 不存在: ${path}（先执行 workspace provision 或 policy set）`);
    return {};
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("不是 JSON 对象");
    return raw as Overlay;
  } catch (exc) {
    throw new UnknownError(`工作区 overlay 不是合法 JSON (${path}): ${exc}`);
  }
}

function writeOverlayAtomic(path: string, overlay: Overlay): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(overlay, null, 2) + "\n");
  renameSync(tmp, path);
}

function buildSetInput(parsed: Parsed): PolicySetInput {
  const timeoutRaw = one(parsed, "approval-timeout-hours");
  let approvalTimeoutHours: number | undefined;
  if (timeoutRaw !== undefined) {
    approvalTimeoutHours = Number(timeoutRaw);
    if (!Number.isFinite(approvalTimeoutHours) || approvalTimeoutHours <= 0) {
      throw new UsageError(`--approval-timeout-hours 必须是正数（收到: ${timeoutRaw}）`);
    }
  }
  const assigneesFile = one(parsed, "tag-batch-assignees-file");
  const queryFile = one(parsed, "tfs-query-file");
  return {
    ...(one(parsed, "role") !== undefined ? { role: one(parsed, "role") } : {}),
    ...(one(parsed, "service-account") !== undefined ? { serviceAccount: one(parsed, "service-account") } : {}),
    ...(one(parsed, "admission-tag") !== undefined ? { admissionTag: one(parsed, "admission-tag") } : {}),
    ...(many(parsed, "member").length > 0 ? { members: many(parsed, "member").map(parseMember) } : {}),
    ...(many(parsed, "unset-member").length > 0 ? { unsetMembers: many(parsed, "unset-member") } : {}),
    ...(many(parsed, "add-tag-batch-assignee").length > 0 ? { addAssignees: many(parsed, "add-tag-batch-assignee") } : {}),
    ...(many(parsed, "remove-tag-batch-assignee").length > 0 ? { removeAssignees: many(parsed, "remove-tag-batch-assignee") } : {}),
    ...(assigneesFile !== undefined ? { assignees: readLines(assigneesFile, "补标名单", true) } : {}),
    ...(one(parsed, "tag-batch-tag") !== undefined ? { tagBatchTag: one(parsed, "tag-batch-tag") } : {}),
    ...(queryFile !== undefined ? { tfsQueryLines: readLines(queryFile, "WIQL", false) } : {}),
    ...(parsed.flags.has("clear-tfs-query") ? { clearTfsQuery: true } : {}),
    ...(one(parsed, "approval-keyword") !== undefined ? { approvalKeyword: one(parsed, "approval-keyword") } : {}),
    ...(approvalTimeoutHours !== undefined ? { approvalTimeoutHours } : {}),
  };
}

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

function runPolicy(sub: string, argv: string[]): number {
  const parsed = parseArgv(argv);
  const workspace = one(parsed, "workspace");
  if (!workspace) throw new UsageError("缺少 --workspace");
  const root = resolveMulticaRoot();
  const shared = join(root.multicaRoot, "workspace-skills", "_shared");
  const path = overlayPath(shared, workspace);

  if (sub === "get") {
    const overlay = readOverlay(path, workspace, true);
    const role = typeof overlay.role === "string" && isRole(overlay.role) ? overlay.role : undefined;
    const template = role ? loadRoleTemplate(shared, role) : undefined;
    emit({
      result: "PASS",
      action: "policy get",
      workspace,
      role: role ?? null,
      policy: pickPolicyKeys(overlay),
      ...(parsed.flags.has("effective") ? { effective: effectivePolicy(overlay, template) } : {}),
    });
    return 0;
  }

  if (sub === "set") {
    const overlay = readOverlay(path, workspace, false);
    const input = buildSetInput(parsed);
    const { next, changes } = applyPolicySet(overlay, input);
    const dryRun = parsed.flags.has("dry-run");
    if (!dryRun) writeOverlayAtomic(path, next);
    emit({
      result: "PASS",
      action: "policy set",
      workspace,
      dry_run: dryRun,
      written: !dryRun,
      overlay_path: path,
      changes,
    });
    return 0;
  }

  if (sub === "unset") {
    const key = one(parsed, "key");
    if (!key) throw new UsageError("缺少 --key");
    const overlay = readOverlay(path, workspace, true);
    const { next, changes } = applyPolicyUnset(overlay, key);
    writeOverlayAtomic(path, next);
    emit({ result: "PASS", action: "policy unset", workspace, overlay_path: path, changes });
    return 0;
  }

  throw new UsageError(`未知子命令: ${sub}（只支持 get | set | unset）`);
}

function registerLeaf(policy: Command, name: string, description: string): void {
  policy
    .command(name)
    .description(description)
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      try {
        throw new ExitSignal(runPolicy(name, cmd.args as string[]));
      } catch (exc) {
        if (exc instanceof ExitSignal) throw exc;
        if (exc instanceof UsageError) {
          process.stderr.write(`用法错误: ${exc.message}\n`);
          throw new ExitSignal(64);
        }
        if (exc instanceof UnknownError) {
          process.stderr.write(`UNKNOWN: ${exc.message}\n`);
          emit({ result: "UNKNOWN", action: `policy ${name}`, reason: exc.message });
          throw new ExitSignal(3);
        }
        throw exc;
      }
    });
}

/** commander 注册：group=workspace；policy 自身为二级 group。 */
export function registerWorkspacePolicy(workspace: Command): void {
  const policy = workspace
    .command("policy")
    .description("工作区策略（role/service_account/admission_tag/补标名单/作者映射/tfs_query）读写")
    .helpOption(false);
  registerLeaf(policy, "get", "读取策略；--effective 显示生效 WIQL/补标/不变量");
  registerLeaf(policy, "set", "patch 更新策略（唯一 role 写入者；绑定键归 provision）");
  registerLeaf(policy, "unset", "按 key 删除策略键");
}
