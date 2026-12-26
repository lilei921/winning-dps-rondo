/**
 * reconcile-workitem.ts 独立 Bug 收口单测（2026-12-09）：
 * planBugShadowDone = 交付完成评论信号（【bot 交付完成】最新未消费块）+ 处女影子终态兜底。
 * 覆盖：类型门控（需求/Requirement 零影响）/ running·blocked 护栏 / Owner 与胎记护栏 /
 * 评论信号 rev 水印与最新块 / HTML 归一化首行 / 无标记旧评论不命中 / 终态兜底 / 描述形态。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  BOT_STATE_KEY,
  BUG_DELIVERY_MARK,
  BUG_DELIVERY_MIRRORED_KEY,
  describeBugDone,
  planBugShadowDone,
} from "./reconcile-workitem.js";
import type { WorkItemUpdate } from "../../tfs/api/workitem.js";

const INTAKE = "agent-wayfinder-001";
const HUMAN_OWNER = "user-lintao";
const BUG = { "tfs.type": "Bug" } as Record<string, string>;

const U = (rev: number, historyNew?: string, author = "AI003(DC Copilot) <WINNING\\AI003>"): WorkItemUpdate =>
  ({ rev, author, at: `2026-12-09T0${rev}:00:00.000Z`, ...(historyNew !== undefined ? { historyNew } : {}) });

const virgin = (): { status: string; assignee_id: string } => ({ status: "backlog", assignee_id: INTAKE });
const marked = (mark: string, status: string): { status: string; assignee_id: string } =>
  ({ status, assignee_id: INTAKE });
const markMd = (mark: string): Record<string, string> => ({ ...BUG, [BOT_STATE_KEY]: mark });

const plan = (over: Partial<Parameters<typeof planBugShadowDone>[0]> = {}) => planBugShadowDone({
  metadata: BUG, tags: ["AI-AUTO-DEV"], issue: virgin(), intakeAgentId: INTAKE,
  tfsState: "活动", updates: undefined, ...over,
});

// --- 类型门控：需求链路零影响 ---

test("非 Bug 类型（需求 / Requirement）一律 none——即使终态或有交付评论", () => {
  for (const t of ["需求", "Requirement", "Task", undefined, ""]) {
    const md: Record<string, string> = t === undefined ? {} : { "tfs.type": t };
    const d = plan({
      metadata: md,
      tfsState: "已解决",
      updates: [U(9, "<div>【bot 交付完成】</div><div>交付完成（Multica MULT-1）</div>")],
    });
    assert.equal(d.action, "none", String(t));
  }
});

test("类型大小写不敏感：bug / BUG 同样适用", () => {
  for (const t of ["bug", "BUG"]) {
    const md = { "tfs.type": t };
    assert.equal(plan({ metadata: md, tfsState: "已解决" }).action, "done");
  }
});

// --- 护栏 ---

test("bot 在飞（running 标）或升级阻塞（blocked 标）→ 不收口", () => {
  const comment = [U(9, "<div>【bot 交付完成】</div>")];
  for (const tag of ["multica:running", "multica:blocked"]) {
    const d = plan({ tags: [tag], tfsState: "已解决", updates: comment });
    assert.equal(d.action, "none", tag);
  }
});

test("Owner 非准入 Agent（人接管/已改派）→ 永不收口", () => {
  const d = plan({ issue: { status: "backlog", assignee_id: HUMAN_OWNER }, tfsState: "已解决" });
  assert.equal(d.action, "none");
});

test("胎记失效（status ≠ 胎记栏 / 脏值）→ 不收口（与 planStatusMirror 同款护栏）", () => {
  assert.equal(plan({ issue: marked("pr_review", "in_progress"), metadata: markMd("pr_review"), tfsState: "已解决" }).action, "none");
  assert.equal(plan({ issue: marked("review", "in_review"), metadata: markMd("garbage"), tfsState: "已解决" }).action, "none");
});

test("非处女影子（无胎记但 status≠backlog）→ 不收口；影子已 done → 不收口", () => {
  assert.equal(plan({ issue: { status: "todo", assignee_id: INTAKE }, tfsState: "已解决" }).action, "none");
  assert.equal(plan({ issue: { status: "done", assignee_id: INTAKE }, tfsState: "已解决" }).action, "none");
});

test("tags undefined（查询未带字段）→ fail-closed 不动", () => {
  assert.equal(plan({ tags: undefined, tfsState: "已解决" }).action, "none");
});

// --- 信号一：交付完成评论 ---

test("处女影子 + 【bot 交付完成】块（rev > 空水印）→ done:comment，带 rev/作者/行", () => {
  const d = plan({
    updates: [U(8, "<div>【bot 认领】</div>"), U(12, "<div>【bot 交付完成】</div><div>交付完成（Multica MULT-9）</div>")],
  });
  assert.equal(d.action, "done");
  if (d.action !== "done" || d.via !== "comment") throw new Error("应为 comment 收口");
  assert.equal(d.rev, 12);
  assert.equal(d.author, "AI003(DC Copilot) <WINNING\\AI003>");
  assert.deepEqual(d.lines, ["【bot 交付完成】", "交付完成（Multica MULT-9）"]);
  assert.equal(BUG_DELIVERY_MARK, "【bot 交付完成】");
});

test("多条交付完成块 → 取 rev 最大的最新块", () => {
  const d = plan({
    updates: [
      U(5, "<div>【bot 交付完成】</div><div>旧</div>"),
      U(11, "<div>【bot 交付完成】</div><div>新</div>"),
    ],
  });
  if (d.action !== "done" || d.via !== "comment") throw new Error("应 done:comment");
  assert.equal(d.rev, 11);
});

test("水印闸：rev <= 已消费水印 → 不重复收口（非终态时 none）", () => {
  for (const wm of ["11", "99"]) {
    const d = plan({
      metadata: { ...BUG, [BUG_DELIVERY_MIRRORED_KEY]: wm },
      updates: [U(11, "<div>【bot 交付完成】</div>")],
    });
    assert.equal(d.action, "none", wm);
  }
});

test("HTML 包裹 / 实体反转义后首行命中；他类【bot 】评论不构成交付信号", () => {
  const d = plan({ updates: [U(7, "<p>【bot 交付完成】</p><p>PR 已合并 &amp; 已回派</p>")] });
  assert.equal(d.action, "done");
  if (d.action === "done" && d.via === "comment") assert.deepEqual(d.lines, ["【bot 交付完成】", "PR 已合并 & 已回派"]);

  for (const h of ["<div>【bot 待审】</div>", "<div>【bot 升级】</div>", "<div>【bot 认领】</div>"]) {
    assert.equal(plan({ updates: [U(7, h)] }).action, "none", h);
  }
});

test("旧式交付评论（无【bot 交付完成】标记）不构成评论信号——只靠终态兜底（存量口径）", () => {
  const legacy = [U(12, "<div>交付完成（Multica MULT-9）：Bug 修复 PR 已合并</div>")];
  assert.equal(plan({ updates: legacy }).action, "none", "TFS 活动时旧评论不触发 done");
  assert.equal(plan({ updates: legacy, tfsState: "已解决" }).action, "done");
});

test("首行判定：标记不在归一化首行（引用/转述）不命中", () => {
  const d = plan({ updates: [U(6, "<div>回复楼上：</div><div>【bot 交付完成】</div>")] });
  assert.equal(d.action, "none");
});

test("镜像自立的态（胎记 pr_review ∧ status=pr_review）同样认评论信号收口", () => {
  const d = plan({
    metadata: markMd("pr_review"),
    issue: marked("pr_review", "pr_review"),
    updates: [U(13, "<div>【bot 交付完成】</div>")],
  });
  assert.equal(d.action, "done");
});

test("停放哨兵（胎记 running ∧ status=backlog）认评论信号收口", () => {
  const d = plan({
    metadata: markMd("running"),
    issue: marked("running", "backlog"),
    updates: [U(10, "<div>【bot 交付完成】</div>")],
  });
  assert.equal(d.action, "done");
});

// --- 信号二：处女影子终态兜底 ---

test("处女影子 + TFS 终态白名单 → done:terminal（存量无标记评论的收敛路径）", () => {
  for (const st of ["已解决", "已关闭", "已移除", "Resolved", "Closed", "Removed", "Done", "已完成"]) {
    const d = plan({ tfsState: st });
    assert.equal(d.action, "done", st);
    if (d.action === "done") assert.equal(d.via, "terminal");
  }
});

test("终态 ∧ 评论信号同在 → 评论优先（带 rev 可镜像），不落终态泛说明", () => {
  const d = plan({ tfsState: "已解决", updates: [U(9, "<div>【bot 交付完成】</div>")] });
  if (d.action !== "done") throw new Error("应 done");
  assert.equal(d.via, "comment");
});

test("非终态且无评论信号 → none（不改变现有镜像语义）", () => {
  for (const st of ["活动", "已建议", "", "Active"]) {
    assert.equal(plan({ tfsState: st }).action, "none", st);
  }
});

// --- 报告形态 ---

test("describeBugDone：done 带 via，none 固定 none", () => {
  assert.equal(describeBugDone({ action: "done", via: "terminal", tfsState: "已解决" }), "done:terminal");
  assert.equal(describeBugDone({ action: "done", via: "comment", rev: 1, author: "a", at: "t", lines: ["x"] }), "done:comment");
  assert.equal(describeBugDone({ action: "none", reason: "x" }), "none");
});
