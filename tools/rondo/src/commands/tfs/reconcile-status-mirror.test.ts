/**
 * reconcile-workitem.ts D12 单测（bot 自动跑方案 §10-D12）：planStatusMirror 状态栏镜像判定。
 * 覆盖：三标映射 / 多标优先级 / 标消失回落 / 胎记写摘与迁移 / needs_human 原生 blocked 不误拨 /
 * 人动过的 Issue 不碰 / 镜像失效只摘胎记 / fields 契约缺口不动 / 永不映射 todo。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  planStatusMirror,
  describeMirror,
  statusMirrorWrites,
  BOT_STATE_KEY,
  type MirrorIssue,
  type StatusMirrorDecision,
} from "./reconcile-workitem.js";

const INTAKE = "agent-wayfinder-001";
const HUMAN_OWNER = "user-lintao";

function virgin(tags: string[]): [readonly string[], MirrorIssue] {
  // 处女影子：Owner=准入 Agent ∧ status=backlog ∧ 无胎记
  return [tags, { status: "backlog", assignee_id: INTAKE, metadata: {} }];
}

function mirrored(mark: "review" | "question" | "blocked" | "hold" | "pr_review" | "running", status: string, tags: string[]): [readonly string[], MirrorIssue] {
  return [tags, { status, assignee_id: INTAKE, metadata: { [BOT_STATE_KEY]: mark } }];
}

test("三标映射：处女影子 review/blocked/hold → in_review/blocked/on_hold + 胎记", () => {
  assert.deepEqual(planStatusMirror(...virgin(["multica:review"]), INTAKE),
    { action: "set", status: "in_review", mark: "review" });
  assert.deepEqual(planStatusMirror(...virgin(["multica:blocked"]), INTAKE),
    { action: "set", status: "blocked", mark: "blocked" });
  assert.deepEqual(planStatusMirror(...virgin(["multica:hold"]), INTAKE),
    { action: "set", status: "on_hold", mark: "hold" });
});

test("整标匹配、大小写不敏感（A16）；无关标不映射", () => {
  assert.deepEqual(planStatusMirror(...virgin(["Multica:Review"]), INTAKE).action, "set");
  assert.deepEqual(planStatusMirror(...virgin(["AI-AUTO-DEV", "multica:blocked"]), INTAKE).action, "set");
  assert.deepEqual(planStatusMirror(...virgin(["AI-AUTO-DEV"]), INTAKE).action, "none");
  assert.deepEqual(planStatusMirror(...virgin([]), INTAKE).action, "none");
});

test("multica:running 不映射（bot 持有期项无需人看见）", () => {
  const d = planStatusMirror(...virgin(["multica:running"]), INTAKE);
  assert.equal(d.action, "none");
});

test("多标同在优先级：hold > blocked > review（hold 是人的刹车）", () => {
  assert.deepEqual(planStatusMirror(...virgin(["multica:review", "multica:hold"]), INTAKE),
    { action: "set", status: "on_hold", mark: "hold" });
  assert.deepEqual(planStatusMirror(...virgin(["multica:review", "multica:blocked"]), INTAKE),
    { action: "set", status: "blocked", mark: "blocked" });
  assert.deepEqual(planStatusMirror(...virgin(["multica:review", "multica:blocked", "multica:hold", "multica:running"]), INTAKE),
    { action: "set", status: "on_hold", mark: "hold" });
});

test("标消失回落：胎记在位 ∧ status==胎记栏 ∧ 标没了 → clear（拨回 backlog + 摘胎记）", () => {
  assert.deepEqual(planStatusMirror(...mirrored("review", "in_review", []), INTAKE), { action: "clear" });
  // 只剩 running 等无映射标：bot 持有期 → clear 携带 park（胎记改写 running 哨兵，人侧护栏不断档）
  assert.deepEqual(planStatusMirror(...mirrored("blocked", "blocked", ["multica:running"]), INTAKE), { action: "clear", park: true });
});

test("标迁移：胎记 review + 标变 blocked → set blocked/blocked（镜像自立的态可收敛）", () => {
  assert.deepEqual(planStatusMirror(...mirrored("review", "in_review", ["multica:blocked"]), INTAKE),
    { action: "set", status: "blocked", mark: "blocked" });
  assert.deepEqual(planStatusMirror(...mirrored("hold", "on_hold", ["multica:review"]), INTAKE),
    { action: "set", status: "in_review", mark: "review" });
});

test("镜像已在目标态 → none（幂等）", () => {
  assert.deepEqual(planStatusMirror(...mirrored("review", "in_review", ["multica:review"]), INTAKE).action, "none");
  assert.deepEqual(planStatusMirror(...mirrored("hold", "on_hold", ["multica:hold"]), INTAKE).action, "none");
});

test("needs_human 原生 blocked（blocked + 准入 Agent + 无胎记）绝不拨——即使 blocked 标在位", () => {
  // 宽护栏禁令的回归钉：放宽为"status ∈ 镜像态白名单"会把它误拨/误清
  const withTag = planStatusMirror(["multica:blocked"], { status: "blocked", assignee_id: INTAKE, metadata: {} }, INTAKE);
  assert.equal(withTag.action, "none");
  const noTag = planStatusMirror([], { status: "blocked", assignee_id: INTAKE, metadata: {} }, INTAKE);
  assert.equal(noTag.action, "none");
});

test("人自己跑到 in_review 的 Issue（无胎记）不碰——即使 review 标在位", () => {
  const d = planStatusMirror(["multica:review"], { status: "in_review", assignee_id: INTAKE, metadata: {} }, INTAKE);
  assert.equal(d.action, "none");
});

test("Owner 非准入 Agent（人名下/已接管）：处女影子也不拨，有胎记只摘胎记", () => {
  const noMark = planStatusMirror(["multica:review"], { status: "backlog", assignee_id: HUMAN_OWNER, metadata: {} }, INTAKE);
  assert.equal(noMark.action, "none");
  const withMark = planStatusMirror(["multica:review"], { status: "in_review", assignee_id: HUMAN_OWNER, metadata: { [BOT_STATE_KEY]: "review" } }, INTAKE);
  assert.equal(withMark.action, "unmark"); // 人接管/改派 → 镜像永久停手，只摘自有键，不碰状态
});

test("镜像失效：胎记在位但 status ≠ 胎记栏（人手动拨态）→ unmark，不碰状态", () => {
  const d = planStatusMirror(["multica:review"], { status: "in_progress", assignee_id: INTAKE, metadata: { [BOT_STATE_KEY]: "review" } }, INTAKE);
  assert.equal(d.action, "unmark");
  assert.ok(!("status" in d)); // 失效摘键绝不携带状态写
});

test("脏胎记（非白名单值）→ unmark 摘键修复，不碰状态", () => {
  const d = planStatusMirror(["multica:review"], { status: "backlog", assignee_id: INTAKE, metadata: { [BOT_STATE_KEY]: "garbage" } }, INTAKE);
  assert.equal(d.action, "unmark");
});

test("tags 为 undefined（fields 契约缺口）→ 一律 none，绝不错摘胎记", () => {
  assert.equal(planStatusMirror(undefined, { status: "backlog", assignee_id: INTAKE, metadata: {} }, INTAKE).action, "none");
  assert.equal(planStatusMirror(undefined, { status: "in_review", assignee_id: INTAKE, metadata: { [BOT_STATE_KEY]: "review" } }, INTAKE).action, "none");
});

test("永不映射 todo：穷举所有标组合，输出状态集合 ⊆ {in_review, blocked, on_hold, pr_review}，clear 只回 backlog", () => {
  const allTags = ["multica:running", "multica:review", "multica:question", "multica:blocked", "multica:hold", "multica:pr_review", "AI-AUTO-DEV"];
  const statuses = ["backlog", "todo", "in_progress", "in_review", "blocked", "on_hold", "pr_review", "done"];
  const marks = [undefined, "review", "question", "blocked", "hold", "pr_review", "running"] as const;
  const owners = [INTAKE, HUMAN_OWNER];
  // 标组合幂集（128 种）× 状态 × 胎记 × Owner 全笛卡尔积
  for (let mask = 0; mask < (1 << allTags.length); mask++) {
    const tags = allTags.filter((_, i) => mask & (1 << i));
    for (const status of statuses) {
      for (const mark of marks) {
        for (const owner of owners) {
          const issue: MirrorIssue = { status, assignee_id: owner, metadata: mark ? { [BOT_STATE_KEY]: mark } : {} };
          const d: StatusMirrorDecision = planStatusMirror(tags, issue, INTAKE);
          if (d.action === "set") {
            assert.notEqual(d.status, "todo", `todo 被映射: tags=${tags} status=${status} mark=${mark}`);
            assert.ok(["in_review", "blocked", "on_hold", "pr_review"].includes(d.status));
          }
        }
      }
    }
  }
});

test("describeMirror 报告形态", () => {
  assert.equal(describeMirror({ action: "set", status: "in_review", mark: "review" }), "set:in_review");
  assert.equal(describeMirror({ action: "clear" }), "clear:backlog");
  assert.equal(describeMirror({ action: "clear", park: true }), "clear:park");
  assert.equal(describeMirror({ action: "unmark", reason: "x" }), "unmark");
  assert.equal(describeMirror({ action: "none", reason: "x" }), "none");
});

// --- 落写操作序列（2026-12-08 回归）：park 写入不得被抹、unmark 必须摘键 ---

test("落写序列：clear:park → 拨 backlog 后改写 running 哨兵，绝不收尾摘键", () => {
  assert.deepEqual(statusMirrorWrites({ action: "clear", park: true }),
    [{ op: "status", status: "backlog" }, { op: "mark", mark: "running" }]);
});

test("落写序列：clear → 拨 backlog 后摘胎记", () => {
  assert.deepEqual(statusMirrorWrites({ action: "clear" }),
    [{ op: "status", status: "backlog" }, { op: "delete_mark" }]);
});

test("落写序列：unmark → 只摘自有胎记键，不碰状态", () => {
  assert.deepEqual(statusMirrorWrites({ action: "unmark", reason: "x" }), [{ op: "delete_mark" }]);
});

test("落写序列：set → 先写胎记再拨状态（崩溃窗口自愈次序）", () => {
  assert.deepEqual(statusMirrorWrites({ action: "set", status: "in_review", mark: "review" }),
    [{ op: "mark", mark: "review" }, { op: "status", status: "in_review" }]);
  assert.deepEqual(statusMirrorWrites({ action: "none", reason: "x" }), []);
});

// --- bot 持有期停放哨兵（2026-12-08 最小方案）：running 标在位时标消失不清胎记 ---

test("停放哨兵：胎记 running ∧ status=backlog ∧ running 标仍在无镜像标 → none 幂等（零写入免 churn）", () => {
  const d = planStatusMirror(...mirrored("running", "backlog", ["multica:running"]), INTAKE);
  assert.equal(d.action, "none");
  // 组合 AI-AUTO-DEV 等无关标不影响
  assert.equal(planStatusMirror(...mirrored("running", "backlog", ["AI-AUTO-DEV", "multica:running"]), INTAKE).action, "none");
});

test("停放自愈：running 标消失 → clear 摘哨兵（bot 已释放，影子回正常 triage）", () => {
  assert.deepEqual(planStatusMirror(...mirrored("running", "backlog", []), INTAKE), { action: "clear" });
});

test("停放自愈：running 哨兵在位时镜像标到达 → set 迁移（下一轮送审/待批直接拨栏）", () => {
  assert.deepEqual(planStatusMirror(...mirrored("running", "backlog", ["multica:pr_review"]), INTAKE),
    { action: "set", status: "pr_review", mark: "pr_review" });
  assert.deepEqual(planStatusMirror(...mirrored("running", "backlog", ["multica:review"]), INTAKE),
    { action: "set", status: "in_review", mark: "review" });
});

test("停放失效：人把哨兵项拖出 backlog → unmark 只摘键（不碰人拨的状态）", () => {
  const d = planStatusMirror(...mirrored("running", "in_progress", ["multica:running"]), INTAKE);
  assert.equal(d.action, "unmark");
  assert.ok(!("status" in d));
});

test("停放护栏：哨兵项 Owner 非准入 Agent（已接管/改派）→ unmark 只摘键", () => {
  const d = planStatusMirror(["multica:running"], { status: "backlog", assignee_id: HUMAN_OWNER, metadata: { [BOT_STATE_KEY]: "running" } }, INTAKE);
  assert.equal(d.action, "unmark");
});

// --- 待定问题收口守卫（2026-12-02 v1.1）：question 态镜像 ---

test("question 标映射：处女影子 multica:question → in_review + 胎记 question（与待批同栏待人表态）", () => {
  const d = planStatusMirror(...virgin(["multica:question"]), INTAKE);
  assert.deepEqual(d, { action: "set", status: "in_review", mark: "question" });
});

test("question+blocked 双标同在（守卫打标形态）→ question 优先（比 blocked 更具体）", () => {
  const d = planStatusMirror(...virgin(["multica:question", "multica:blocked"]), INTAKE);
  assert.deepEqual(d, { action: "set", status: "in_review", mark: "question" });
});

test("多标优先级：hold > question > blocked > review", () => {
  assert.deepEqual(planStatusMirror(...virgin(["multica:question", "multica:hold"]), INTAKE), { action: "set", status: "on_hold", mark: "hold" });
  assert.deepEqual(planStatusMirror(...virgin(["multica:question", "multica:review"]), INTAKE), { action: "set", status: "in_review", mark: "question" });
  assert.deepEqual(planStatusMirror(...virgin(["multica:blocked", "multica:review"]), INTAKE), { action: "set", status: "blocked", mark: "blocked" });
});

test("答复摘标回落：胎记 question ∧ status=in_review ∧ 双标已摘 → clear（拨回 backlog + 摘胎记）", () => {
  const d = planStatusMirror(...mirrored("question", "in_review", []), INTAKE);
  assert.deepEqual(d, { action: "clear" });
});

test("标迁移：胎记 question + 标变 blocked（人只摘了 question）→ set blocked/blocked", () => {
  const d = planStatusMirror(...mirrored("question", "in_review", ["multica:blocked"]), INTAKE);
  assert.deepEqual(d, { action: "set", status: "blocked", mark: "blocked" });
});

test("胎记 question 已是白名单值（非脏键）；镜像已在 in_review ∧ question 标在位 → none 幂等", () => {
  const same = planStatusMirror(...mirrored("question", "in_review", ["multica:question", "multica:blocked"]), INTAKE);
  assert.deepEqual(same, { action: "none", reason: "镜像已在目标态 in_review" });
});

// --- PR 送审（2026-12-03 方案 v1.0）：pr_review 态镜像 ---

test("pr_review 标映射：处女影子 multica:pr_review → pr_review 自定义栏 + 胎记", () => {
  const d = planStatusMirror(...virgin(["multica:pr_review"]), INTAKE);
  assert.deepEqual(d, { action: "set", status: "pr_review", mark: "pr_review" });
});

test("优先级：blocked 压过 pr_review（PR abandoned 升级信号不被待审遮蔽）；pr_review 压过 review", () => {
  assert.deepEqual(planStatusMirror(...virgin(["multica:pr_review", "multica:blocked"]), INTAKE),
    { action: "set", status: "blocked", mark: "blocked" });
  assert.deepEqual(planStatusMirror(...virgin(["multica:pr_review", "multica:review"]), INTAKE),
    { action: "set", status: "pr_review", mark: "pr_review" });
  assert.deepEqual(planStatusMirror(...virgin(["multica:question", "multica:pr_review"]), INTAKE),
    { action: "set", status: "in_review", mark: "question" });
});

test("标迁移：胎记 review + 标变 pr_review（送审后进 PR 待审）→ set pr_review/pr_review", () => {
  const d = planStatusMirror(...mirrored("review", "in_review", ["multica:pr_review"]), INTAKE);
  assert.deepEqual(d, { action: "set", status: "pr_review", mark: "pr_review" });
});

test("收口回落：胎记 pr_review ∧ status=pr_review ∧ 双标已摘（release 摘标后）→ clear（拨回 backlog + 摘胎记）", () => {
  const d = planStatusMirror(...mirrored("pr_review", "pr_review", []), INTAKE);
  assert.deepEqual(d, { action: "clear" });
});

test("胎记 pr_review 是白名单值；镜像已在 pr_review ∧ 标在位 → none 幂等", () => {
  const same = planStatusMirror(...mirrored("pr_review", "pr_review", ["multica:pr_review"]), INTAKE);
  assert.deepEqual(same, { action: "none", reason: "镜像已在目标态 pr_review" });
});
