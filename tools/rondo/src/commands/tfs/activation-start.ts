/**
 * 激活启动原语选择（纯函数，无依赖——intake-activate 与 MulticaClient 共用，避免模块环）。
 *
 * 2026-12-01 真机实证（共享工作区 bot 自动跑，270636 / MULT-22）：
 * - agent/member 持有 Issue：状态写即携带启动信号（backlog→todo 拉起 Run）；
 * - Squad 持有 Issue：状态写不派队长 Run；且**对当前同值的指派是空操作**——
 *   10:14 运行日志显示 rondo 1.4.9 执行了 `issue status todo --no-start` +
 *   `issue assign --to-id <同一 squad>` 且 exit 0，随后 runs 零新增、timeline 无
 *   assignee_changed：平台只在 assignee **变化**时派队长 Run（09:16 改派即启动为对照）。
 * - 可用的唤醒原语是「评论 @mention 队长」：09:21 队长 Run 即由评论触发
 *   （kind=comment / is_leader_task=true）。故 Squad 持有项 = 状态 --no-start 落位
 *   后以 mention 评论唤醒队长。
 */

export type ActivationStartPlan =
  | { mode: "status-with-start" }
  | { mode: "status-then-wake-leader"; squadId: string };

/**
 * - status-with-start：状态写即携带启动信号（agent/member 持有，平台按状态写派 Run）；
 * - status-then-wake-leader：状态先 --no-start 落位，再以评论 @mention 队长触发队长 Run。
 * Owner 缺失或类型非 squad 一律回落到状态写（不猜）。
 */
export function planActivationStart(owner: { ownerId?: string; ownerType?: string }): ActivationStartPlan {
  const type = String(owner.ownerType ?? "").toLowerCase();
  const id = String(owner.ownerId ?? "");
  if (type === "squad" && id) return { mode: "status-then-wake-leader", squadId: id };
  return { mode: "status-with-start" };
}

/**
 * Squad 唤醒评论（纯函数）：首行留标识与业务说明，次行是平台可解析的 @mention 链接
 * （`mention://agent/<id>` 触发队长 Run；显示名仅展示用）。
 * 评论写入幂等由 MulticaClient.addCommentContent 的响应丢失判重兜底；正常路径
 * 每个 blocked→todo 只落一次（再跑时 Issue 已非 blocked，planActivation 跳过）。
 */
export function buildSquadWakeComment(input: { leaderId: string; leaderName: string; note: string; wakeKey?: string }): string {
  const name = input.leaderName.trim() || "Squad 队长";
  const lines = [`【bot 激活】${input.note}`, `[@${name}](mention://agent/${input.leaderId})`];
  // DL-1：事件键不可见标记随评论落审计链（账本丢失/半截失败时凭评论恢复幂等）。
  if (input.wakeKey) lines.push(`<!-- rondo-wake:${input.wakeKey} -->`);
  return lines.join("\n");
}
