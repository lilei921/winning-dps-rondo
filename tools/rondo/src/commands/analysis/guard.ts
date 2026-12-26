/** 仅允许当前 Analysis 提交；历史 Human Approval 不是永久禁用标记。 */
import { UnknownError } from "../../cli/errors.js";

export const SHADOW_BOT_STATE_KEY = "tfs.bot_state";

/** 胎记按“键存在且非 null/undefined”判定；空串同样是 bot 镜像影子。 */
export function hasBotState(metadata: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(metadata, SHADOW_BOT_STATE_KEY)
    && metadata[SHADOW_BOT_STATE_KEY] !== undefined
    && metadata[SHADOW_BOT_STATE_KEY] !== null;
}

export function shadowNoopReason(metadata: Record<string, unknown>): string {
  return `${SHADOW_BOT_STATE_KEY}=${String(metadata[SHADOW_BOT_STATE_KEY] ?? "")} 在位（bot 镜像影子），零写免动`;
}

/** 正式分析各入口统一的影子 no-op 响应；调用方只补充命令自己的只读上下文。 */
export function shadowNoopPayload(
  issue: string,
  metadata: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...extra,
    result: "PASS",
    issue,
    noop: true,
    reason: shadowNoopReason(metadata),
  };
}

/** 相同 Facts 已处于 analysis_review 时返回 false，恢复时不重复写状态。 */
export function assertAnalysisWritable(
  issue: Record<string, unknown>,
  metadata: Record<string, unknown>,
  phase: "stage" | "complete",
  expected?: Record<string, string>,
): boolean {
  const status = String(issue.status ?? issue.status_name ?? "");
  if (phase === "complete" && status === "analysis_review") {
    if (!expected || Object.entries(expected).some(([key, value]) => String(metadata[key] ?? "") !== value)) {
      throw new UnknownError("Issue 已在 analysis_review，但 Facts 与当前审核版本不一致，禁止重放旧提交");
    }
    return false;
  }
  // blocked 可能表示 PR Abandoned 等其他阻塞，不等于 Analysis 授权。
  if (status !== "in_progress") {
    throw new UnknownError(`Issue.status=${status || "<missing>"}，当前不允许 Analysis ${phase}`);
  }
  // in_progress 只是必要条件；本次分析或返工的授权仍由 Delivery Lead / Human 确认。
  return true;
}
