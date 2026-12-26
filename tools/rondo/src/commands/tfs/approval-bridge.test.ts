/**
 * approval-bridge.ts 单测（bot 自动跑方案 §10-D10 + A18②③ + 开发计划阶段 3.1）。
 * 覆盖：A18③ 归一化（rondo marked HTML / 网页端裸文本 / 负样本「批准。」/ mention 评论）；
 * parseUpdates 字段路径与 9999 哨兵剔除；findTagMarkTime（P11 打标时刻）；
 * planApprovalDecision 三守卫②③（批准/不批准/模糊 wait/超时/作者排除/改主意取最新/同评论兼有保守取 reject）；
 * planReviewRequest（hold/blocked 停手、回寄缺失 fail、三步幂等、评论闸）；
 * 状态守卫与终态残留清理（isActiveTfsState / planTerminalReviewCleanup，2026-12-08）；
 * mapVerifyAgentRequired / findExistingMirror；
 * v1.6 答复批准快道：planAnswerApproval（mark 判定 / owner 排除 / rev 比较 / 多轮取最后 mark）+
 * buildAnswerMirrorComment / findExistingAnswerMirror（与批准镜像前缀互斥）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAnalysisPublishFacts,
  buildAnswerMirrorComment,
  buildApproveMirrorComment,
  buildAutoApproveComment,
  buildAutoReleaseComment,
  buildBridgeEscalationComment,
  buildOpenDecisionsComment,
  buildPolicyNote,
  buildQuestionMirrorComment,
  buildReviewRequestComment,
  commentsAfterMark,
  findExistingAnswerMirror,
  findExistingAutoRelease,
  findExistingMirror,
  findTagMarkTime,
  holdSuspendedMs,
  humanizePolicyReason,
  isQuestionMirrorComment,
  isActiveTfsState,
  mapVerifyAgentRequired,
  normalizeCommentLines,
  planAnswerApproval,
  planApprovalDecision,
  planApprovalScanGate,
  planOpenDecisions,
  planQuestionMirror,
  planReviewRequest,
  planTerminalReviewCleanup,
  publishAnalysisConclusion,
  REVIEW_TAG,
} from "./approval-bridge.js";
import { FailError as TfsFailError, UnknownError as TfsUnknownError } from "../../tfs/client.js";
import { parseUpdates } from "../../tfs/api/workitem.js";

const HUMAN = "lintao(林涛) <WINNING\\lintao>";
const SA = "AI003(DC Copilot) <WINNING\\AI003>";
const MARK = "2026-11-27T08:00:00.000Z";
const NOW = "2026-11-27T09:00:00.000Z";

// --- A18③ 归一化 ---

test("归一化：rondo marked HTML 产出（<p>包裹）按行拆解", () => {
  assert.deepEqual(normalizeCommentLines("<p>批准</p>"), ["批准"]);
  assert.deepEqual(normalizeCommentLines("<p>看一下</p><p>批准</p>"), ["看一下", "批准"]);
});

test("归一化：网页端裸文本与 <br> 软换行（软换行并入同段，折算行后整行匹配）", () => {
  assert.deepEqual(normalizeCommentLines("批准"), ["批准"]);
  // A18③：markdown 软换行不产生新段落——「看一下\n批准」在同 <p> 内以 <br> 或字面换行分隔
  assert.deepEqual(normalizeCommentLines("<p>看一下<br>批准</p>"), ["看一下", "批准"]);
});

test("归一化：负样本「批准。」不是整行批准；实体与 &nbsp; 反转义", () => {
  assert.notDeepEqual(normalizeCommentLines("<p>批准。</p>"), ["批准"]);
  assert.deepEqual(normalizeCommentLines("<p>a&lt;b &amp;&amp;&nbsp;c</p>"), ["a<b && c"]);
});

test("归一化：mention 评论剥标签后保留可见文本", () => {
  const html = `<p><a href="mailto:WINNING\\lintao" data-vss-mention="version:1.0">@lintao(林涛)</a> 批准</p>`;
  assert.deepEqual(normalizeCommentLines(html), ["@lintao(林涛) 批准"], "mention 与批准同行 ≠ 整行批准");
});

// --- parseUpdates / findTagMarkTime / commentsAfterMark ---

function updatesBody(entries: Array<Record<string, unknown>>): string {
  return JSON.stringify({ count: entries.length, value: entries });
}

test("parseUpdates：字段路径（revisedBy.name / ChangedDate.newValue / History.newValue / Tags old+new）", () => {
  const body = updatesBody([
    { rev: 1, revisedBy: { name: HUMAN }, revisedDate: "9999-01-01T00:00:00Z", fields: { "System.ChangedDate": { newValue: MARK }, "System.Tags": { oldValue: "AI-AUTO-DEV", newValue: `AI-AUTO-DEV; ${REVIEW_TAG}` } } },
    { rev: 2, revisedBy: { name: "lintao(林涛)" }, fields: { "System.ChangedDate": { newValue: "2026-11-27T08:30:00.000Z" }, "System.History": { newValue: "<p>批准</p>" } } },
  ]);
  const us = parseUpdates(body);
  assert.equal(us.length, 2);
  assert.equal(us[0].author, HUMAN);
  assert.equal(us[0].at, MARK, "9999 哨兵 revisedDate 不可用，取 ChangedDate.newValue");
  assert.equal(us[1].historyNew, "<p>批准</p>");
  assert.equal(us[1].tagsNew, undefined, "无 tags 变化的修订不带 tagsNew");
});

test("findTagMarkTime：取最近一次引入 review 标的修订时刻；重复打摘取最新", () => {
  const us = parseUpdates(updatesBody([
    { rev: 1, fields: { "System.ChangedDate": { newValue: "2026-11-27T07:00:00.000Z" }, "System.Tags": { oldValue: "", newValue: REVIEW_TAG } } },
    { rev: 2, fields: { "System.ChangedDate": { newValue: "2026-11-27T07:30:00.000Z" }, "System.Tags": { oldValue: REVIEW_TAG, newValue: "" } } },
    { rev: 3, fields: { "System.ChangedDate": { newValue: MARK }, "System.Tags": { oldValue: "", newValue: `x; ${REVIEW_TAG}` } } },
  ]));
  assert.equal(findTagMarkTime(us, REVIEW_TAG), MARK, "摘过又打 → 以最新引入为准");
  assert.equal(findTagMarkTime(us, "multica:hold"), null);
});

test("commentsAfterMark：只取打标时刻之后带 History 增量的评论并归一化", () => {
  const us = parseUpdates(updatesBody([
    { rev: 1, revisedBy: { name: HUMAN }, fields: { "System.ChangedDate": { newValue: "2026-11-27T07:59:00.000Z" }, "System.History": { newValue: "<p>打标前的批准</p>" } } },
    { rev: 2, revisedBy: { name: "lintao(林涛)" }, fields: { "System.ChangedDate": { newValue: "2026-11-27T08:30:00.000Z" }, "System.History": { newValue: "<p>批准</p>" } } },
    { rev: 3, revisedBy: { name: "lintao(林涛)" }, fields: { "System.ChangedDate": { newValue: "2026-11-27T08:31:00.000Z" }, "System.Tags": { oldValue: "a", newValue: "a;b" } } },
  ]));
  const cs = commentsAfterMark(us, MARK);
  assert.equal(cs.length, 1, "打标前评论与无评论修订都排除");
  assert.deepEqual(cs[0].lines, ["批准"]);
});

// --- planApprovalDecision（守卫②③ + 不批准/超时） ---

const C = (author: string, at: string, ...lines: string[]) => ({ author, at, lines });

test("批准：本人整行「批准」→ approve", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "批准")] });
  assert.equal(d.action, "approve");
});

test("守卫②：SA/他人评论一律排除（哪怕写着整行批准）", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [C(SA, "2026-11-27T08:30:00.000Z", "批准"), C("wangwh(汪文汉)", "2026-11-27T08:31:00.000Z", "批准")] });
  assert.equal(d.action, "wait");
  assert.match((d as { reason: string }).reason, /他人评论 2 条已排除/);
});

test("守卫③：模糊语义不触发（「批准但把 X 改掉」「批准。」→ wait 等超时转人工）", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "批准但把 X 改掉"), C("lintao(林涛)", "2026-11-27T08:31:00.000Z", "批准。")] });
  assert.equal(d.action, "wait");
});

test("不批准：行首「不批准」→ reject（可带原因）", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "不批准：缺验收标准")] });
  assert.equal(d.action, "reject");
  assert.deepEqual((d as { comment: { lines: string[] } }).comment.lines, ["不批准：缺验收标准"]);
});

test("分析不合理：行首「分析不合理」→ reject（D13 镜像同义词）", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "分析不合理：方案没覆盖迁移")] });
  assert.equal(d.action, "reject");
});

test("分析不合理：句中提及（非行首）→ wait，不误升级", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "这段分析不合理的地方能不能展开")] });
  assert.equal(d.action, "wait");
});

test("改主意：多条决定评论取最新（先批准后不批准 → reject）", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "批准"), C("lintao(林涛)", "2026-11-27T08:45:00.000Z", "不批准")] });
  assert.equal(d.action, "reject");
});

test("同评论兼有批准整行与不批准行 → 保守取 reject", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "批准", "不批准")] });
  assert.equal(d.action, "reject");
});

test("超时：无决定评论且超过 timeoutHours → timeout；未超 → wait", () => {
  const late = "2026-11-28T09:00:00.000Z"; // 25h 后
  const d1 = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: late, timeoutHours: 24, comments: [] });
  assert.equal(d1.action, "timeout");
  const d2 = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: late, timeoutHours: 24, comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "再看看")] });
  assert.equal(d2.action, "timeout", "模糊评论不阻断超时");
  const d3 = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, comments: [] });
  assert.equal(d3.action, "wait");
});

test("关键词可配：approval_keyword 自定义生效", () => {
  const d = planApprovalDecision({ assignedTo: HUMAN, markedAt: MARK, now: NOW, timeoutHours: 24, approveKeyword: "同意", comments: [C("lintao(林涛)", "2026-11-27T08:30:00.000Z", "批准"), C("lintao(林涛)", "2026-11-27T08:31:00.000Z", "同意")] });
  assert.equal(d.action, "approve", "「批准」非配置词不命中，「同意」命中");
});

// --- planReviewRequest ---

test("送出：处女态 → 三步全做（打标+评论+回派）", () => {
  const d = planReviewRequest({ tags: ["AI-AUTO-DEV"], assignedTo: SA, returnTo: HUMAN, historyHasRequest: false });
  assert.deepEqual(d, { action: "send", addReview: true, needComment: true, reassign: true, changed: true });
});

test("送出：hold / blocked 在位 → skip 停手（人的刹车最高权威）", () => {
  assert.equal(planReviewRequest({ tags: ["multica:hold"], assignedTo: SA, returnTo: HUMAN, historyHasRequest: false }).action, "skip");
  assert.equal(planReviewRequest({ tags: ["multica:blocked"], assignedTo: SA, returnTo: HUMAN, historyHasRequest: false }).action, "skip");
});

test("送出：回寄地址缺失 → fail（停手不猜）", () => {
  const d = planReviewRequest({ tags: [], assignedTo: SA, returnTo: undefined, historyHasRequest: false });
  assert.equal(d.action, "fail");
});

test("送出幂等：标已在 + 评论已留 + 已回派 → changed:false 全 NOOP", () => {
  const d = planReviewRequest({ tags: [REVIEW_TAG], assignedTo: HUMAN, returnTo: HUMAN, historyHasRequest: true });
  assert.deepEqual(d, { action: "send", addReview: false, needComment: false, reassign: false, changed: false });
});

test("送出部分恢复：标已打但评论未留（崩在中间）→ 只补评论与回派", () => {
  const d = planReviewRequest({ tags: [REVIEW_TAG], assignedTo: SA, returnTo: HUMAN, historyHasRequest: false });
  assert.deepEqual(d, { action: "send", addReview: false, needComment: true, reassign: true, changed: true });
});

// --- TFS 状态守卫 + 终态残留清理（2026-12-08，TFS 272202 实证） ---

test("isActiveTfsState：活动白名单三态 true；终态/未知/空 false（fail-safe）", () => {
  for (const s of ["已建议", "已分析", "活动"]) assert.equal(isActiveTfsState(s), true, s);
  for (const s of ["已关闭", "已解决", "已移除", "Closed", "", " ", null, undefined]) {
    assert.equal(isActiveTfsState(s as string | null | undefined), false, String(s));
  }
});

test("planTerminalReviewCleanup：终态 + review 在位 → 只摘 review", () => {
  assert.deepEqual(planTerminalReviewCleanup({ state: "已关闭", tags: ["AI-AUTO-DEV", REVIEW_TAG] }), { action: "clean" });
  assert.deepEqual(planTerminalReviewCleanup({ state: "已解决", tags: [REVIEW_TAG] }), { action: "clean" });
});

test("planTerminalReviewCleanup：状态已回活动态（回核竞态）→ skip 保留标", () => {
  const d = planTerminalReviewCleanup({ state: "活动", tags: [REVIEW_TAG] });
  assert.equal(d.action, "skip");
  assert.match((d as { reason: string }).reason, /活动态/);
});

test("planTerminalReviewCleanup：review 不在位 → skip（无需清理，保持幂等零写）", () => {
  assert.equal(planTerminalReviewCleanup({ state: "已关闭", tags: ["AI-AUTO-DEV"] }).action, "skip");
});

test("planTerminalReviewCleanup：state 空 → fail-closed skip（读不到不摘）", () => {
  const d = planTerminalReviewCleanup({ state: "", tags: [REVIEW_TAG] });
  assert.equal(d.action, "skip");
  assert.match((d as { reason: string }).reason, /fail-closed/);
});

// --- hold 刹车（2026-12-07 方案）：holdSuspendedMs / heldMs / planApprovalScanGate ---

const TU = (rev: number, at: string, tagsOld: string, tagsNew: string) => ({ rev, author: HUMAN, at, tagsOld, tagsNew });

test("holdSuspendedMs：单段加→摘按重叠计；多段累加；未摘算到 now", () => {
  const updates = [
    TU(1, "2026-11-27T07:30:00.000Z", "", `AI-AUTO-DEV; ${REVIEW_TAG}`),
    TU(2, "2026-11-27T08:00:00.000Z", `AI-AUTO-DEV; ${REVIEW_TAG}`, `AI-AUTO-DEV; ${REVIEW_TAG}; multica:hold`),
    TU(3, "2026-11-27T09:00:00.000Z", `AI-AUTO-DEV; ${REVIEW_TAG}; multica:hold`, `AI-AUTO-DEV; ${REVIEW_TAG}`),
    TU(4, "2026-11-27T10:00:00.000Z", `AI-AUTO-DEV; ${REVIEW_TAG}`, `AI-AUTO-DEV; ${REVIEW_TAG}; MULTICA:HOLD`),
  ];
  assert.equal(holdSuspendedMs(updates, "2026-11-27T07:00:00.000Z", "2026-11-27T12:00:00.000Z"), 3 * 3600_000, "1h + 2h，大小写不敏感");
  assert.equal(holdSuspendedMs(updates, "2026-11-27T08:30:00.000Z", "2026-11-27T12:00:00.000Z"), 2.5 * 3600_000, "起点落在第一段内按裁剪计");
});

test("holdSuspendedMs：hold 早于起点 → 从起点起算；时间缺失的段不计入；now≤since → 0", () => {
  const updates = [
    TU(1, "2026-11-27T06:00:00.000Z", "", "multica:hold"),
    TU(2, "2026-11-27T09:00:00.000Z", "multica:hold", ""),
  ];
  assert.equal(holdSuspendedMs(updates, "2026-11-27T07:00:00.000Z", "2026-11-27T10:00:00.000Z"), 2 * 3600_000);
  assert.equal(holdSuspendedMs(updates, "2026-11-27T09:30:00.000Z", "2026-11-27T10:00:00.000Z"), 0);
  assert.equal(holdSuspendedMs(updates, "2026-11-27T10:00:00.000Z", "2026-11-27T09:00:00.000Z"), 0);
  const noAt = [{ rev: 1, author: HUMAN, at: "", tagsOld: "", tagsNew: "multica:hold" }];
  assert.equal(holdSuspendedMs(noAt, "2026-11-27T07:00:00.000Z", "2026-11-27T10:00:00.000Z"), 0, "时间缺失 → 不冻结（保守方向）");
});

test("planApprovalDecision + heldMs：hold 时长冻结超时；评论过滤仍按原打标时刻", () => {
  const late = "2026-11-28T09:00:00.000Z"; // 打标后 25h
  const base = { assignedTo: HUMAN, markedAt: MARK, now: late, timeoutHours: 24 };
  assert.equal(planApprovalDecision({ ...base, comments: [] }).action, "timeout");
  const held = planApprovalDecision({ ...base, heldMs: 2 * 3600_000, comments: [] });
  assert.equal(held.action, "wait", "25h - 2h hold = 23h < 24h");
  assert.match((held as { reason: string }).reason, /hold 暂停 120min 不计/);
  assert.equal(
    planApprovalDecision({ ...base, heldMs: 2 * 3600_000, comments: [C("lintao(林涛)", "2026-11-27T10:00:00.000Z", "批准")] }).action,
    "approve",
    "hold 期间写的批准解除后仍生效",
  );
});

test("planApprovalScanGate：review 缺失/作者非 owner → skip；回寄缺失 → fail；hold 在位 → skip；全与 → process", () => {
  assert.equal(planApprovalScanGate({ tags: [REVIEW_TAG], assignedTo: HUMAN, returnTo: HUMAN }).action, "process");
  assert.equal(planApprovalScanGate({ tags: ["AI-AUTO-DEV"], assignedTo: HUMAN, returnTo: HUMAN }).action, "skip");
  assert.equal(planApprovalScanGate({ tags: [REVIEW_TAG], assignedTo: SA, returnTo: HUMAN }).action, "skip");
  assert.equal(planApprovalScanGate({ tags: [REVIEW_TAG], assignedTo: HUMAN, returnTo: undefined }).action, "fail");
  const held = planApprovalScanGate({ tags: [REVIEW_TAG, "multica:hold"], assignedTo: HUMAN, returnTo: HUMAN });
  assert.equal(held.action, "skip");
  assert.match((held as { reason: string }).reason, /multica:hold 在位/);
});

// --- 辅助函数 ---

test("mapVerifyAgentRequired：required→true / not_required→false / 缺失与脏值→null 不猜", () => {
  assert.equal(mapVerifyAgentRequired("required"), true);
  assert.equal(mapVerifyAgentRequired("not_required"), false);
  assert.equal(mapVerifyAgentRequired(undefined), null);
  assert.equal(mapVerifyAgentRequired("maybe"), null);
});

test("findExistingMirror：按作者+时间戳头行复用既有镜像；多条 → UNKNOWN", () => {
  const at = "2026-11-27T08:30:00.000Z";
  const content = buildApproveMirrorComment({ tfsId: "269563", author: HUMAN, at, lines: ["批准"] });
  assert.equal(findExistingMirror([{ id: "c1", content }], { author: HUMAN, at }), "c1");
  assert.equal(findExistingMirror([{ id: "c1", content }], { author: HUMAN, at: "2026-11-27T09:00:00.000Z" }), null);
  assert.throws(() => findExistingMirror([{ id: "c1", content }, { id: "c2", content }], { author: HUMAN, at }), /无法唯一认领/);
});

test("评论模板要素：待批含批准方式与超时；升级评论 reject/timeout 两态；镜像含审计锚", () => {
  const req = buildReviewRequestComment({ tfsId: "269563", workspaceId: "ws", issueId: "i1", timeoutHours: 24, approveKeyword: "批准", rejectKeywords: ["不批准", "分析不合理"] });
  assert.match(req, /【bot 待批】/);
  assert.match(req, /整行「批准」/);
  assert.match(req, /24h/);
  const esc1 = buildBridgeEscalationComment({ kind: "reject", tfsId: "269563", markedAt: MARK, timeoutHours: 24, rejectBy: HUMAN, rejectAt: NOW, rejectLines: ["不批准：缺验收标准"] });
  assert.match(esc1, /审批未通过/);
  assert.match(esc1, /不批准：缺验收标准/);
  assert.match(esc1, /multica:blocked/);
  const esc2 = buildBridgeEscalationComment({ kind: "timeout", tfsId: "269563", markedAt: MARK, timeoutHours: 24 });
  assert.match(esc2, /审批桥超时/);
  const mirror = buildApproveMirrorComment({ tfsId: "269563", author: HUMAN, at: NOW, lines: ["批准"] });
  assert.match(mirror, /【TFS 批准镜像】/);
  assert.match(mirror, new RegExp(`评论作者：${HUMAN.replace(/[()\\]/g, "\\$&")}；时间：2026-11-27T09:00:00\\.000Z`));
});

// --- D15 结论发布（桥接线） ---

const COMMIT = "a".repeat(40);
const SOURCE_META = JSON.stringify({
  repo_url: "http://tfs.example/tfs/WINNING/Project/_git/app",
  branch: "dev",
  commit: COMMIT,
  change_ref: "x-123",
});
const CONCLUSION_META = JSON.stringify({
  problem: "问题定位",
  approach: "方案要点",
  scope: "影响面",
  estimate: "规模估算",
  verify: "verify 建议",
  risk: "风险",
});

function meta(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    "analysis.change_ref": "x-123",
    "analysis.source": SOURCE_META,
    "analysis.conclusion": CONCLUSION_META,
    ...overrides,
  };
}

test("buildAnalysisPublishFacts：完整 metadata → facts（repo basename/ref/commit/SA/fullRef）", () => {
  const built = buildAnalysisPublishFacts(meta(), "issue-1", SA);
  assert.ok("facts" in built);
  if (!("facts" in built)) return;
  assert.equal(built.facts.serviceAccount, SA);
  assert.deepEqual(built.facts.source, { repo: "app", ref: "dev", commit: COMMIT });
  assert.equal(built.facts.conclusion.problem, "问题定位");
  assert.equal(built.facts.conclusion.risk, "风险");
  assert.match(built.facts.fullRef ?? "", /Issue issue-1/);
  assert.match(built.facts.fullRef ?? "", /x-123/);
});

test("buildAnalysisPublishFacts：可选字段缺省归一为空串", () => {
  const built = buildAnalysisPublishFacts(
    meta({ "analysis.conclusion": JSON.stringify({ problem: "p", approach: "a", scope: "s" }) }),
    "issue-1",
    SA,
  );
  assert.ok("facts" in built);
  if (!("facts" in built)) return;
  assert.deepEqual(built.facts.conclusion, { problem: "p", approach: "a", scope: "s", estimate: "", verify: "", risk: "" });
});

test("buildAnalysisPublishFacts：前置缺失/非法一律 skip（软契约，不阻断送批）", () => {
  const sa = buildAnalysisPublishFacts(meta(), "issue-1", "  ");
  assert.ok("skip" in sa && /service_account/.test(sa.skip));

  const noSource = buildAnalysisPublishFacts(meta({ "analysis.source": undefined }), "issue-1", SA);
  assert.ok("skip" in noSource && /analysis\.source/.test(noSource.skip));

  const badSourceJson = buildAnalysisPublishFacts(meta({ "analysis.source": "{oops" }), "issue-1", SA);
  assert.ok("skip" in badSourceJson && /analysis\.source 非法/.test(badSourceJson.skip));

  const shortCommit = buildAnalysisPublishFacts(
    meta({ "analysis.source": JSON.stringify({ repo_url: "http://h/_git/r", branch: "dev", commit: "abc", change_ref: "x-123" }) }),
    "issue-1",
    SA,
  );
  assert.ok("skip" in shortCommit && /analysis\.source 非法/.test(shortCommit.skip));

  const noConclusion = buildAnalysisPublishFacts(meta({ "analysis.conclusion": undefined }), "issue-1", SA);
  assert.ok("skip" in noConclusion && /analysis\.conclusion/.test(noConclusion.skip));

  const badConclusionJson = buildAnalysisPublishFacts(meta({ "analysis.conclusion": "{oops" }), "issue-1", SA);
  assert.ok("skip" in badConclusionJson && /不是合法 JSON/.test(badConclusionJson.skip));

  const missingProblem = buildAnalysisPublishFacts(
    meta({ "analysis.conclusion": JSON.stringify({ approach: "a", scope: "s" }) }),
    "issue-1",
    SA,
  );
  assert.ok("skip" in missingProblem && /conclusion\.problem/.test(missingProblem.skip));
});

test("publishAnalysisConclusion：PASS 折叠、dry-run 与参数透传", async () => {
  const seen: Array<{ facts: unknown; opts: { id: number; serviceAccount?: string; dryRun?: boolean; project?: string } }> = [];
  const out = await publishAnalysisConclusion(
    { built: buildAnalysisPublishFacts(meta(), "issue-1", SA), tfsId: 270243, serviceAccount: SA, dryRun: true },
    async (facts, opts) => {
      seen.push({ facts, opts });
      return { mode: "field", changed: false, wouldChange: true };
    },
  );
  assert.equal(out.result, "PASS");
  assert.equal(out.mode, "field");
  assert.equal(out.wouldChange, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].opts.id, 270243);
  assert.equal(seen[0].opts.serviceAccount, SA);
  assert.equal(seen[0].opts.dryRun, true);
});

test("publishAnalysisConclusion：FAIL/UNKNOWN/其它 Error 均折叠不抛出；skip 不调用 impl", async () => {
  const built = buildAnalysisPublishFacts(meta(), "issue-1", SA);
  const call = (builtValue: Parameters<typeof publishAnalysisConclusion>[0]["built"], impl: () => Promise<Record<string, unknown>>) =>
    publishAnalysisConclusion(
      { built: builtValue, tfsId: 270243, serviceAccount: SA, dryRun: false },
      impl,
    );

  const fail = await call(built, async () => { throw new TfsFailError("boom"); });
  assert.equal(fail.result, "FAIL");
  assert.equal(fail.reason, "boom");

  const unknown = await call(built, async () => { throw new TfsUnknownError("boom"); });
  assert.equal(unknown.result, "UNKNOWN");
  assert.equal(unknown.reason, "boom");

  const other = await call(built, async () => { throw new Error("kaboom"); });
  assert.equal(other.result, "FAIL");

  let called = 0;
  const skipped = await call({ skip: "analysis.conclusion 缺失" }, async () => { called++; return {}; });
  assert.deepEqual(skipped, { result: "SKIPPED", reason: "analysis.conclusion 缺失" });
  assert.equal(called, 0);
});

test("publishAnalysisConclusion：Bug 评论模式结果原样折叠", async () => {
  const out = await publishAnalysisConclusion(
    { built: buildAnalysisPublishFacts(meta(), "issue-1", SA), tfsId: 260353, serviceAccount: SA, dryRun: false },
    async () => ({ mode: "comment", changed: true, commentRev: 7 }),
  );
  assert.equal(out.result, "PASS");
  assert.equal(out.mode, "comment");
  assert.equal(out.commentRev, 7);
});

// --- D9 自动批：policy 附注与评论模板/幂等查重 ---

test("buildPolicyNote：off → null；命中按 enabled 分预检/自动；未命中原因转人话", () => {
  assert.equal(buildPolicyNote({ decision: "off", reason: "no file" }, false), null);
  const shadow = buildPolicyNote({ decision: "auto_approve", tier: "corrective", reasons: ["r"], policy_version: "1.0.0", force_verify_agent: false }, false);
  assert.ok(shadow?.includes("自动批准预检") && shadow.includes("低风险修正") && !shadow.includes("影子"));
  const active = buildPolicyNote({ decision: "auto_approve", tier: "corrective", reasons: ["r"], policy_version: "1.0.0", force_verify_agent: false }, true);
  assert.ok(active?.includes("自动批准预检") && active.includes("低风险修正") && !active.includes("尚未启用"));
  const miss = buildPolicyNote({ decision: "human_required", reasons: ["规模超阈值"], policy_version: "1.0.0" }, true);
  assert.ok(miss?.includes("自动批准预检") && miss.includes("规模超阈值") && miss.includes("转人工批准"));
});

test("humanizePolicyReason：内部键名/术语转审批人可读文案，未知原因原样保留", () => {
  assert.equal(
    humanizePolicyReason("analysis.approval_scope 缺失/非法（声明缺失不放行）"),
    "分析没有附上「改动范围声明」，缺声明的一律不自动放行",
  );
  assert.equal(humanizePolicyReason("声明触碰权限/路由"), "改动涉及权限或路由");
  assert.equal(humanizePolicyReason("规模超阈值（300 行/9 文件 > 200 行/10 文件）"), "改动规模超过自动批准上限（300 行/9 文件 > 200 行/10 文件）");
  assert.equal(humanizePolicyReason("change_kind（缺失）不可判定"), "分析没有标注改动类型，无法自动判定");
  assert.equal(humanizePolicyReason("自定义原因"), "自定义原因");
  const line = buildPolicyNote({ decision: "human_required", reasons: ["analysis.approval_scope 缺失/非法（声明缺失不放行）"], policy_version: "1.0.0" }, false);
  assert.equal(line, "自动批准预检：本项不符合自动批准条件（原因：分析没有附上「改动范围声明」，缺声明的一律不自动放行）。本次仍请人工批准。");
});

test("buildAutoApproveComment：块标记 + 命中依据 + 否决窗 + 双关键词说明", () => {
  const c = buildAutoApproveComment({
    tfsId: "270243", workspaceId: "ws", issueId: "i1", tier: "corrective",
    reasons: ["tier=corrective：仓库 1/1"], policyVersion: "1.0.0", pendingUntil: "2026-12-02T09:30:00.000Z",
    approveKeyword: "批准", rejectKeywords: ["不批准", "分析不合理"],
  });
  assert.ok(c.startsWith("【bot 自动批准】"));
  assert.ok(c.includes("policy v1.0.0，tier corrective"));
  assert.ok(c.includes("2026-12-02T09:30:00.000Z"));
  assert.ok(c.includes("「不批准：<原因>」") && c.includes("整行「批准」立即生效"));
});

test("buildAutoReleaseComment + findExistingAutoRelease：幂等按 pending_until 查重，多条抛 UNKNOWN", () => {
  const c = buildAutoReleaseComment({ tfsId: "270243", tier: "corrective", policyVersion: "1.0.0", pendingUntil: "2026-12-02T09:30:00.000Z", scopeHash: "abc123" });
  assert.ok(c.startsWith("【bot 自动批准生效】"));
  const pending = { tier: "corrective" as const, policy_version: "1.0.0", pending_until: "2026-12-02T09:30:00.000Z", force_verify_agent: false, scope_hash: "abc123", marked_at: "2026-12-02T09:00:00.000Z" };
  assert.equal(findExistingAutoRelease([{ id: "c1", content: c }], pending), "c1");
  assert.equal(findExistingAutoRelease([{ id: "c2", content: "【bot 自动批准生效】\n- 别的窗" }], pending), null);
  assert.throws(() => findExistingAutoRelease([{ id: "a", content: c }, { id: "b", content: c }], pending), /无法唯一认领/);
});

test("buildReviewRequestComment：policyNote 附加在末尾，块标记行不变", () => {
  const base = buildReviewRequestComment({ tfsId: "1", workspaceId: "ws", issueId: "i", timeoutHours: 24, approveKeyword: "批准", rejectKeywords: ["不批准"] });
  const withNote = buildReviewRequestComment({ tfsId: "1", workspaceId: "ws", issueId: "i", timeoutHours: 24, approveKeyword: "批准", rejectKeywords: ["不批准"], policyNote: "自动批准预检：命中 policy" });
  assert.ok(base.startsWith("【bot 待批】") && !base.includes("影子"));
  assert.ok(withNote.startsWith("【bot 待批】") && withNote.endsWith("- 自动批准预检：命中 policy"));
});

// --- 待定问题收口守卫（2026-12-02 v1.1）：planOpenDecisions / openDecisionsHash / buildOpenDecisionsComment ---

test("planOpenDecisions：无 conclusion / JSON 非法 / 无 open_decisions / 空数组 → none（原路径零变化）", () => {
  assert.deepEqual(planOpenDecisions(undefined), { action: "none" });
  assert.deepEqual(planOpenDecisions(""), { action: "none" });
  assert.deepEqual(planOpenDecisions("{"), { action: "none" }, "conclusion JSON 非法 = 旧版分析，不当未决项处理");
  assert.deepEqual(planOpenDecisions(JSON.stringify({ problem: "p", approach: "a", scope: "s" })), { action: "none" });
  assert.deepEqual(planOpenDecisions(JSON.stringify({ problem: "p", approach: "a", scope: "s", open_decisions: [] })), { action: "none" });
});

test("planOpenDecisions：形状非法 → invalid（fail-closed 落人工门，绝不自动批）", () => {
  const v1 = planOpenDecisions(JSON.stringify({ problem: "p", approach: "a", scope: "s", open_decisions: "x" }));
  assert.equal(v1.action, "invalid");
  const v2 = planOpenDecisions(JSON.stringify({ problem: "p", approach: "a", scope: "s", open_decisions: [{ question: "q" }] }));
  assert.equal(v2.action, "invalid");
  if (v2.action === "invalid") assert.match(v2.reason, /options/);
  const v3 = planOpenDecisions(JSON.stringify({ problem: "p", approach: "a", scope: "s", open_decisions: [{ options: ["a"] }] }));
  assert.equal(v3.action, "invalid");
});

test("planOpenDecisions：有效未决项 → question（含哈希锚点；内容同则哈希同，键序差异不影响）", () => {
  const od = [{ question: "卡片间距档位", options: ["8px 紧凑", "12px 常规"], default: "8px 紧凑" }];
  const v = planOpenDecisions(JSON.stringify({ problem: "p", approach: "a", scope: "s", open_decisions: od }));
  assert.equal(v.action, "question");
  if (v.action !== "question") return;
  assert.equal(v.questions.length, 1);
  assert.match(v.hash, /^[0-9a-f]{64}$/);
  const v2 = planOpenDecisions(JSON.stringify({ problem: "p2", approach: "a2", scope: "s2", open_decisions: od }));
  if (v2.action === "question") assert.equal(v2.hash, v.hash, "哈希只锚 open_decisions 内容，与六字段无关");
  const v3 = planOpenDecisions(JSON.stringify({ problem: "p", approach: "a", scope: "s", open_decisions: [{ question: "换问题", options: ["a"] }] }));
  if (v3.action === "question") assert.notEqual(v3.hash, v.hash, "内容变则哈希变（部分答复后的剩余项重新锚定）");
});

test("buildOpenDecisionsComment：块标记 + 问题/选项/默认建议 + 双通道答复指引 + 处置说明", () => {
  const c = buildOpenDecisionsComment({
    tfsId: "270889", workspaceId: "ws-1", issueId: "iss-1", returnTo: "lintao(林涛) <WINNING\\lintao>",
    questions: [
      { question: "卡片间距采用哪个档位", options: ["8px 紧凑", "12px 常规"], default: "8px 紧凑" },
      { question: "是否保留旧入口", options: ["保留", "下线"] },
    ],
  });
  assert.ok(c.startsWith("【bot 待定】"), "块标记是 History 查重闸");
  assert.match(c, /含 2 项待定问题/);
  assert.match(c, /1\. 卡片间距采用哪个档位/);
  assert.match(c, /选项：8px 紧凑 \/ 12px 常规/);
  assert.match(c, /默认建议：8px 紧凑/);
  assert.match(c, /2\. 是否保留旧入口/);
  assert.match(c, /multica:question/);
  assert.match(c, /multica:blocked/);
  assert.match(c, /在人工作区 Issue 评论答复/);
  assert.match(c, /未送审批门/);
});

test("buildOpenDecisionsComment：处置行含回派 owner（v1.4——不回派人工作区 @me 拿不到本项）", () => {
  const c = buildOpenDecisionsComment({
    tfsId: "270968", workspaceId: "ws-2", issueId: "iss-2", returnTo: "lintao(林涛) <WINNING\\lintao>",
    questions: [{ question: "间距基准", options: ["12px 紧凑", "16px 默认"], default: "12px 紧凑" }],
  });
  assert.match(c, /已回派给 lintao\(林涛\) <WINNING\\lintao>/);
  assert.match(c, /答复方式（二选一）/);
});

// --- 答复批准快道（2026-12-02 v1.6，答复即批准）：planAnswerApproval / 答复镜像 ---

const U = (rev: number, author: string, at: string, historyNew?: string) => ({ rev, author, at, ...(historyNew !== undefined ? { historyNew } : {}) });

test("planAnswerApproval：无【bot 待定】mark → skip（未经过待定流，回落正常审批门）", () => {
  const d = planAnswerApproval({ owner: HUMAN, updates: [U(1, HUMAN, "2026-12-02T08:00:00.000Z", "<p>批准</p>")] });
  assert.equal(d.action, "skip");
  assert.match((d as { reason: string }).reason, /未经过待定流/);
});

test("planAnswerApproval：owner 缺失 → skip（fail-closed，不猜答复作者）", () => {
  const d = planAnswerApproval({ owner: undefined, updates: [U(1, SA, "2026-12-02T08:00:00.000Z", "<p>【bot 待定】</p>")] });
  assert.equal(d.action, "skip");
  assert.match((d as { reason: string }).reason, /tfs\.assignee 缺失/);
});

test("planAnswerApproval：mark 后只有 SA/他人评论或无评论修订 → skip（Analyst 自行收敛 fail-safe）", () => {
  const d = planAnswerApproval({
    owner: HUMAN,
    updates: [
      U(1, SA, "2026-12-02T08:00:00.000Z", "<p>【bot 待定】……</p>"),
      U(2, SA, "2026-12-02T08:10:00.000Z", "<p>【bot 待批】别的</p>"),
      U(3, "wangwh(汪文汉)", "2026-12-02T08:20:00.000Z", "<p>我也说两句</p>"),
      U(4, SA, "2026-12-02T08:30:00.000Z"),
    ],
  });
  assert.equal(d.action, "skip");
  assert.match((d as { reason: string }).reason, /无 owner 答复/);
});

test("planAnswerApproval：mark 前的 owner 评论不算答复（rev 比较，不看时间）", () => {
  const d = planAnswerApproval({
    owner: HUMAN,
    updates: [
      U(1, HUMAN, "2026-12-02T07:00:00.000Z", "<p>这是旧评论</p>"),
      U(2, SA, "2026-12-02T08:00:00.000Z", "<p>【bot 待定】……</p>"),
    ],
  });
  assert.equal(d.action, "skip");
});

test("planAnswerApproval：mark 后 owner 答复 → approve（lines 归一化、rev 升序）", () => {
  const d = planAnswerApproval({
    owner: HUMAN,
    updates: [
      U(1, SA, "2026-12-02T08:00:00.000Z", "<p>【bot 待定】……</p>"),
      U(2, HUMAN, "2026-12-02T08:30:00.000Z", "<p>选 8px 紧凑</p><p>第二行</p>"),
      U(3, SA, "2026-12-02T08:31:00.000Z"),
      U(4, HUMAN, "2026-12-02T08:40:00.000Z", "<p>补充：CDC 不对齐</p>"),
    ],
  });
  assert.equal(d.action, "approve");
  if (d.action !== "approve") return;
  assert.equal(d.markRev, 1);
  assert.equal(d.answers.length, 2, "无评论修订排除，SA 评论排除");
  assert.deepEqual(d.answers[0].lines, ["选 8px 紧凑", "第二行"]);
  assert.deepEqual(d.answers.map((a) => a.rev), [2, 4]);
});

test("planAnswerApproval：多轮待定取最后一块 mark（旧轮答复不作数）", () => {
  const d = planAnswerApproval({
    owner: HUMAN,
    updates: [
      U(1, SA, "2026-12-02T08:00:00.000Z", "<p>【bot 待定】第一轮</p>"),
      U(2, HUMAN, "2026-12-02T08:30:00.000Z", "<p>第一轮答复</p>"),
      U(3, SA, "2026-12-02T09:00:00.000Z", "<p>【bot 待定】第二轮</p>"),
    ],
  });
  assert.equal(d.action, "skip", "最后 mark 后无答复——第一轮答复不顶第二轮");
});

test("buildAnswerMirrorComment + findExistingAnswerMirror：头部区分批准镜像，查重多条抛 UNKNOWN", () => {
  const at = "2026-12-02T08:30:00.000Z";
  const c = buildAnswerMirrorComment({ tfsId: "270968", author: HUMAN, at, lines: ["选 8px 紧凑"] });
  assert.ok(c.startsWith("【TFS 答复镜像】"), "与【TFS 批准镜像】头部区分审计语义");
  assert.match(c, /选 8px 紧凑/);
  assert.equal(findExistingAnswerMirror([{ id: "c1", content: c }], { author: HUMAN, at }), "c1");
  assert.equal(findExistingAnswerMirror([{ id: "c1", content: c }], { author: HUMAN, at: "2026-12-02T09:00:00.000Z" }), null);
  // 批准镜像不被答复查重认领（前缀互斥）
  const approval = buildApproveMirrorComment({ tfsId: "270968", author: HUMAN, at, lines: ["批准"] });
  assert.equal(findExistingAnswerMirror([{ id: "c2", content: approval }], { author: HUMAN, at }), null);
  assert.throws(() => findExistingAnswerMirror([{ id: "a", content: c }, { id: "b", content: c }], { author: HUMAN, at }), /无法唯一认领/);
});

// --- 待定问题人侧展示（2026-12-03 方案 v1.0）：planQuestionMirror / buildQuestionMirrorComment / isQuestionMirrorComment ---

test("planQuestionMirror：无【bot 待定】块 → none（标在但评论缺失的异常态，不阻断拨态）", () => {
  const d = planQuestionMirror({ updates: [U(1, HUMAN, "2026-12-03T08:00:00.000Z", "<p>普通评论</p>"), U(2, SA, "2026-12-03T08:01:00.000Z")], mirroredRev: null });
  assert.equal(d.action, "none");
  assert.match((d as { reason: string }).reason, /无【bot 待定】评论块/);
});

test("planQuestionMirror：多轮待定取 rev 最大者（只镜像当前轮，旧轮成历史）", () => {
  const d = planQuestionMirror({
    updates: [
      U(1, SA, "2026-12-03T08:00:00.000Z", "<p>【bot 待定】第一轮</p>"),
      U(2, HUMAN, "2026-12-03T08:30:00.000Z", "<p>第一轮答复</p>"),
      U(3, SA, "2026-12-03T09:00:00.000Z", "<p>【bot 待定】第二轮</p><p>问题本体</p>"),
    ],
    mirroredRev: 1,
  });
  assert.equal(d.action, "mirror");
  if (d.action !== "mirror") return;
  assert.equal(d.rev, 3);
  assert.equal(d.author, SA);
  assert.deepEqual(d.lines, ["【bot 待定】第二轮", "问题本体"], "HTML 归一化行原文照搬");
});

test("planQuestionMirror：水印 >= 块 rev → none（幂等跳过）；水印更旧/缺失 → mirror", () => {
  const updates = [U(7, SA, "2026-12-03T09:00:00.000Z", "<p>【bot 待定】……</p>")];
  assert.equal(planQuestionMirror({ updates, mirroredRev: 7 }).action, "none");
  assert.equal(planQuestionMirror({ updates, mirroredRev: 9 }).action, "none", "脏水印偏大也不重发");
  const d = planQuestionMirror({ updates, mirroredRev: 3 });
  assert.equal(d.action, "mirror");
  assert.equal(planQuestionMirror({ updates, mirroredRev: null }).action, "mirror", "在飞项水印从无到有首发一条");
});

test("buildQuestionMirrorComment：指引行在场 + 原文照搬 + isQuestionMirrorComment 自识", () => {
  const c = buildQuestionMirrorComment({
    tfsId: "270968", rev: 12, author: SA, at: "2026-12-03T09:00:00.000Z",
    lines: ["【bot 待定】", "- 待定问题：", "1. 间距基准选哪个？"],
  });
  assert.ok(c.startsWith("【TFS 待定镜像】"));
  assert.match(c, /rev 12/);
  assert.match(c, /本块为机器镜像仅供参考，答复请另发新评论（本块不会被当作答复）/, "指引行把人引到另发新评论");
  assert.match(c, /1\. 间距基准选哪个？/, "原文照搬");
  assert.ok(isQuestionMirrorComment(c), "自己产出的块必须被自己的排除判定认出（self-loop 防线自洽）");
});

test("isQuestionMirrorComment：正常答复/批准不误判；人前导空行复制整块也排除（fail-closed）", () => {
  assert.equal(isQuestionMirrorComment("选 8px 紧凑那个"), false);
  assert.equal(isQuestionMirrorComment("批准"), false);
  assert.equal(isQuestionMirrorComment("<p>【TFS 待定镜像】</p><p>后面是人的补充</p>"), true, "HTML 形态首行命中同样排除");
  assert.equal(isQuestionMirrorComment("\n\n【TFS 待定镜像】\n复制整块当答复发"), true, "复制整块被排除——不生效，重发即可");
});

// --- conclusion-ref/v1 双形态（2026-12-08，分析结论 metadata 投影优化方案 D1） ---

const CONCLUSION_REF = JSON.stringify({
  schema: "conclusion-ref/v1",
  ref: "analysis-handoff.json#conclusion",
  change_ref: "x-123",
  sha256c: "a".repeat(64),
});

test("buildAnalysisPublishFacts：指针形态 → resolve（不判六字段）", () => {
  const built = buildAnalysisPublishFacts(meta({ "analysis.conclusion": CONCLUSION_REF }), "issue-1", SA);
  assert.ok("resolve" in built);
  if (!("resolve" in built)) return;
  assert.equal(built.resolve.ref.change_ref, "x-123");
  assert.equal(built.resolve.ref.sha256c, "a".repeat(64));
  assert.equal(built.resolve.source.change_ref, "x-123");
});

test("buildAnalysisPublishFacts：指针非法/Change 不一致 → skip（软契约）", () => {
  const badHash = buildAnalysisPublishFacts(
    meta({ "analysis.conclusion": JSON.stringify({ ...JSON.parse(CONCLUSION_REF), sha256c: "abc" }) }),
    "issue-1",
    SA,
  );
  assert.ok("skip" in badHash && /指针非法/.test(badHash.skip));

  const mismatch = buildAnalysisPublishFacts(
    meta({ "analysis.conclusion": JSON.stringify({ ...JSON.parse(CONCLUSION_REF), change_ref: "y-999" }) }),
    "issue-1",
    SA,
  );
  assert.ok("skip" in mismatch && /不一致/.test(mismatch.skip));

  // 存量 ad-hoc 指针（MULT-36 形态）形状非法 → 显性 skip，不被当成六字段
  const adHoc = buildAnalysisPublishFacts(
    meta({ "analysis.conclusion": JSON.stringify({ condensed: true, handoff_ref: "openspec/changes/x-123/analysis-handoff.json#conclusion" }) }),
    "issue-1",
    SA,
  );
  assert.ok("skip" in adHoc && /analysis\.conclusion 非法/.test(adHoc.skip));
});

test("publishAnalysisConclusion：指针解析后发布；解析失败折叠为 SKIPPED", async () => {
  const built = buildAnalysisPublishFacts(meta({ "analysis.conclusion": CONCLUSION_REF }), "issue-1", SA);
  const conclusion = { problem: "p", approach: "a", scope: "s", estimate: "", verify: "", risk: "" };
  let seen: { repo?: string; fullRef?: string } | null = null;
  const out = await publishAnalysisConclusion(
    { built, tfsId: 270243, issueId: "issue-1", serviceAccount: SA, dryRun: true },
    async (facts) => {
      seen = { repo: facts.source.repo, fullRef: facts.fullRef };
      assert.deepEqual(facts.conclusion, conclusion);
      return { mode: "field", changed: false, wouldChange: true };
    },
    async () => conclusion,
  );
  assert.equal(out.result, "PASS");
  assert.equal(seen!.repo, "app");
  assert.match(seen!.fullRef ?? "", /Issue issue-1/);

  const skipped = await publishAnalysisConclusion(
    { built, tfsId: 270243, issueId: "issue-1", serviceAccount: SA, dryRun: true },
    async () => ({ mode: "field" }),
    async () => { throw new Error("哈希不一致"); },
  );
  assert.equal(skipped.result, "SKIPPED");
  assert.match(String(skipped.reason), /结论指针解析失败.*哈希不一致/);
});

test("planOpenDecisions：指针形态取内联 open_decisions；指针非法 → invalid", () => {
  const none = planOpenDecisions(CONCLUSION_REF);
  assert.deepEqual(none, { action: "none" });

  const withOd = JSON.stringify({
    ...JSON.parse(CONCLUSION_REF),
    open_decisions: [{ question: "选 A 还是 B？", options: ["A", "B"] }],
  });
  const question = planOpenDecisions(withOd);
  assert.equal(question.action, "question");
  if (question.action !== "question") return;
  assert.equal(question.questions.length, 1);

  const invalid = planOpenDecisions(JSON.stringify({ ...JSON.parse(CONCLUSION_REF), sha256c: "abc" }));
  assert.equal(invalid.action, "invalid");
});
