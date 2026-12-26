/**
 * clients/metadata-budget.ts — Multica 单 Issue metadata 总预算的写入端预检。
 *
 * 背景（2026-12-08，分析结论 metadata 投影优化方案 D3）：平台 8KB 是**单 Issue
 * metadata 总值**上限，不是单 key 上限；8KB 错误发生在最深的 pr_prep 写入点，
 * 报错无上下文。本模块把「现有 + 本次写入」的 UTF-8 字节合计与安全线比较，
 * 在写入前给出含 Top 占用键的可操作失败信息。
 *
 * 口径：key 与 value 均按 UTF-8 原始字节计（value 已是 JSON 字符串时按其字面
 * 字节计——平台存储的是这个字面值）。默认安全线 7168B（7KB），
 * `RONDO_METADATA_BUDGET_BYTES` 可在 (0, 8192] 内覆盖。
 */
import { FailError, UnknownError } from "../cli/errors.js";

export const METADATA_PLATFORM_LIMIT_BYTES = 8192;
export const METADATA_SAFETY_BUDGET_BYTES = 7168;

/** 安全线（字节）；非法覆盖值回落默认值，不因配置笔误放宽预算。 */
export function metadataBudgetBytes(): number {
  const raw = process.env.RONDO_METADATA_BUDGET_BYTES?.trim();
  if (!raw) return METADATA_SAFETY_BUDGET_BYTES;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= METADATA_PLATFORM_LIMIT_BYTES
    ? parsed
    : METADATA_SAFETY_BUDGET_BYTES;
}

export function metadataEntryBytes(key: string, value: string): number {
  return Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
}

export function metadataTotalBytes(metadata: Record<string, unknown>): number {
  return Object.entries(metadata).reduce(
    (sum, [key, value]) => sum + (value === undefined || value === null ? 0 : metadataEntryBytes(key, String(value))),
    0,
  );
}

export interface MetadataBudgetViolation {
  message: string;
  total: number;
  incoming: number;
  budget: number;
  top: Array<{ key: string; bytes: number }>;
}

/**
 * 计算「现有 metadata + 本次写入」是否越过安全线（同键按替换计，不叠加）。
 * 返回 null = 通过；否则返回结构化违规信息。
 * 存量已越线时，等量替换或缩减（写入后总量不增）仍放行，避免锁死超线 Issue 的
 * 修复/事实更新；只拦截继续推高总量的增量写入。
 */
export function checkMetadataBudget(
  existing: Record<string, unknown>,
  writes: Record<string, string>,
): MetadataBudgetViolation | null {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(writes)) merged[key] = value;
  const total = metadataTotalBytes(merged);
  const budget = metadataBudgetBytes();
  if (total <= budget || total <= metadataTotalBytes(existing)) return null;
  const incoming = Object.entries(writes).reduce((sum, [key, value]) => sum + metadataEntryBytes(key, value), 0);
  const top = Object.entries(merged)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ({ key, bytes: metadataEntryBytes(key, String(value)) }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5);
  const topText = top.map((t) => `${t.key}=${t.bytes}B`).join(", ");
  const message =
    `metadata 总量 ${total}B 超过安全线 ${budget}B（平台上限 ${METADATA_PLATFORM_LIMIT_BYTES}B；` +
    `本次写入 ${incoming}B）。占用 Top: ${topText || "（无）"}。` +
    `处置：把 analysis.conclusion 转指针（缩小结论）/ 精简 approval_scope / 把非必需键推迟到下一阶段`;
  return { message, total, incoming, budget, top };
}

/** 批量写入端预检：越线抛 FailError（exit 2），带可操作信息。 */
export function assertMetadataBudget(
  existing: Record<string, unknown>,
  writes: Record<string, string>,
  context = "metadata 写入",
): void {
  const violation = checkMetadataBudget(existing, writes);
  if (violation) throw new FailError(`${context} [metadata-budget]: ${violation.message}`);
}

/**
 * MulticaClient 通用兜底：所有命令都按 UnknownError 安全停止（UNKNOWN），
 * 不因预算检查引入新的未捕获异常类型。批量命令应优先显式调用
 * assertMetadataBudget 以获得 exit 2 与更准确的原因。
 */
export function assertMetadataBudgetForClient(
  existing: Record<string, unknown>,
  writes: Record<string, string>,
  context = "metadata 写入",
): void {
  const violation = checkMetadataBudget(existing, writes);
  if (violation) throw new UnknownError(`${context} [metadata-budget]: ${violation.message}`);
}
