/**
 * tfs/wake-events.ts — 批准/激活唤醒事件幂等（DL-1）。
 *
 * 同一「事件源 + 工作项 + 评论/状态迁移」只发送一次 Leader 唤醒：
 *   - 批准事件键：approval:<tfsId>:<批准/答复/生效镜像评论 id 或本地批准评论 id>
 *   - 状态迁移键：status:<issueId>:<from->to>:<rev>（rev = TFS changedDate 等单调事实）
 *
 * 幂等记录双通道（不新增平台对象）：
 *   1) 既有审计评论内嵌不可见键标记 `<!-- rondo-wake:<key> -->`（崩溃后凭评论恢复账本）；
 *   2) Issue metadata `delivery.wake_events` 保留最近若干事件键的 JSON 数组（有界，避免 metadata 预算膨胀）。
 * 不同批准评论/时间产生不同键，绝不吞掉真实第二次批准；or 评论已存在但账本未写（半截写入）→ 补记账本并跳过。
 */

import { UnknownError } from "../../cli/errors.js";

export const WAKE_LEDGER_KEY = "delivery.wake_events";
export const WAKE_LEDGER_MAX = 20;

/** 批准/答复/自动放行事件键（commentRef = 镜像评论或本地批准评论 id）。 */
export function approvalWakeKey(tfsId: string | number, commentRef: string): string {
  const ref = String(commentRef ?? "").trim();
  if (!ref) throw new UnknownError("approvalWakeKey 需要非空批准评论标识（不猜幂等键）");
  return `approval:${String(tfsId)}:${ref}`;
}

/** 状态迁移激活事件键（rev = 迁移修订事实，保证同一次 blocked→todo 重跑同键、下一次新迁移新键）。 */
export function statusWakeKey(issueId: string, from: string, to: string, rev: string): string {
  return `status:${String(issueId)}:${from}->${to}:${String(rev)}`;
}

export function wakeMarker(key: string): string {
  return `<!-- rondo-wake:${key} -->`;
}

/** 解析账本：缺省/损坏按空账本处理（不阻断主流程；已有评论标记仍可恢复幂等）。 */
export function parseWakeLedger(raw: string | null | undefined): string[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
  } catch {
    return [];
  }
}

export function hasWakeEvent(raw: string | null | undefined, key: string): boolean {
  return parseWakeLedger(raw).includes(key);
}

/** 追加事件键并裁剪到最近 max 条；返回序列化后的 metadata 值。 */
export function appendWakeEvent(raw: string | null | undefined, key: string, max = WAKE_LEDGER_MAX): string {
  const ledger = parseWakeLedger(raw).filter((k) => k !== key);
  ledger.push(key);
  const bounded = ledger.slice(Math.max(0, ledger.length - Math.max(1, max)));
  return JSON.stringify(bounded);
}

export interface WakeCommentLike {
  id?: string;
  content?: string;
}

/** 既有审计评论是否已含同键唤醒标记（返回首个命中评论，双命中按不唯一无法确认交人工？读幂等直接复用首个即可）。 */
export function findWakeComment(comments: ReadonlyArray<WakeCommentLike>, key: string): WakeCommentLike | null {
  const marker = wakeMarker(key);
  return comments.find((c) => typeof c.content === "string" && c.content.includes(marker)) ?? null;
}

/** 判断评论是否含任意唤醒标记（供测试/审计用）。 */
export function hasWakeMarker(content: unknown): boolean {
  return typeof content === "string" && /<!-- rondo-wake:[^>]+ -->/.test(content);
}
