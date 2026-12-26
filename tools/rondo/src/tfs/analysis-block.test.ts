/**
 * analysis-block.ts 单测（D15，方案 §10-D15-次选；P7 幂等/原文保留的纯函数锚点）。
 * 真机字段写入行为见 2026-11-30 P2–P5 探针（270243）与方案探针表。
 * 2026-12-04：哈希基准改文本级 sha256t（TFS 保存解码 HTML 实体实锤，271562 探针链）——
 * 本文件含 271562 误报人工编辑的复现回归。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  ANALYSIS_END,
  ANALYSIS_START,
  MAX_BLOCK_CHARS,
  analysisHash,
  analysisTextHash,
  blockText,
  buildAnalysisBlock,
  conclusionViolations,
  normalizeConclusion,
  openDecisionsViolations,
  parseAnalysisBlock,
  parseAnalysisFacts,
  planAnalysisBlockWrite,
  type AnalysisFacts,
} from "./analysis-block.js";

const facts = (over: Partial<AnalysisFacts> = {}): AnalysisFacts => ({
  serviceAccount: "AI003(DC Copilot) <WINNING\\AI003>",
  source: { repo: "multica-pro", commit: "abc1234" },
  conclusion: {
    problem: "搜索框缺少内容清除按钮",
    approach: "输入框末尾增加清除图标，点击清空关键字并刷新列表",
    scope: "仅前端组件（1 个文件）",
    estimate: "0.5h",
    verify: "手工点击验证清空与列表刷新",
    risk: "无",
  },
  ...over,
});

const ORIGINAL = "<b>一 需求描述</b><br>背景描述：<br><br><b>二 需求分析</b><br>1修改版本：<br>";

/**
 * 复刻 2026-12-04 前旧版写出的存量块：inner 与现版一致（escapeHtml 转义），
 * marker 令牌为 sha256: + 字节级哈希（analysisHash over 转义后 inner）。
 */
const legacy = (b: ReturnType<typeof buildAnalysisBlock>): string =>
  b.html.replace(`sha256t:${b.hash}`, `sha256:${analysisHash(b.source, b.inner)}`);

test("build：canonical 块结构 + 标识字段 + 转义（SA 尖括号不破坏 HTML）", () => {
  const b = buildAnalysisBlock(facts(), { id: 270243, now: "2026-11-30T10:00:00.000Z" });
  assert.ok(b.html.startsWith("<p>【bot 分析｜"));
  assert.ok(b.html.endsWith(`<p>${ANALYSIS_END}</p>`));
  assert.match(b.hash, /^[0-9a-f]{16}$/);
  assert.ok(b.marker.includes("TFS 270243"));
  assert.ok(b.marker.includes("来源 multica-pro@abc1234"));
  assert.ok(b.marker.includes(`sha256t:${b.hash}`), "marker 用文本级哈希令牌 sha256t:");
  assert.ok(b.marker.includes("&lt;WINNING\\AI003&gt;"), "SA 尖括号须转义进 HTML");
  for (const label of ["问题定位", "方案要点", "影响面与改动范围", "规模估算", "verify 建议", "风险"]) {
    assert.ok(b.html.includes(`<b>${label}</b>`), `缺字段 ${label}`);
  }
  assert.equal(b.truncated, false);
});

test("build：同内容不同时间 → hash 稳定（幂等不靠时间戳）", () => {
  const a = buildAnalysisBlock(facts(), { id: 1, now: "2026-11-30T10:00:00.000Z" });
  const b = buildAnalysisBlock(facts(), { id: 1, now: "2026-12-01T00:00:00.000Z" });
  assert.equal(a.hash, b.hash);
  assert.notEqual(a.marker, b.marker);
  assert.equal(planAnalysisBlockWrite(a.html, b).action, "noop");
});

test("build：正文 HTML 转义 + 换行转 <br>", () => {
  const b = buildAnalysisBlock(
    facts({ conclusion: { ...facts().conclusion, problem: "<script>x</script>\n第二行" } }),
    { id: 1 },
  );
  assert.ok(b.html.includes("&lt;script&gt;x&lt;/script&gt;<br>第二行"));
  assert.ok(!b.html.includes("<script>"));
});

