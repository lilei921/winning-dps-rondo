/**
 * analysis-block.ts — D15 分析结论的 TFS 字段落点原语（方案 §10-D15-次选，2026-11-30 定稿）。
 *
 * 纯函数层（无网络）：事实 → 强制 bot 标识块 HTML；解析既有块；读-改-写计划。
 *
 * 块形态（canonical）：
 *   <p>【bot 分析｜<SA>｜TFS <id>｜来源 <repo>@<commit>｜sha256t:<text-hash>｜<ISO>】</p>
 *   <p><b>问题定位</b>：…</p> … <p><b>风险</b>：…</p>
 *   <p>【bot 分析结束】</p>
 *
 * ⚠ 哈希基准实证更正（2026-12-04，TFS 271562 探针链）：
 * - 270243 写侧探针" TFS 原样保存 HTML "系**假推广**——该内容恰好无 HTML 实体；
 *   实锤：TFS 2018 保存路径会把 &#39; 等实体解码为字面字符（&#39;→'）存储，
 *   字节级哈希对含引号内容**从出生即不自洽**（271562 analysis-block-conflict 误报人工编辑）。
 * - 因此哈希基准改为**文本级**：sha256t = sha256(来源令牌 + "\n" + 归一化文本)（剥标签、
 *   解码实体、压空白）——实体解码/标签重排/空白抖动全部洗平，语义编辑仍然改变哈希。
 * - 存量 sha256:（字节级）块由 planAnalysisBlockWrite 双算法兼容验证（见函数注释），不强制迁移。
 * - 另：读路径曾叠加 rawRequest 逐 chunk 解码乱码（client.ts，同日修复）——与本文件无关但
 *   会随机污染任何基于读回字节的判定，排查类似问题时先排除它。
 *
 * 不变量：
 * - 块外（人工原文、业务模板）逐字节不动；
 * - 同 source（repo@commit）且同内容（文本级）→ noop（幂等零写入）；
 * - 同 source 但内容不同（人工编辑/旧版产物）→ conflict → 调用方 UNKNOWN 停手；
 * - source 不同 → 仅替换块区间（新分析覆盖旧结论）；
 * - 单边标记/多块/结构非 canonical → conflict，不猜不覆盖；
 * - 摘要自律上限 4KB HTML（P3：API 可容纳 ≥44KB payload，上限是业务可读性约束）。
 */

import { createHash } from "node:crypto";

export const ANALYSIS_START = "【bot 分析｜";
export const ANALYSIS_END = "【bot 分析结束】";
export const DEFAULT_ANALYSIS_FIELD = "Winning.Demand.Analysis";
export const MAX_BLOCK_CHARS = 4096;
const FIELD_RAW_CAP = 600;
const TOKEN_CAP = 120;

/** 待定问题（bot 自动跑·待定问题收口守卫 2026-12-02 v1.1）：结论非唯一可执行、需人类 owner 定夺时声明。 */
export interface OpenDecision {
  question: string;
  options: string[];
  default?: string;
}

export interface AnalysisConclusion {
  problem: string;
  approach: string;
  scope: string;
  estimate: string;
  verify: string;
  risk: string;
  /** 可选；非空 = 分析未收口——review-request 前置守卫拦截转 question 态，不送审批门。 */
  open_decisions?: OpenDecision[];
}

export interface AnalysisFacts {
  serviceAccount: string;
  source: { repo: string; commit: string; ref?: string };
  conclusion: AnalysisConclusion;
  /** 全量工程正文/证据的引用（Issue URL、Change ID 等），可选 */
  fullRef?: string;
}

/** facts 文件解析产物：serviceAccount 可缺省（由 --service-account / sync-config 补齐）。 */
export interface ParsedAnalysisFacts extends Omit<AnalysisFacts, "serviceAccount"> {
  serviceAccount?: string;
}

