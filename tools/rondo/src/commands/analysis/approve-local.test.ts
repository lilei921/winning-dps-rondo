/**
 * approve-local.ts 单测（人区手动项本地批准落地方案 v1.1 §5）。
 * 覆盖：resolveReviewAnchor（timeline 锚 / created_at 兜底 / 不可考）/ classifyDecision（批准·驳回·模糊）/
 * planLocalApproval 六守卫（非 tfs 源 / 胎记排除 / 非 analysis_review / human_approval NOOP / pending skip）+
 * 正常门（owner 核验、时序闸、多条取最新、模糊跳过）+ D7-5 答复快道（命中→answer_approval、pending 残留回落、
 * 无答复回落、快道豁免时序闸、答复后显式「不批准」胜出）/ resolveOwnerUserId（映射缺失/未命中/成员不在）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  ANSWER_APPROVAL_MODE,
  HUMAN_LOCAL_MODE,
  classifyDecision,
  planLocalApproval,
  resolveOwnerUserId,
  resolveReviewAnchor,
} from "./approve-local.js";
import type { CommentRecord } from "../../clients/multica.js";
import type { SyncConfig } from "../tfs/reconcile-workitem.js";

const OWNER = "user-owner-1";
/** 合法最小输入：tfs 源手动项、analysis_review、锚 10:00、无待定痕迹。 */
function baseInput(overrides: Partial<Parameters<typeof planLocalApproval>[0]> = {}) {
  return {
    meta: { source: "tfs", "tfs.assignee": "Lintao <WINNING\\lintao>" },
    status: "analysis_review",
    comments: [] as CommentRecord[],
    anchor: "2026-12-10T10:00:00Z",
    ownerUserId: OWNER,
    ...overrides,
  };
}

function ownerComment(id: string, content: string, at: string): CommentRecord {
  return { id, content, author_type: "member", author_id: OWNER, created_at: at };
}

// --- resolveReviewAnchor ---

test("resolveReviewAnchor: 取最后一次 status_changed→analysis_review", () => {
  const anchor = resolveReviewAnchor([
    { action: "status_changed", created_at: "t1", details: { from: "backlog", to: "todo" } },
    { action: "status_changed", created_at: "t2", details: { from: "todo", to: "analysis_review" } },
    { action: "status_changed", created_at: "t3", details: { from: "analysis_review", to: "blocked" } },
    { action: "status_changed", created_at: "t4", details: { from: "blocked", to: "analysis_review" } },
  ], "t0");
  assert.equal(anchor, "t4");
});

test("resolveReviewAnchor: 无该事件以 issue created_at 兜底；全缺 → 空串（不可考）", () => {
  assert.equal(resolveReviewAnchor([{ action: "comment", created_at: "t1" }], "t0"), "t0");
  assert.equal(resolveReviewAnchor([], ""), "");
});

// --- classifyDecision ---

test("classifyDecision: 整行批准 approve / 行首驳回 reject 优先 / 模糊 none", () => {
  assert.equal(classifyDecision("看了下\n批准\n"), "approve");
  assert.equal(classifyDecision("不批准，第二点依据不足\n批准"), "reject");
  assert.equal(classifyDecision("分析不合理"), "reject");
  assert.equal(classifyDecision("我批准这个方向"), "none"); // 非整行
  assert.equal(classifyDecision("收到"), "none");
});

// --- planLocalApproval 守卫 ---

test("守卫①: source 非 tfs / tfs.assignee 缺失 → skip", () => {
  assert.equal(planLocalApproval(baseInput({ meta: { source: "manual" } })).action, "skip");
  assert.equal(planLocalApproval(baseInput({ meta: { source: "tfs" } })).action, "skip");
});

test("守卫②: 胎记 tfs.bot_state 在位（含空串）→ skip（归 D10/D13，防双通道）", () => {
  for (const value of ["review", ""]) {
    const plan = planLocalApproval(baseInput({ meta: { source: "tfs", "tfs.assignee": "x", "tfs.bot_state": value } }));
    assert.equal(plan.action, "skip");
    assert.match((plan as { reason: string }).reason, /胎记/);
  }
});

test("守卫③: 非 analysis_review → skip", () => {
  assert.equal(planLocalApproval(baseInput({ status: "todo" })).action, "skip");
});

test("守卫④: human_approval 已存在 → NOOP（批准不回溯）", () => {
  const plan = planLocalApproval(baseInput({
    meta: { source: "tfs", "tfs.assignee": "x", "analysis.human_approval": "{}" },
    comments: [ownerComment("c1", "批准", "2026-12-10T11:00:00Z")],
  }));
  assert.equal(plan.action, "noop");
});

test("守卫⑤: open_decisions_pending 在位 → skip（Analyst 消费中，批准评论也不落账）", () => {
  const plan = planLocalApproval(baseInput({
    meta: { source: "tfs", "tfs.assignee": "x", "analysis.open_decisions_pending": "abc" },
    comments: [ownerComment("c1", "批准", "2026-12-10T11:00:00Z")],
  }));
  assert.equal(plan.action, "skip");
  assert.match((plan as { reason: string }).reason, /消费中/);
});

// --- 正常批准门 ---

test("正常门: owner 整行批准 → approve human_local，comment_ref=评论 id", () => {
  const plan = planLocalApproval(baseInput({
    comments: [ownerComment("c1", "批准", "2026-12-10T11:00:00Z")],
  }));
  assert.deepEqual(plan, { action: "approve", mode: HUMAN_LOCAL_MODE, commentId: "c1", commentAt: "2026-12-10T11:00:00Z" });
});