test("build：正文中的标识符字面量被中性化，块边界不可被内容伪造", () => {
  const b = buildAnalysisBlock(
    facts({ conclusion: { ...facts().conclusion, problem: `伪造【bot 分析结束】与${ANALYSIS_START}字面量` } }),
    { id: 1 },
  );
  assert.equal(b.html.split(ANALYSIS_END).length - 1, 1, "结束标记只允许真实块尾一处");
  assert.equal(parseAnalysisBlock(b.html).kind, "ok");
});

test("parse：无块 = none；单边/重复标记 = invalid", () => {
  assert.equal(parseAnalysisBlock(ORIGINAL).kind, "none");
  assert.equal(parseAnalysisBlock(`${ORIGINAL}<p>${ANALYSIS_START}AI003｜TFS 1</p>`).kind, "invalid");
  const b = buildAnalysisBlock(facts(), { id: 1 });
  assert.equal(parseAnalysisBlock(`${ORIGINAL}${b.html}${b.html}`).kind, "invalid");
});

test("append：块外人工原文逐字节保留", () => {
  const b = buildAnalysisBlock(facts(), { id: 1 });
  const plan = planAnalysisBlockWrite(ORIGINAL, b);
  assert.equal(plan.action, "append");
  assert.equal(plan.next, ORIGINAL + b.html);
  assert.ok(plan.next.startsWith(ORIGINAL));
  const parsed = parseAnalysisBlock(plan.next);
  assert.equal(parsed.kind, "ok");
  if (parsed.kind === "ok") {
    assert.equal(parsed.block.source, b.source);
    assert.equal(parsed.block.hash, b.hash);
  }
});

test("replace：来源变化 → 仅替换块区间，块外不动", () => {
  const first = buildAnalysisBlock(facts(), { id: 1 });
  const withFirst = `${ORIGINAL}${first.html}<p>尾部人工补充</p>`;
  const second = buildAnalysisBlock(facts({ source: { repo: "multica-pro", commit: "def5678" } }), { id: 1 });
  assert.notEqual(first.hash, second.hash, "哈希含来源令牌——来源变化必须改变哈希");
  const plan = planAnalysisBlockWrite(withFirst, second);
  assert.equal(plan.action, "replace");
  assert.ok(plan.next.startsWith(ORIGINAL));
  assert.ok(plan.next.endsWith("<p>尾部人工补充</p>"));
  assert.ok(plan.next.includes("来源 multica-pro@def5678"));
  assert.ok(!plan.next.includes("来源 multica-pro@abc1234"));
});

test("conflict：同来源不同 hash（人工编辑/旧版产物）→ 停手", () => {
  const b = buildAnalysisBlock(facts(), { id: 1 });
  const edited = b.html.replace("方案要点</b>：输入框末尾增加清除图标", "方案要点</b>：人工改过的方案");
  const plan = planAnalysisBlockWrite(ORIGINAL + edited, b);
  assert.equal(plan.action, "conflict");
  assert.match(plan.reason, /哈希不符/);
});

test("conflict：来源未变但内容更新（无 commit 变化）同样停手", () => {
  const a = buildAnalysisBlock(facts(), { id: 1 });
  const b = buildAnalysisBlock(facts({ conclusion: { ...facts().conclusion, risk: "存在兼容风险" } }), { id: 1 });
  assert.equal(planAnalysisBlockWrite(a.html, b).action, "conflict");
});

// --- 2026-12-04 哈希基准改文本级 sha256t（TFS 保存解码 HTML 实体实锤，271562 探针链） ---

test("blockText：剥标签 / 解码实体 / 压空白", () => {
  assert.equal(blockText("<p><b>方案</b>：$emit(&#39;refresh&#39;)</p><p>第二行</p>"), "方案：$emit('refresh')\n第二行");
  assert.equal(blockText("a<br>b<br/>c"), "a\nb\nc");
  assert.equal(blockText("  多  空白\t\t压缩  "), "多 空白 压缩");
  assert.equal(blockText("a&amp;amp;b"), "a&amp;b", "&amp; 最后解码——&amp;amp; → &amp; 而非 &");
});

test("parse：hashAlgo 识别 sha256t / sha256 双令牌", () => {
  const b = buildAnalysisBlock(facts(), { id: 1 });
  const p1 = parseAnalysisBlock(b.html);
  assert.equal(p1.kind === "ok" && p1.block.hashAlgo, "text");
  const p2 = parseAnalysisBlock(legacy(b));
  assert.equal(p2.kind === "ok" && p2.block.hashAlgo, "byte");
});

