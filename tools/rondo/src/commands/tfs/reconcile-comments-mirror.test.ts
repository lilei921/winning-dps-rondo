/**
 * reconcile-workitem.ts 通用评论镜像 + 胎记孤儿清扫单测（人侧影子收敛与可见性方案 2026-12-03）。
 * 覆盖：planCommentsMirror（【bot 】全族过滤 / 排除【bot 待定】特例通道 / 水印闸与推进含非里程碑 /
 * 去重闸崩溃重入 / HTML 归一化 / 首行判定）/ buildMirrorComment 与 extractMirroredRevs 自洽 /
 * isMirrorComment 与【TFS 待定镜像】字面区分 / planOrphanSweep（§5.3 收敛表四态 + 护栏复用）/
 * resolveClearTarget（标消失分岔：终态 → done，2026-12-04 裁决）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  BOT_STATE_KEY,
  buildMirrorComment,
  COMMENTS_MIRRORED_KEY,
  extractMirroredRevs,
  isMirrorComment,
  MIRROR_COMMENT_MARK,
  planCommentsMirror,
  planOrphanSweep,
  resolveClearTarget,
  TERMINAL_TFS_STATES,
  type MirrorIssue,
} from "./reconcile-workitem.js";
import type { WorkItemUpdate } from "../../tfs/api/workitem.js";

const U = (rev: number, historyNew?: string, author = "AI003(DC Copilot) <WINNING\\AI003>"): WorkItemUpdate =>
  ({ rev, author, at: `2026-12-03T0${rev}:00:00.000Z`, ...(historyNew !== undefined ? { historyNew } : {}) });

// --- planCommentsMirror：镜像源过滤 ---

test("【bot 】前缀全族里程碑入选（认领/待批/自动批准/升级/熔断/待审），rev 升序", () => {
  const plan = planCommentsMirror({
    updates: [
      U(5, "<div>【bot 待审】</div><div>交付已物化 1 个 PR</div>"),
      U(2, "<div>【bot 认领】</div><div>本项由 bot 认领</div>"),
      U(4, "【bot 升级】审批桥超时\n- 类别：decision"),
      U(3, "<div>【bot 待批】</div><div>等待批准</div>"),
    ],
    watermark: null,
    mirroredRevs: new Set(),
  });
  assert.deepEqual(plan.mirrors.map((m) => m.rev), [2, 3, 4, 5]);
  assert.equal(plan.mirrors[0].lines[0], "【bot 认领】");
  assert.equal(plan.nextWatermark, 5);
});

test("【bot 待定】排除（question 特例通道独占，两通道零重叠）", () => {
  const plan = planCommentsMirror({
    updates: [U(1, "<div>【bot 待定】</div><div>1. 选哪个？</div>"), U(2, "<div>【bot 待批】</div>")],
    watermark: null,
    mirroredRevs: new Set(),
  });
  assert.deepEqual(plan.mirrors.map((m) => m.rev), [2]);
  assert.equal(plan.nextWatermark, 2, "被过滤的待定块同样推进水印（跳过即推进，不反复扫）");
});

test("非【bot 】评论（人评论/普通讨论）不镜像；无评论修订（字段变更）不镜像", () => {
  const plan = planCommentsMirror({
    updates: [U(1, "批准"), U(2), U(3, "<div>【bot 待批】</div>")],
    watermark: null,
    mirroredRevs: new Set(),
  });
  assert.deepEqual(plan.mirrors.map((m) => m.rev), [3]);
  assert.equal(plan.nextWatermark, 3);
});

test("首行判定：【bot 前缀不在归一化首行（人引用 bot 评论）不镜像", () => {
  const plan = planCommentsMirror({
    updates: [U(1, "<div>回复楼上：</div><div>【bot 待批】</div>")],
    watermark: null,
    mirroredRevs: new Set(),
  });
  assert.equal(plan.mirrors.length, 0);
});

test("HTML 归一化：标签剥离 + 实体反转义，镜像行与 normalizeCommentLines 一致", () => {
  const plan = planCommentsMirror({
    updates: [U(1, "<div>【bot 待批】</div><div>整行「批准」&amp; 等 24h</div>")],
    watermark: null,
    mirroredRevs: new Set(),
  });
  assert.deepEqual(plan.mirrors[0].lines, ["【bot 待批】", "整行「批准」& 等 24h"]);
});

// --- 双闸幂等 ---

test("水印闸：rev <= 水印的增量跳过；水印推进到本轮最大 rev（含非里程碑/被过滤项）", () => {
  const plan = planCommentsMirror({
    updates: [U(3, "<div>【bot 认领】</div>"), U(5, "人评论"), U(6, "<div>【bot 待批】</div>")],
    watermark: 4,
    mirroredRevs: new Set(),
  });
  assert.deepEqual(plan.mirrors.map((m) => m.rev), [6]);
  assert.equal(plan.nextWatermark, 6);
});

test("无新 rev（最大 rev 不超水印）→ nextWatermark null 不推进、零镜像", () => {
  const plan = planCommentsMirror({ updates: [U(2), U(4, "批准")], watermark: 4, mirroredRevs: new Set() });
  assert.equal(plan.mirrors.length, 0);
  assert.equal(plan.nextWatermark, null);
});

test("去重闸（崩溃重入兜底）：mirroredRevs 命中跳过，水印仍推进（最坏重扫不重复发）", () => {
  const plan = planCommentsMirror({
    updates: [U(1, "<div>【bot 认领】</div>"), U(2, "<div>【bot 待批】</div>")],
    watermark: null,
    mirroredRevs: new Set([1]),
  });
  assert.deepEqual(plan.mirrors.map((m) => m.rev), [2]);
  assert.equal(plan.nextWatermark, 2);
});

test("null 水印（从未镜像/水印丢失）→ 全量历史里程碑补镜像", () => {
  const plan = planCommentsMirror({
    updates: [U(1, "<div>【bot 认领】</div>"), U(2, "<div>【bot 待批】</div>"), U(3, "<div>【bot 升级】x</div>")],
    watermark: null,
    mirroredRevs: new Set(),
  });
  assert.equal(plan.mirrors.length, 3);
  assert.equal(plan.nextWatermark, 3);
});

// --- buildMirrorComment / extractMirroredRevs / isMirrorComment ---

test("镜像评论模板：标注行 = 【TFS 镜像】TFS rev {n} · 作者 · 时刻，原文照搬", () => {
  const c = buildMirrorComment({ rev: 7, author: "AI003", at: "2026-12-03T07:00:00Z", lines: ["【bot 待批】", "等待批准"] });
  assert.equal(c.split("\n")[0], `${MIRROR_COMMENT_MARK}TFS rev 7 · AI003 · 2026-12-03T07:00:00Z`);
  assert.ok(c.endsWith("【bot 待批】\n等待批准"));
  assert.ok(isMirrorComment(c));
});

test("自洽钉：自己发的镜像评论被自己的去重闸识别（崩溃重入不重复发）", () => {
  const item = { rev: 9, author: "AI003", at: "t", lines: ["【bot 待审】", "PR #123"] };
  const posted = buildMirrorComment(item);
  const revs = extractMirroredRevs([{ content: posted }, { content: "人评论" }, { content: "【TFS 待定镜像】\n- rev 3" }]);
  assert.deepEqual([...revs], [9]);
  const plan = planCommentsMirror({ updates: [U(9, "<div>【bot 待审】</div><div>PR #123</div>")], watermark: null, mirroredRevs: revs });
  assert.equal(plan.mirrors.length, 0, "已镜像的 rev 不再入选");
  assert.equal(plan.nextWatermark, 9, "水印仍推进");
});

test("isMirrorComment 与【TFS 待定镜像】字面区分（特例通道标记不动）；HTML 包裹同样识别", () => {
  assert.equal(isMirrorComment("【TFS 镜像】TFS rev 1 · a · b\n正文"), true);
  assert.equal(isMirrorComment("<p>【TFS 镜像】TFS rev 1 · a · b</p>"), true);
  assert.equal(isMirrorComment("【TFS 待定镜像】\n- rev 3"), false);
  assert.equal(isMirrorComment("批准"), false);
});

test("COMMENTS_MIRRORED_KEY 水印键登记（与 question 水印双键并存，语义不同不合并）", () => {
  assert.equal(COMMENTS_MIRRORED_KEY, "tfs.comments_mirrored");
});

// --- planOrphanSweep：§5.3 收敛表 ---

const INTAKE = "agent-wayfinder-001";
const HUMAN = "lintao(林涛) <WINNING\\lintao>";
const SA = "AI003(DC Copilot) <WINNING\\AI003>";
const ORPHAN = (mark: string, status: string): MirrorIssue => ({ status, assignee_id: INTAKE, metadata: { [BOT_STATE_KEY]: mark } });

test("镜像标在位 → follow（继续跟随）：复用 planStatusMirror 判定（含优先级 blocked>pr_review）", () => {
  const d = planOrphanSweep({ tags: ["multica:review"], tfsState: "活动", assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.equal(d.action, "follow");
  if (d.action === "follow") assert.equal(d.mirror.action, "none", "已在目标态 → 拨态幂等 none，评论镜像仍跑增量");
  const d2 = planOrphanSweep({ tags: ["multica:review", "multica:blocked"], tfsState: "活动", assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.deepEqual(d2, { action: "follow", mirror: { action: "set", status: "blocked", mark: "blocked" } });
});

test("标消失 ∧ AssignedTo=本人 → return（下轮回主查询视野，sweep 不动）", () => {
  const d = planOrphanSweep({ tags: [], tfsState: "活动", assignedTo: HUMAN, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.equal(d.action, "return");
});

test("标消失 ∧ AssignedTo≠本人 ∧ TFS 终态 → done（拨 done + 摘胎记）", () => {
  for (const st of ["已解决", "已关闭", "Closed", "Resolved"]) {
    const d = planOrphanSweep({ tags: [], tfsState: st, assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
    assert.deepEqual(d, { action: "done", tfsState: st });
  }
  assert.ok(TERMINAL_TFS_STATES.has("已解决") && !TERMINAL_TFS_STATES.has("活动"));
});

test("标消失 ∧ AssignedTo≠本人 ∧ 非终态 → clear（拨回 backlog + 摘胎记；running 标在位 → 停放哨兵）", () => {
  const d = planOrphanSweep({ tags: ["multica:running"], tfsState: "活动", assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.deepEqual(d, { action: "clear", park: true });
  const plain = planOrphanSweep({ tags: [], tfsState: "活动", assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.deepEqual(plain, { action: "clear" });
});

test("returnTo 缺失（旧影子无回寄地址）→ 不判 return，按非本人分岔（终态 done / 非终态 clear）", () => {
  const done = planOrphanSweep({ tags: [], tfsState: "已解决", assignedTo: HUMAN, returnTo: undefined, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.equal(done.action, "done");
  const clear = planOrphanSweep({ tags: [], tfsState: "活动", assignedTo: HUMAN, returnTo: undefined, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.equal(clear.action, "clear");
});

test("护栏复用零放宽：镜像失效（status≠胎记栏，人动过）→ unmark 只摘胎记，绝不拨 done/clear", () => {
  const d = planOrphanSweep({ tags: [], tfsState: "已解决", assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_progress"), intakeAgentId: INTAKE });
  assert.equal(d.action, "unmark");
  const d2 = planOrphanSweep({ tags: [], tfsState: "已解决", assignedTo: SA, returnTo: HUMAN, issue: { status: "in_review", assignee_id: "user-human", metadata: { [BOT_STATE_KEY]: "review" } }, intakeAgentId: INTAKE });
  assert.equal(d2.action, "unmark", "Owner 非准入 Agent（人接管）→ 只摘胎记");
});

test("脏胎记（非白名单值）→ unmark 摘键修复，即使 TFS 已终态也不拨 done", () => {
  const d = planOrphanSweep({ tags: [], tfsState: "已解决", assignedTo: SA, returnTo: HUMAN, issue: { status: "done", assignee_id: INTAKE, metadata: { [BOT_STATE_KEY]: "garbage" } }, intakeAgentId: INTAKE });
  assert.equal(d.action, "unmark");
});

test("tags undefined（TFS 读取未带字段）→ none fail-closed 不动", () => {
  const d = planOrphanSweep({ tags: undefined, tfsState: "活动", assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.equal(d.action, "none");
});

test("follow 分支的护栏同样生效：胎记 pr_review 项人动过状态 → follow 内 mirror=unmark 不拨态", () => {
  const d = planOrphanSweep({ tags: ["multica:pr_review"], tfsState: "活动", assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("pr_review", "in_progress"), intakeAgentId: INTAKE });
  assert.equal(d.action, "follow");
  if (d.action === "follow") assert.equal(d.mirror.action, "unmark");
});

// --- resolveClearTarget：标消失分岔（2026-12-04 裁决：终态 → done 替代一律 backlog） ---

test("resolveClearTarget：终态白名单全值 → done（主循环 clear 分支与孤儿清扫共用同一判定）", () => {
  for (const st of ["已解决", "已关闭", "已移除", "Resolved", "Closed", "Removed", "Done", "已完成"]) {
    assert.equal(resolveClearTarget(st), "done", st);
  }
});

test("resolveClearTarget：非终态 / 空 state → backlog（fail-closed 不猜终态）", () => {
  for (const st of ["活动", "已建议", "Active", "New", "", "resolved ", "已解决 "]) {
    assert.equal(resolveClearTarget(st), "backlog", JSON.stringify(st));
  }
});

test("resolveClearTarget 与 planOrphanSweep done 分岔自洽（同一白名单，两路径落点不漂移）", () => {
  for (const st of ["已解决", "Resolved"]) {
    const d = planOrphanSweep({ tags: [], tfsState: st, assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
    assert.equal(resolveClearTarget(st) === "done" ? "done" : "clear", d.action);
  }
  const d = planOrphanSweep({ tags: [], tfsState: "活动", assignedTo: SA, returnTo: HUMAN, issue: ORPHAN("review", "in_review"), intakeAgentId: INTAKE });
  assert.equal(resolveClearTarget("活动") === "done" ? "done" : "clear", d.action);
});