export interface BuiltAnalysisBlock {
  html: string;
  marker: string;
  /** 来源令牌（`<repo>@<commit>`，已清洗/转义） */
  source: string;
  /** 文本级哈希（sha256t，对归一化文本计算；ISO 时间只进 marker 不参与 hash） */
  hash: string;
  inner: string;
  chars: number;
  truncated: boolean;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 标记令牌清洗：块分隔符/标记字符不得出现在 token 内（否则解析边界失稳）。 */
function cap(s: string): string {
  return s.length > TOKEN_CAP ? s.slice(0, TOKEN_CAP) + "…" : s;
}

/** 来源令牌（repo@commit）限定安全字符集——保证 marker 原文与解析结果逐字一致（哈希侧稳定）。 */
function sourcePart(s: string): string {
  return cap(
    String(s ?? "")
      .replace(/[^A-Za-z0-9._@/-]/g, "_")
      .trim(),
  );
}

/** 服务账号只做显示清洗（保留 `<WINNING\\AI003>` 等身份形态，HTML 侧统一转义）。 */
function saPart(s: string): string {
  return cap(
    String(s ?? "")
      .replace(/[｜【】]/g, "_")
      .replace(/[\r\n]+/g, " ")
      .trim(),
  );
}

function valueHtml(raw: string): string {
  // 结论正文若出现标识符字面量，必须中性化——否则块边界解析会被内容伪造。
  const s = String(raw ?? "")
    .replaceAll(ANALYSIS_START, "【bot 分析·文本】")
    .replaceAll(ANALYSIS_END, "【bot 分析结束·文本】");
  const capped = s.length > FIELD_RAW_CAP ? s.slice(0, FIELD_RAW_CAP) + "…" : s;
  return escapeHtml(capped).replace(/\r\n?/g, "\n").replace(/\n/g, "<br>");
}

/** 字节级内容哈希 = sha256(来源令牌 + "\n" + inner HTML) 前 16 位——存量 sha256: 块兼容验证专用。 */
export function analysisHash(source: string, inner: string): string {
  return createHash("sha256").update(`${source}\n${inner}`, "utf8").digest("hex").slice(0, 16);
}

/** 解码块内 HTML 实体（构建侧 escapeHtml 的逆操作 + TFS 保存解码的结果态）。&amp; 必须最后解码。 */
function decodeEntities(s: string): string {
  return s
    .replace(/&#0?39;|&#x0?27;/gi, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/**
 * inner HTML → 归一化文本（sha256t 的哈希基准）：
 * 块级标签/换行 → \n，剥净剩余标签，解码实体，压缩空白。
 * 对 TFS 保存时实体解码、标签重排（<br>↔<br/>）、空白抖动全部不敏感；语义编辑仍然改变文本。
 */
export function blockText(innerHtml: string): string {
  const withBreaks = String(innerHtml ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]+>/g, "");
  return decodeEntities(stripped)
    .replace(/[ \t 　]+/g, " ")
    .replace(/\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 文本级内容哈希（sha256t）= sha256(来源令牌 + "\n" + 归一化文本) 前 16 位。 */
export function analysisTextHash(source: string, innerHtml: string): string {
  return createHash("sha256").update(`${source}\n${blockText(innerHtml)}`, "utf8").digest("hex").slice(0, 16);
}

/**
 * 事实 → canonical 标识块。ISO 时间只进 marker（不参与 hash），同内容重跑 hash 稳定。
 */
export function buildAnalysisBlock(
  facts: AnalysisFacts,
  opts: { id: number | string; now?: Date | string },
): BuiltAnalysisBlock {
  const repo = sourcePart(facts.source.repo);
  const commit = sourcePart(facts.source.commit);
  const sa = saPart(facts.serviceAccount);
  const source = `${repo}@${commit}`;

  const rows: Array<[string, string]> = [
    ["问题定位", facts.conclusion.problem],
    ["方案要点", facts.conclusion.approach],
    ["影响面与改动范围", facts.conclusion.scope],
    ["规模估算", facts.conclusion.estimate],
    ["verify 建议", facts.conclusion.verify],
    ["风险", facts.conclusion.risk],
  ];
  let inner = rows.map(([label, v]) => `<p><b>${label}</b>：${valueHtml(v)}</p>`).join("");
  if (facts.fullRef && facts.fullRef.trim()) {
    inner += `<p><b>全量来源</b>：${valueHtml(facts.fullRef)}</p>`;
  }

  const iso = typeof opts.now === "string" ? opts.now : (opts.now ?? new Date()).toISOString();
  const finalize = (body: string): BuiltAnalysisBlock => {
    const hash = analysisTextHash(source, body);
    const marker = escapeHtml(
      `${ANALYSIS_START}${sa}｜TFS ${opts.id}｜来源 ${source}｜sha256t:${hash}｜${iso}】`,
    );
    const html = `<p>${marker}</p>${body}<p>${ANALYSIS_END}</p>`;
    return {
      html,
      marker,
      source,
      hash,
      inner: body,
      chars: html.length,
      truncated: body !== inner,
    };
  };

  let block = finalize(inner);
  if (block.chars <= MAX_BLOCK_CHARS) return block;

  // 超限：按段落边界截断（只切在 </p> 之后，保证标签闭合），保留首行可见标识与结束标记。
  const note = "<p>（摘要超长，已截断；全量见全量来源 / Issue / Change）</p>";
  const budget = MAX_BLOCK_CHARS - `<p>${block.marker}</p><p>${ANALYSIS_END}</p>`.length - note.length;
  const cut = inner.lastIndexOf("</p>", budget);
  const truncatedInner = (cut >= 0 ? inner.slice(0, cut + 4) : "") + note;
  block = finalize(truncatedInner);
  block.truncated = true;
  return block;
}

export interface ParsedAnalysisBlock {
  /** 块区间（含首尾 <p> 包裹），用于整块替换 */
  start: number;
  end: number;
  inner: string;
  source: string | null;
  hash: string | null;
  /** marker 标注的哈希算法：sha256t=文本级 / sha256=存量字节级 */
  hashAlgo: "text" | "byte";
}

export type ParseAnalysisResult =
  | { kind: "none" }
  | { kind: "ok"; block: ParsedAnalysisBlock }
  | { kind: "invalid"; reason: string };

/**
 * 解析字段 HTML 中的 canonical 块。TFS Web 端可能重排 HTML——非 canonical 一律 invalid，
 * 由调用方 UNKNOWN 停手（宁可人工裁决，不盲覆盖）。
 */
export function parseAnalysisBlock(value: string): ParseAnalysisResult {
  const text = value ?? "";
  const starts = countOccurrences(text, ANALYSIS_START);
  const ends = countOccurrences(text, ANALYSIS_END);
  if (starts === 0 && ends === 0) return { kind: "none" };
  if (starts !== 1 || ends !== 1) {
    return { kind: "invalid", reason: `标识块数量异常（start=${starts}, end=${ends}）` };
  }

  const startIdx = text.indexOf(ANALYSIS_START);
  const markerClose = text.indexOf("】", startIdx);
  if (markerClose === -1) return { kind: "invalid", reason: "首标记未闭合" };
  if (text.slice(markerClose + 1, markerClose + 5) !== "</p>") {
    return { kind: "invalid", reason: "首标记未按 canonical <p> 包裹" };
  }
  if (startIdx < 3 || text.slice(startIdx - 3, startIdx) !== "<p>") {
    return { kind: "invalid", reason: "首标记缺少 canonical <p> 前缀" };
  }
  const endIdx = text.indexOf(ANALYSIS_END, markerClose);
  const endOpen = text.lastIndexOf("<p>", endIdx);
  if (endIdx === -1 || endOpen <= markerClose) {
    return { kind: "invalid", reason: "结束标记缺少 canonical <p> 前缀或顺序错乱" };
  }
  const endClose = text.indexOf("</p>", endIdx);
  if (endClose === -1) return { kind: "invalid", reason: "结束标记未闭合" };

  const inner = text.slice(markerClose + 5, endOpen);
  if (inner && !inner.endsWith("</p>")) {
    return { kind: "invalid", reason: "块内 HTML 结构非 canonical" };
  }
  const marker = text.slice(startIdx, markerClose + 1);
  const sourceMatch = marker.match(/｜来源 ([^｜]+)｜/);
  const hashMatch = marker.match(/sha256(t?):([0-9a-f]{16})/);
  return {
    kind: "ok",
    block: {
      start: startIdx - 3,
      end: endClose + 4,
      inner,
      source: sourceMatch ? sourceMatch[1] : null,
      hash: hashMatch ? hashMatch[2] : null,
      hashAlgo: hashMatch && hashMatch[1] === "t" ? "text" : "byte",
    },
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let n = 0;
  let i = 0;
  while ((i = haystack.indexOf(needle, i)) !== -1) {
    n++;
    i += needle.length;
  }
  return n;
}

export type AnalysisWritePlan =
  | { action: "append"; next: string }
  | { action: "replace"; next: string }
  | { action: "noop"; next: string }
  | { action: "conflict"; reason: string };

/**
 * 存量 sha256:（字节级）块的自洽候选集：TFS 保存路径会解码 &#39;/&quot; 等实体，
 * 因此对存储 inner 做"重转义"回推构建时字节——候选 = {原样, '→&#39;, "→&quot;, 两者}
 * （2026-12-04 探针 271562 实证的 TFS 解码集；& 不候选——TFS 解码 &amp; 会同时改变
 * 其他实体的语义，候选集保持已实证闭集，命中不了就 conflict 停手，不猜）。
 */
function legacyByteHashCandidates(source: string, inner: string): string[] {
  const re39 = inner.replace(/'/g, "&#39;");
  const reQuot = inner.replace(/"/g, "&quot;");
  const both = re39.replace(/"/g, "&quot;");
  return [...new Set([inner, re39, reQuot, both])].map((s) => analysisHash(source, s));
}

/**
 * 读-改-写计划：只决定 next，不执行网络写入。双闸：
 * 闸 1（自洽）：marker 标注哈希必须能由块内正文复算命中——sha256t 块按文本级复算；
 *   存量 sha256 块按字节级候选集复算（TFS 实体解码兼容）。不符 = 疑似人工编辑，conflict 停手。
 * 闸 2（幂等/覆盖）：同 source 且归一化文本相等 → noop（算法无关，存量块重发同结论自动判 noop）；
 *   同 source 文本不同 → conflict；异 source → replace（仅替换块区间）。
 */
export function planAnalysisBlockWrite(current: string, block: BuiltAnalysisBlock): AnalysisWritePlan {
  const parsed = parseAnalysisBlock(current);
  if (parsed.kind === "invalid") {
    return { action: "conflict", reason: parsed.reason };
  }
  if (parsed.kind === "none") {
    return { action: "append", next: `${current}${block.html}` };
  }
  if (parsed.block.source === null || parsed.block.hash === null) {
    return { action: "conflict", reason: "既有块缺少来源或 sha256 令牌，无法判定幂等/覆盖关系" };
  }
  // 闸 1：标识哈希必须能由块内正文实算命中——不等即块内被人改过（Web 端编辑/外部脚本），
  // 无论本次分析来源是否变化，一律停手（Polaris：不盲覆盖人工内容）。
  const { source, inner, hash, hashAlgo } = parsed.block;
  const consistent =
    hashAlgo === "text"
      ? analysisTextHash(source, inner) === hash
      : legacyByteHashCandidates(source, inner).includes(hash);
  if (!consistent) {
    const actual = hashAlgo === "text" ? analysisTextHash(source, inner) : analysisHash(source, inner);
    return {
      action: "conflict",
      reason: `块内内容与标识哈希不符（algo=${hashAlgo}, actual=${actual}, marked=${hash}）——疑似人工编辑，停手待裁决`,
    };
  }
  // 闸 2：幂等/覆盖判定用文本级哈希（算法无关）——存量 sha256 块重发同结论同样判 noop。
  if (source === block.source) {
    if (analysisTextHash(source, inner) === analysisTextHash(block.source, block.inner)) {
      return { action: "noop", next: current };
    }
    return {
      action: "conflict",
      reason: `来源未变但块内文本不符（existing=${hash}, expected=${block.hash}）——疑似人工编辑或旧版产物，停手待裁决`,
    };
  }
  return {
    action: "replace",
    next: current.slice(0, parsed.block.start) + block.html + current.slice(parsed.block.end),
  };
}

/** facts JSON 的输入校验（命令层与单测共用）；失败抛 Error（调用方映射 FailError/exit 2）。 */
export function parseAnalysisFacts(text: string): ParsedAnalysisFacts {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`facts 不是合法 JSON: ${(e as Error).message}`);
  }
  const str = (v: unknown, path: string, required = true): string => {
    if (typeof v !== "string") throw new Error(`facts 缺少字符串字段 ${path}`);
    if (required && !v.trim()) throw new Error(`facts 字段 ${path} 不能为空`);
    return v;
  };
  const saRaw = raw?.serviceAccount;
  if (saRaw !== undefined && (typeof saRaw !== "string" || !saRaw.trim())) {
    throw new Error("facts 字段 serviceAccount 存在时必须为非空字符串");
  }
  const serviceAccount = typeof saRaw === "string" ? saRaw : undefined;
  const repo = str(raw?.source?.repo, "source.repo");
  const commit = str(raw?.source?.commit, "source.commit");
  const conclusionRaw = raw?.conclusion;
  const conclusion: AnalysisConclusion = {
    problem: str(conclusionRaw?.problem, "conclusion.problem"),
    approach: str(conclusionRaw?.approach, "conclusion.approach"),
    scope: str(conclusionRaw?.scope, "conclusion.scope"),
    estimate: str(conclusionRaw?.estimate, "conclusion.estimate", false),
    verify: str(conclusionRaw?.verify, "conclusion.verify", false),
    risk: str(conclusionRaw?.risk, "conclusion.risk", false),
  };
  const fullRef = typeof raw?.fullRef === "string" && raw.fullRef.trim() ? raw.fullRef : undefined;
  const ref = typeof raw?.source?.ref === "string" && raw.source.ref.trim() ? raw.source.ref : undefined;
  return {
    ...(serviceAccount ? { serviceAccount } : {}),
    source: { repo, commit, ...(ref ? { ref } : {}) },
    conclusion,
    ...(fullRef ? { fullRef } : {}),
  };
}

/**
 * open_decisions 形状核验（守卫 fail-closed 依据）：
 * 存在时必须为数组；元素必须含非空 question 与非空字符串数组 options；default 存在时必须为字符串。
 * 空数组合法（= 无未决项）。
 */
export function openDecisionsViolations(od: unknown): string[] {
  if (od === undefined) return [];
  if (!Array.isArray(od)) return ["conclusion.open_decisions（存在时必须为数组）"];
  const violations: string[] = [];
  od.forEach((item, i) => {
    const p = `conclusion.open_decisions[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      violations.push(`${p}（必须为对象）`);
      return;
    }
    const o = item as Record<string, unknown>;
    if (typeof o.question !== "string" || !o.question.trim()) violations.push(`${p}.question（必填非空字符串）`);
    if (!Array.isArray(o.options) || o.options.length === 0 || o.options.some((x) => typeof x !== "string" || !x.trim())) {
      violations.push(`${p}.options（非空字符串数组）`);
    }
    if (o.default !== undefined && typeof o.default !== "string") violations.push(`${p}.default（存在时必须为字符串）`);
  });
  return violations;
}

/**
 * 六字段结论的宽松校验（facts/stage 与桥的 metadata 路径共用）：
 * problem/approach/scope 必须非空；estimate/verify/risk 可缺省，存在时必须为字符串；
 * open_decisions 可缺省，存在时按 openDecisionsViolations 核验形状。
 * 缺省字段由 normalizeConclusion 归一为空串——与 CLI 的 parseAnalysisFacts（要求六字段均在场）保持差异：
 * 前者服务"软契约"的 facts 落账，后者服务已成型 facts.json 的严格 CLI 输入。
 */
export function conclusionViolations(c: unknown): string[] {
  if (!c || typeof c !== "object" || Array.isArray(c)) return ["conclusion（必须为六字段对象）"];
  const obj = c as Record<string, unknown>;
  const violations: string[] = [];
  for (const key of ["problem", "approach", "scope"] as const) {
    const v = obj[key];
    if (typeof v !== "string" || !v.trim()) violations.push(`conclusion.${key}（必填非空字符串）`);
  }
  for (const key of ["estimate", "verify", "risk"] as const) {
    if (obj[key] !== undefined && typeof obj[key] !== "string") violations.push(`conclusion.${key}（存在时必须为字符串）`);
  }
  violations.push(...openDecisionsViolations(obj["open_decisions"]));
  return violations;
}

/** 按固定键序归一六字段；缺省的可选字段归一为空串（保证 metadata JSON 字符串稳定）。
 *  open_decisions 仅在形状全合法且非空时随块保留（值 trim 归一；空数组/非法形状不携带——
 *  非法形状由 conclusionViolations 先行拦截，此处防御性不落脏值）。 */
export function normalizeConclusion(c: Record<string, unknown>): AnalysisConclusion {
  const pick = (key: string): string => (typeof c[key] === "string" ? (c[key] as string) : "");
  const out: AnalysisConclusion = {
    problem: pick("problem"),
    approach: pick("approach"),
    scope: pick("scope"),
    estimate: pick("estimate"),
    verify: pick("verify"),
    risk: pick("risk"),
  };
  const od = c["open_decisions"];
  if (Array.isArray(od) && od.length > 0 && openDecisionsViolations(od).length === 0) {
    out.open_decisions = (od as Array<Record<string, unknown>>).map((o) => ({
      question: (o.question as string).trim(),
      options: (o.options as string[]).map((x) => x.trim()),
      ...(typeof o.default === "string" && o.default.trim() ? { default: o.default.trim() } : {}),
    }));
  }
  return out;
}