test("正常门: 非 owner 评论（他人 member / agent）排除", () => {
  const plan = planLocalApproval(baseInput({
    comments: [
      { id: "c1", content: "批准", author_type: "member", author_id: "someone-else", created_at: "2026-12-10T11:00:00Z" },
      { id: "c2", content: "批准", author_type: "agent", author_id: OWNER, created_at: "2026-12-10T11:01:00Z" },
    ],
  }));
  assert.equal(plan.action, "skip");
});

test("正常门: 【TFS 镜像】机写块（发帖身份=owner）排除，防 self-loop", () => {
  const plan = planLocalApproval(baseInput({
    comments: [ownerComment("c1", "【TFS 镜像】owner 在 TFS 评论：\n批准", "2026-12-10T11:00:00Z")],
  }));
  assert.equal(plan.action, "skip");
});

test("正常门: 时序闸——进入 analysis_review 之前的批准不计", () => {
  const plan = planLocalApproval(baseInput({
    comments: [
      ownerComment("c0", "批准", "2026-12-10T09:00:00Z"), // 锚前
      ownerComment("c1", "批准", "2026-12-10T11:00:00Z"),
    ],
  }));
  assert.deepEqual(plan, { action: "approve", mode: HUMAN_LOCAL_MODE, commentId: "c1", commentAt: "2026-12-10T11:00:00Z" });
  // 仅锚前评论 → 无有效表态
  assert.equal(planLocalApproval(baseInput({ comments: [ownerComment("c0", "批准", "2026-12-10T09:00:00Z")] })).action, "skip");
});

test("正常门: 多条决定评论取最新；驳回摘录前三行", () => {
  const plan = planLocalApproval(baseInput({
    comments: [
      ownerComment("c1", "批准", "2026-12-10T11:00:00Z"),
      ownerComment("c2", "不批准，数据口径不对", "2026-12-10T12:00:00Z"),
    ],
  }));
  assert.equal(plan.action, "reject");
  assert.equal((plan as { commentId: string }).commentId, "c2");
  assert.deepEqual((plan as { excerpt: string[] }).excerpt, ["不批准，数据口径不对"]);
});

// --- D7-5 答复快道 ---

const QUESTION_MARK: CommentRecord = { id: "q1", content: "【bot 待定】分析含待定问题\n1. 口径选 A 还是 B？", author_type: "agent", author_id: "agent-1", created_at: "2026-12-10T08:00:00Z" };

test("快道: 【bot 待定】∧ owner 答复在后 ∧ pending 已删 → answer_approval（豁免时序闸）", () => {
  const plan = planLocalApproval(baseInput({
    comments: [QUESTION_MARK, ownerComment("a1", "选 A，按订单口径", "2026-12-10T09:00:00Z")], // 锚 10:00 之前
  }));
  assert.deepEqual(plan, { action: "approve", mode: ANSWER_APPROVAL_MODE, commentId: "a1", commentAt: "2026-12-10T09:00:00Z" });
});

test("快道: 无答复评论 / 答复在【bot 待定】之前 → 回落正常门（等整行批准）", () => {
  assert.equal(planLocalApproval(baseInput({ comments: [QUESTION_MARK] })).action, "skip");
  const early = planLocalApproval(baseInput({
    comments: [ownerComment("a0", "选 A", "2026-12-10T07:00:00Z"), QUESTION_MARK],
  }));
  assert.equal(early.action, "skip");
});

test("快道: 答复后 owner 又显式「不批准」→ 最新表态胜出（reject）", () => {
  const plan = planLocalApproval(baseInput({
    comments: [
      QUESTION_MARK,
      ownerComment("a1", "选 A", "2026-12-10T09:00:00Z"),
      ownerComment("c2", "不批准", "2026-12-10T11:00:00Z"),
    ],
  }));
  assert.equal(plan.action, "reject");
  assert.equal((plan as { commentId: string }).commentId, "c2");
});

test("快道: 答复评论本身整行含「批准」→ 显式语义优先（human_local 非 answer_approval）", () => {
  const plan = planLocalApproval(baseInput({
    comments: [QUESTION_MARK, ownerComment("a1", "选 A\n批准", "2026-12-10T11:00:00Z")],
  }));
  assert.equal(plan.action, "approve");
  assert.equal((plan as { mode: string }).mode, HUMAN_LOCAL_MODE);
});

// --- resolveOwnerUserId ---

function syncCfg(map?: Record<string, string>): SyncConfig {
  return {
    tfs: { query_command: [] },
    multica: { project: "p", intake_agent: "Wayfinder Agent" },
    sync: map ? { approval_mirror_map: map } : {},
  };
}

test("resolveOwnerUserId: map 缺失 / 键未命中 / 成员不在列表 → null；命中 name 或 email", () => {
  const members = [{ user_id: "u1", name: "sugar_7678", email: "lintao@winning.com.cn" }];
  assert.equal(resolveOwnerUserId(syncCfg(), "Lintao <WINNING\\lintao>", members), null);
  assert.equal(resolveOwnerUserId(syncCfg({ someone: "x" }), "Lintao <WINNING\\lintao>", members), null);
  assert.equal(resolveOwnerUserId(syncCfg({ lintao: "ghost" }), "Lintao <WINNING\\lintao>", members), null);
  assert.deepEqual(resolveOwnerUserId(syncCfg({ lintao: "sugar_7678" }), "Lintao <WINNING\\lintao>", members), { userId: "u1", memberName: "sugar_7678" });
  assert.deepEqual(resolveOwnerUserId(syncCfg({ lintao: "lintao@winning.com.cn" }), "lintao", members)?.userId, "u1");
});
