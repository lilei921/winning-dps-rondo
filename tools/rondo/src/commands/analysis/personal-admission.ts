/**
 * 个人工作区准入的 TFS 持有标守卫。
 *
 * 只负责 shadow-handoff 的个人区差异：无持有标且负责人正确时零写；否则核验
 * PAT 属主与 Issue 人类 owner 一致，复用 takeover 计划/评论模板并回读确认。
 * Multica 评论、facts、Issue 交接与 Run 核验仍由 analysis triage 统一执行。
 */
import { PreconditionError } from "./facts.js";
import { UnknownError } from "../../cli/errors.js";
import { TfsClient } from "../../tfs/client.js";
import {
  assigneeMatches,
  cmdWorkItemCommentText,
  cmdWorkItemSetAssignee,
  cmdWorkItemTags,
  getWorkItemR,
  splitTags,
} from "../../tfs/api/workitem.js";
import {
  buildTakeoverComment,
  planTakeover,
  resolveMe,
  TAKEOVER_TAGS,
} from "../tfs/takeover.js";

export interface PersonalAdmissionInput {
  tfsId: string;
  owner: string;
  dryRun: boolean;
}

export interface PersonalAdmissionResult {
  status: "clear" | "planned" | "taken_over";
  tags_removed: string[];
  reassigned: boolean;
  comment_added: boolean;
}

export interface PersonalWorkItemState {
  tags: string[];
  assignedTo: string | null;
}

export interface PersonalAdmissionDeps {
  readWorkItem(tfsId: number): Promise<PersonalWorkItemState>;
  resolvePatOwner(): Promise<string>;
  removeTags(tfsId: number, tags: string[]): Promise<void>;
  setAssignee(tfsId: number, owner: string): Promise<void>;
  addComment(tfsId: number, text: string): Promise<void>;
}

function errorText(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}

function sameIdentity(left: string | null | undefined, right: string): boolean {
  return !!left && (assigneeMatches(left, right) || assigneeMatches(right, left));
}

function parseTfsId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new PreconditionError(`个人工作区 tfs.id=${JSON.stringify(raw)} 不是有效工作项数字 ID`);
  }
  return id;
}

function parseOwner(raw: string): string {
  const owner = raw.trim();
  if (!owner) throw new PreconditionError("个人工作区准入缺少 metadata tfs.assignee 人类 owner，拒绝 TFS 接管");
  return owner;
}

async function checked<T>(what: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (exc) {
    if (exc instanceof PreconditionError || exc instanceof UnknownError) throw exc;
    throw new UnknownError(`${what}：${errorText(exc)}`);
  }
}

function holdingTags(tags: readonly string[]): string[] {
  const present = new Set(tags.map((tag) => tag.toLowerCase()));
  return TAKEOVER_TAGS.filter((tag) => present.has(tag));
}

/** IO 全部注入；任何写入/回读不确定均 UNKNOWN，调用方不得继续 /note 或 Issue 交接。 */
export async function guardPersonalAdmission(
  input: PersonalAdmissionInput,
  deps: PersonalAdmissionDeps,
): Promise<PersonalAdmissionResult> {
  const tfsId = parseTfsId(input.tfsId);
  const owner = parseOwner(input.owner);

  const current = await checked(`个人准入读取 TFS 工作项 ${tfsId} 失败`, () => deps.readWorkItem(tfsId));
  const held = holdingTags(current.tags);
  if (held.length === 0 && sameIdentity(current.assignedTo, owner)) {
    return { status: "clear", tags_removed: [], reassigned: false, comment_added: false };
  }

  const patOwner = await checked("个人准入无法确认 PAT 属主", () => deps.resolvePatOwner());
  if (!sameIdentity(patOwner, owner)) {
    throw new PreconditionError("个人准入 PAT 属主与 metadata tfs.assignee 人类 owner 不一致，拒绝接管");
  }
  const plan = planTakeover(current.tags, current.assignedTo, patOwner);
  if (!plan.changed) {
    throw new UnknownError("个人准入持有标/负责人状态无法生成确定接管计划，拒绝继续");
  }
  const result: PersonalAdmissionResult = {
    status: input.dryRun ? "planned" : "taken_over",
    tags_removed: plan.tagsToRemove,
    reassigned: plan.reassign,
    comment_added: false,
  };
  if (input.dryRun) return result;

  // 与 tfs takeover 保持同一写序；中断后按当前 tags/AssignedTo 重新计划续接。
  if (plan.tagsToRemove.length > 0) {
    await checked(`个人准入摘除 TFS ${tfsId} 持有标失败`, () => deps.removeTags(tfsId, plan.tagsToRemove));
  }
  if (plan.reassign) {
    await checked(`个人准入改派 TFS ${tfsId} 负责人失败`, () => deps.setAssignee(tfsId, patOwner));
  }
  await checked(`个人准入写入 TFS ${tfsId} 接管评论失败`, () =>
    deps.addComment(tfsId, buildTakeoverComment(tfsId, plan.tagsToRemove, patOwner)));
  result.comment_added = true;

  const after = await checked(`个人准入回读 TFS 工作项 ${tfsId} 失败`, () => deps.readWorkItem(tfsId));
  const remaining = holdingTags(after.tags);
  if (remaining.length > 0 || !sameIdentity(after.assignedTo, owner)) {
    throw new UnknownError(
      `个人准入接管回读不一致（剩余持有标=${remaining.join(",") || "无"}，AssignedTo 匹配=${sameIdentity(after.assignedTo, owner)}），停止后续交接`,
    );
  }
  return result;
}

/** 生产 TFS 适配器；测试使用上面的纯注入入口，不连接真实平台。 */
export async function guardPersonalAdmissionWithTfs(
  input: PersonalAdmissionInput,
): Promise<PersonalAdmissionResult> {
  const tfsId = parseTfsId(input.tfsId);
  parseOwner(input.owner);
  const client = await checked("个人准入 TFS 凭据/配置不可用", async () => new TfsClient());
  const readWorkItem = async (id: number): Promise<PersonalWorkItemState> => {
    const wi = await getWorkItemR(client, id, ["System.Tags", "System.AssignedTo"], null);
    if (!wi?.id) throw new Error("工作项不存在或响应缺少 id");
    return {
      tags: splitTags(wi.fields?.["System.Tags"]),
      assignedTo: wi.fields?.["System.AssignedTo"] ?? null,
    };
  };
  return guardPersonalAdmission(input, {
    readWorkItem,
    resolvePatOwner: () => resolveMe(client),
    removeTags: (id, tags) => cmdWorkItemTags({ id, add: [], remove: tags }).then(() => undefined),
    setAssignee: (id, owner) => cmdWorkItemSetAssignee({ id, to: owner }).then(() => undefined),
    addComment: (id, text) => cmdWorkItemCommentText({ id, text }).then(() => undefined),
  });
}
