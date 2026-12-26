/**
 * pr-request.ts 单测（PR 送审落地方案 v1.0，2026-12-03）：planPrRequest / buildPrRequestComment 纯函数。
 * 覆盖：三动作各自幂等 / 评论查重闸（同 PR 集合不重发、编号变化重送审、多 PR 集合无序一致）/
 * 大小写不敏感标判定 / 评论模板必备要素。门控与前置校验（service_account / dev.dispatch /
 * current_pr）走真机核验。
 * 2026-12-09 增：planPrRequestPrecondition——独立 Bug 以 bug.delivery 替代 dev.dispatch。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  planPrRequest,
  planPrRequestPrecondition,
  buildPrRequestComment,
  cmdPrRequest,
  PR_REVIEW_TAG,
  PR_REQUEST_MARK,
} from "./pr-request.js";

const HUMAN = "lintao(林涛) <WINNING\\lintao>";
const SA = "AI003(DC Copilot) <WINNING\\AI003>";

const base = {
  tags: ["AI-AUTO-DEV", "multica:running"],
  assignedTo: SA,
  returnTo: HUMAN,
  historyBlocks: [] as string[],
  prIds: [4187],
};

test("首次送审：标不在位 + SA 持有 + 无待审评论 → 三动作全动", () => {
  const p = planPrRequest(base);
  assert.deepEqual(p, { addTag: true, reassign: true, needComment: true, changed: true });
});

test("全幂等 NOOP：标在位 + 已回派 + 同 PR 集合的【bot 待审】块已存在", () => {
  const p = planPrRequest({
    ...base,
    tags: ["AI-AUTO-DEV", "multica:running", "multica:pr_review"],
    assignedTo: HUMAN,
    historyBlocks: ["【bot 待审】\n- PR 列表：\n  - PR #4187（biz/repo）http://tfs/pr/4187"],
  });
  assert.deepEqual(p, { addTag: false, reassign: false, needComment: false, changed: false });
});

test("部分态各补各的：仅打标 / 仅回派 / 仅评论", () => {
  const comment = "【bot 待审】\n  - PR #4187";
  assert.deepEqual(planPrRequest({ ...base, assignedTo: HUMAN, historyBlocks: [comment] }),
    { addTag: true, reassign: false, needComment: false, changed: true });
  assert.deepEqual(planPrRequest({ ...base, tags: [...base.tags, PR_REVIEW_TAG], historyBlocks: [comment] }),
    { addTag: false, reassign: true, needComment: false, changed: true });
  assert.deepEqual(planPrRequest({ ...base, tags: [...base.tags, PR_REVIEW_TAG], assignedTo: HUMAN }),
    { addTag: false, reassign: false, needComment: true, changed: true });
});

test("评论查重闸：PR 编号变化（重新物化新 PR）→ 重送审；旧评论不删", () => {
  const p = planPrRequest({
    ...base,
    prIds: [4199],
    historyBlocks: ["【bot 待审】\n  - PR #4187"],
  });
  assert.equal(p.needComment, true, "新 PR 编号不命中旧块，重新送审");
});

test("评论查重闸：多 PR 集合无序一致 → 不重发；集合不同（增/减）→ 重发", () => {
  const block = "【bot 待审】\n  - PR #4187（a）\n  - PR #4190（b）";
  assert.equal(planPrRequest({ ...base, prIds: [4190, 4187], historyBlocks: [block] }).needComment, false);
  assert.equal(planPrRequest({ ...base, prIds: [4187], historyBlocks: [block] }).needComment, true);
  assert.equal(planPrRequest({ ...base, prIds: [4187, 4190, 4191], historyBlocks: [block] }).needComment, true);
});

test("评论查重闸：他类 bot 评论（待批/待定/升级）不构成送审命中", () => {
  for (const h of ["【bot 待批】", "【bot 待定】\n- PR #4187", "【bot 升级】审批未通过"]) {
    assert.equal(planPrRequest({ ...base, historyBlocks: [h] }).needComment, true, h);
  }
});

test("标判定大小写不敏感（A16 整标匹配）", () => {
  const p = planPrRequest({ ...base, tags: ["Multica:Pr_Review"], assignedTo: HUMAN, historyBlocks: ["【bot 待审】\n  - PR #4187"] });
  assert.equal(p.addTag, false);
  assert.equal(p.changed, false);
});

test("【bot 待审】评论模板：标记锚 + PR 列表 + 审核/退回方式 + 处置回派", () => {
  const c = buildPrRequestComment({
    tfsId: 271124,
    prs: [
      { repo_key: "biz/web", pr_id: 4187, pr_url: "http://tfs/pr/4187" },
      { repo_key: "biz/api", pr_id: 4190 },
    ],
    returnTo: HUMAN,
  });
  assert.ok(c.startsWith(PR_REQUEST_MARK), "块标记是 History 查重闸锚");
  for (const frag of [
    "TFS 271124",
    "PR #4187（biz/web） http://tfs/pr/4187",
    "PR #4190（biz/api）",
    "- 审核方式：在 TFS PR 页 Approve 并 Complete",
    "- 退回方式：在 PR 页 Abandon",
    "PR 状态是本环唯一事实源",
    PR_REVIEW_TAG,
    HUMAN,
  ]) {
    assert.ok(c.includes(frag), `评论缺少: ${frag}`);
  }
});

test("评论模板：PR 编号以 'PR #<id>' 形态出现（查重闸正则可回解自身产物，self-consistent）", () => {
  const c = buildPrRequestComment({ tfsId: 1, prs: [{ pr_id: 4187 }], returnTo: HUMAN });
  const p = planPrRequest({ tags: [PR_REVIEW_TAG], assignedTo: HUMAN, returnTo: HUMAN, historyBlocks: [c], prIds: [4187] });
  assert.equal(p.needComment, false, "自己产出的评论块必须被自己的查重闸认出（幂等自洽）");
});

// --- 前置校验①：送审语境（独立 Bug 分支，2026-12-09） ---

test("个人工作区无 sync.service_account：提前 skipped，不读 TFS 或 Issue", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-pr-request-human-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "sync-config.json");
  writeFileSync(config, JSON.stringify({
    tfs: { query_command: [] },
    multica: { workspace_id: "ws-test", project: "project-test", intake_agent: "agent-test" },
    sync: {},
  }), "utf8");
  assert.deepEqual(await cmdPrRequest({ id: 276081, config, dryRun: true }), {
    id: 276081,
    action: "pr-request",
    skipped: "个人工作区（无 sync.service_account），PR 送审不适用",
    changed: false,
  });
});

// --- 前置校验①：送审语境（独立 Bug 分支，2026-12-09） ---

test("前置①：需求路径有 active dev.dispatch → ok；缺失/无 active → fail 停手", () => {
  const ok = planPrRequestPrecondition(
    { "dev.dispatch": JSON.stringify([{ dispatch_key: "d1", active: false }, { dispatch_key: "d2", active: true }]) }, "MULT-1");
  assert.deepEqual(ok, { action: "ok" });

  const missing = planPrRequestPrecondition({}, "MULT-1");
  assert.equal(missing.action, "fail");
  assert.match((missing as { reason: string }).reason, /无 active dev\.dispatch/);
  assert.ok((missing as { reason: string }).reason.includes("MULT-1"), "reason 带 Issue 标识便于定位");

  const inactive = planPrRequestPrecondition({ "dev.dispatch": JSON.stringify([{ active: false }]) }, "MULT-1");
  assert.equal(inactive.action, "fail");
});

test("前置①：独立 Bug（无 dev.dispatch）以 bug.delivery 非空放行", () => {
  const p = planPrRequestPrecondition({
    "tfs.type": "Bug",
    "bug.delivery": JSON.stringify([{ repo_key: "biz/web", candidate_commit: "a".repeat(40) }]),
  }, "MULT-42");
  assert.deepEqual(p, { action: "ok" }, "Bug 链路不写 dev.dispatch，修复事实即送审语境");
});

test("前置①：独立 Bug 的 bug.delivery 为空或不可解析 → fail 停手不猜", () => {
  const empty = planPrRequestPrecondition({ "tfs.type": "Bug", "bug.delivery": "[]" }, "MULT-42");
  assert.equal(empty.action, "fail");
  assert.match((empty as { reason: string }).reason, /bug\.delivery 为空/);

  const bad = planPrRequestPrecondition({ "tfs.type": "Bug", "bug.delivery": "{oops" }, "MULT-42");
  assert.equal(bad.action, "fail");
  assert.match((bad as { reason: string }).reason, /bug\.delivery 不可解析/);
});

test("前置①：带 analysis.change_ref 的 Bug 不属独立 Bug 交付 → 仍走需求判定（无 dispatch 则 fail）", () => {
  const p = planPrRequestPrecondition({
    "tfs.type": "Bug",
    "bug.delivery": "[]",
    "analysis.change_ref": "fix-bug-43",
  }, "MULT-43");
  assert.equal(p.action, "fail");
  assert.match((p as { reason: string }).reason, /dev\.dispatch/);
});

test("前置①：dev.dispatch 不可解析 → fail 停手不猜", () => {
  const p = planPrRequestPrecondition({ "dev.dispatch": "{oops" }, "MULT-1");
  assert.equal(p.action, "fail");
  assert.match((p as { reason: string }).reason, /不可解析/);
});