test("271562 复现：存量 sha256: 块 + TFS 保存解码 &#39;→' → 不误报人工编辑，同结论重发判 noop", () => {
  const f = facts({ conclusion: { ...facts().conclusion, approach: "点击图标触发 $emit('refresh') 并清空 keyword" } });
  const b = buildAnalysisBlock(f, { id: 271562 });
  const legacyHtml = legacy(b);
  // TFS 2018 保存路径把 &#39; 解码为字面 ' 存储（探针实证）——旧字节级校验从此处开始误报
  const stored = legacyHtml.replace(/&#39;/g, "'");
  assert.notEqual(stored, legacyHtml, "前提：存储字节确实被 TFS 解码");
  const plan = planAnalysisBlockWrite(ORIGINAL + stored, b);
  assert.equal(plan.action, "noop", "旧算法块 + 实体解码不得再误报人工编辑（analysis-block-conflict 自愈）");
  const p = parseAnalysisBlock(stored);
  if (p.kind === "ok" && p.block.source !== null) {
    assert.equal(analysisTextHash(p.block.source, p.block.inner), b.hash, "文本级哈希对实体解码不变");
  }
});

test("文本哈希：新块经 TFS 实体解码（&#39;→'）仍自洽，重发同结论判 noop", () => {
  const f = facts({ conclusion: { ...facts().conclusion, approach: "调用 $emit('refresh') 刷新" } });
  const b = buildAnalysisBlock(f, { id: 1 });
  const stored = b.html.replace(/&#39;/g, "'");
  assert.equal(planAnalysisBlockWrite(stored, b).action, "noop");
});

test("文本哈希：标签重排（<br>→<br/>）与空白抖动不改变判定", () => {
  const f = facts({ conclusion: { ...facts().conclusion, problem: "第一行\n第二行" } });
  const b = buildAnalysisBlock(f, { id: 1 });
  const stored = b.html.replace(/<br>/g, "<br/>");
  assert.equal(planAnalysisBlockWrite(stored, b).action, "noop");
});

test("防线不放松：存量 sha256: 块真被人工编辑 → conflict 停手", () => {
  const b = buildAnalysisBlock(facts(), { id: 1 });
  const edited = legacy(b).replace("输入框末尾增加清除图标", "人工改过的方案");
  const plan = planAnalysisBlockWrite(ORIGINAL + edited, b);
  assert.equal(plan.action, "conflict");
  assert.match(plan.reason, /哈希不符/);
});

test("防线不放松：存量 sha256: 块自洽但新结论内容不同 → conflict（不误判 noop）", () => {
  const a = buildAnalysisBlock(facts(), { id: 1 });
  const b = buildAnalysisBlock(facts({ conclusion: { ...facts().conclusion, risk: "存在兼容风险" } }), { id: 1 });
  const plan = planAnalysisBlockWrite(legacy(a), b);
  assert.equal(plan.action, "conflict");
  assert.match(plan.reason, /文本不符/);
});

test("replace：存量 sha256: 块来源变化 → 替换为新文本级块", () => {
  const b1 = buildAnalysisBlock(facts(), { id: 1 });
  const b2 = buildAnalysisBlock(facts({ source: { repo: "multica-pro", commit: "def5678" } }), { id: 1 });
  const plan = planAnalysisBlockWrite(ORIGINAL + legacy(b1), b2);
  assert.equal(plan.action, "replace");
  assert.ok(plan.next.includes("sha256t:"));
  assert.ok(!plan.next.includes("sha256:"), "旧字节级令牌随块替换一并消失");
});

test("truncation：≤4KB、标签闭合、marker hash 与正文 hash 一致", () => {
  const big = "超长摘要内容".repeat(200); // 1200 字符/字段 → 必超限
  const b = buildAnalysisBlock(
    facts({
      conclusion: {
        problem: big,
        approach: big,
        scope: big,
        estimate: big,
        verify: big,
        risk: big,
      },
      fullRef: big,
    }),
    { id: 1 },
  );
  assert.equal(b.truncated, true);
  assert.ok(b.chars <= MAX_BLOCK_CHARS, `chars=${b.chars}`);
  assert.ok(b.html.includes("已截断"));
  assert.ok(b.html.endsWith(`<p>${ANALYSIS_END}</p>`));
  const parsed = parseAnalysisBlock(b.html);
  assert.equal(parsed.kind, "ok");
  if (parsed.kind === "ok") assert.equal(parsed.block.hash, b.hash, "marker 内 hash 必须等于截断后正文 hash");
  assert.equal(planAnalysisBlockWrite(b.html, b).action, "noop");
});

test("parseAnalysisFacts：合法输入 / 可选 serviceAccount / 非法输入", () => {
  const ok = parseAnalysisFacts(
    JSON.stringify({
      source: { repo: "r", commit: "c", ref: "dev" },
      conclusion: { problem: "p", approach: "a", scope: "s", estimate: "1h", verify: "v", risk: "" },
      fullRef: "MULT-1",
    }),
  );
  assert.equal(ok.serviceAccount, undefined);
  assert.equal(ok.source.ref, "dev");
  assert.equal(ok.fullRef, "MULT-1");

  assert.throws(() => parseAnalysisFacts("{"), /合法 JSON/);
  assert.throws(() => parseAnalysisFacts(JSON.stringify({ source: { repo: "r" }, conclusion: {} })), /source\.commit/);
  assert.throws(
    () => parseAnalysisFacts(JSON.stringify({ serviceAccount: " ", source: { repo: "r", commit: "c" }, conclusion: {} })),
    /serviceAccount/,
  );
  assert.throws(
    () => parseAnalysisFacts(JSON.stringify({ source: { repo: "r", commit: "c" }, conclusion: { problem: "", approach: "a", scope: "s" } })),
    /conclusion\.problem/,
  );
});

// --- 待定问题收口守卫（2026-12-02 v1.1）：open_decisions 契约 ---

test("openDecisionsViolations：缺省/空数组合法；非数组、缺 question、空 options、default 非字符串均非法", () => {
  assert.deepEqual(openDecisionsViolations(undefined), []);
  assert.deepEqual(openDecisionsViolations([]), []);
  assert.deepEqual(openDecisionsViolations([{ question: "选哪个档位", options: ["8px", "12px"], default: "8px" }]), []);
  assert.deepEqual(openDecisionsViolations("x"), ["conclusion.open_decisions（存在时必须为数组）"]);
  assert.ok(openDecisionsViolations([null]).some((v) => v.includes("必须为对象")));
  assert.ok(openDecisionsViolations([{ options: ["a"] }]).some((v) => v.includes("question")));
  assert.ok(openDecisionsViolations([{ question: "q", options: [] }]).some((v) => v.includes("options")));
  assert.ok(openDecisionsViolations([{ question: "q", options: ["a", " "] }]).some((v) => v.includes("options")));
  assert.ok(openDecisionsViolations([{ question: "q", options: ["a"], default: 1 }]).some((v) => v.includes("default")));
});

test("conclusionViolations：open_decisions 并入结论校验（fail-closed 依据）", () => {
  const base = { problem: "p", approach: "a", scope: "s" };
  assert.deepEqual(conclusionViolations({ ...base, open_decisions: [{ question: "q", options: ["a"] }] }), []);
  assert.ok(conclusionViolations({ ...base, open_decisions: [{ question: "q" }] }).some((v) => v.includes("open_decisions[0].options")));
});

test("normalizeConclusion：合法 open_decisions 随块保留且 trim 归一；空数组/非法形状不携带", () => {
  const withOd = normalizeConclusion({
    problem: "p", approach: "a", scope: "s",
    open_decisions: [{ question: " 选哪个 ", options: [" A ", "B"], default: " A " }],
  });
  assert.deepEqual(withOd.open_decisions, [{ question: "选哪个", options: ["A", "B"], default: "A" }]);
  const empty = normalizeConclusion({ problem: "p", approach: "a", scope: "s", open_decisions: [] });
  assert.equal(empty.open_decisions, undefined, "空数组 = 无未决项，不落键（metadata JSON 稳定）");
  const dirty = normalizeConclusion({ problem: "p", approach: "a", scope: "s", open_decisions: [{ question: "q" }] });
  assert.equal(dirty.open_decisions, undefined, "非法形状不落脏值（conclusionViolations 已先行拦截）");
  const none = normalizeConclusion({ problem: "p", approach: "a", scope: "s" });
  assert.equal(none.open_decisions, undefined);
  assert.deepEqual(Object.keys(none), ["problem", "approach", "scope", "estimate", "verify", "risk"], "无未决项时键序与旧版逐字节一致");
});
