/**
 * reconcile-status.ts 单测（PR 废弃恢复方案 M1，2026-12-08）：
 * abandoned → 平台事实 + TFS 三合一；already_stopped → TFS 复检补写（repair）。
 * 覆盖：新事件 escalated / 个人工作区 skipped / 地址缺失 skipped / already_stopped
 * repaired·noop·skipped / 诊断评论模板确定性 / TFS 失败上抛（下一轮 repair）。
 * 真实 TFS 与 Multica 写入不在单测内（注入桩）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  ABANDONED_ESCALATE_MARKER,
  buildAbandonedComment,
  planApplyAction,
  processIssue,
  type Action,
} from "./reconcile-status.js";
import type { IssueRecord } from "../../clients/multica.js";

const SA = "AI003(DC Copilot) <WINNING\\AI003>";
const HUMAN = "lwm(李文明) <WINNING\\lwm>";

const CFG: any = {
  runtime: { delivery_squad_id: "squad-uuid" },
  sync: { service_account: SA },
  registry: { "devops-web": { repo_path: "x", tfs_repo: "winning-dps-df-devops-web", tfs_project: "P" } },
};

const ISSUE: IssueRecord = {
  id: "issue-uuid",
  identifier: "MULT-40",
  status: "in_review",
  assignee_id: "agent-uuid",
  metadata: {
    "tfs.id": "272305",
    "tfs.assignee": HUMAN,
    current_pr: JSON.stringify([
      { repo_key: "devops-web", pr_id: 4277, pr_url: "http://pr/4277", source_branch: "feat/272305", target_branch: "dev" },
    ]),
  },
};

const abandonedPr = async () => ({ status: "ok" as const, pr: { status: "abandoned", sourceBranch: "feat/272305", targetBranch: "dev" } });

function multicaStub() {
  const calls: Array<[string, unknown, unknown?]> = [];
  return {
    calls,
    client: {
      setMetadata: (id: string, key: string, value: string) => { calls.push(["setMetadata", id, `${key}=${value}`]); },
      setStatus: (id: string, status: string) => { calls.push(["setStatus", id, status]); },
    },
  };
}

test("新 abandoned 事件：平台事实 + TFS 三合一（escalated），评论模板含标记与 PR 编号", async () => {
  const m = multicaStub();
  const seen: any[] = [];
  const assigned: string[] = [];
  const escalate = async (opts: any) => { seen.push(opts); return { id: opts.id, changed: true, blocked_added: true, remove_pr_review: true, reassigned: true, comment_added: true }; };
  const action = await processIssue(m.client, CFG, ISSUE, { attempts: 0, successes: 0 }, abandonedPr, ((_cfg: any, id: string) => { assigned.push(id); }) as any, escalate as any);

  assert.ok(action);
  assert.equal(action.action, "stopped_abandoned");
  assert.equal(action.event_keys?.length, 1);
  assert.equal(action.tfs_escalate?.action, "escalated");
  // TFS 升级入参：地址取 metadata、评论带稳定标记与 PR 编号
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 272305);
  assert.equal(seen[0].returnTo, HUMAN);
  assert.equal(seen[0].ensureComment, true);
  assert.equal(seen[0].commentMarker, ABANDONED_ESCALATE_MARKER);
  assert.ok(seen[0].comment.startsWith(ABANDONED_ESCALATE_MARKER));
  assert.ok(seen[0].comment.includes("#4277（devops-web）"));
  // 平台侧先落事实：pr.abandoned → blocked；需求交付转 Squad
  assert.deepEqual(m.calls.map((c) => c[0]), ["setMetadata", "setStatus"]);
  assert.equal(m.calls[1][2], "blocked");
  assert.deepEqual(assigned, ["issue-uuid"]);
});

test("个人工作区（缺 sync.service_account）：平台停止照旧，TFS skipped 且零调用", async () => {
  const m = multicaStub();
  let called = 0;
  const escalate = async () => { called++; return {}; };
  const action = await processIssue(m.client, { ...CFG, sync: undefined }, ISSUE, { attempts: 0, successes: 0 }, abandonedPr, () => {}, escalate as any);
  assert.equal(action?.action, "stopped_abandoned");
  assert.equal(action?.tfs_escalate?.action, "skipped");
  assert.equal(called, 0);
  assert.equal(m.calls[1][2], "blocked", "平台侧 blocked 不受 TFS 门控影响");
});

test("tfs.assignee 缺失：停手不猜，skipped 并说明原因", async () => {
  const m = multicaStub();
  let called = 0;
  const issue = { ...ISSUE, metadata: { ...ISSUE.metadata, "tfs.assignee": "" } };
  const action = await processIssue(m.client, CFG, issue, { attempts: 0, successes: 0 }, abandonedPr, () => {}, (async () => { called++; return {}; }) as any);
  assert.equal(action?.tfs_escalate?.action, "skipped");
  assert.match(String(action?.tfs_escalate?.detail), /tfs\.assignee/);
  assert.equal(called, 0);
});

test("already_stopped + TFS 有补写 → repaired（复检 enableComment）", async () => {
  const m = multicaStub();
  const seen: any[] = [];
  const issue = {
    ...ISSUE,
    status: "blocked",
    metadata: {
      ...ISSUE.metadata,
      "pr.abandoned": JSON.stringify([{ repo_key: "devops-web", pr_id: 4277, event_key: "MULT-40#devops-web#4277#abandoned", detected_at: "t" }]),
    },
  };
  const escalate = async (opts: any) => { seen.push(opts); return { changed: true, comment_added: false }; };
  const action = await processIssue(m.client, CFG, issue, { attempts: 0, successes: 0 }, abandonedPr, () => {}, escalate as any);
  assert.equal(action?.action, "stopped_abandoned");
  assert.equal(action?.tfs_escalate?.action, "repaired");
  assert.equal(m.calls.length, 0, "already_stopped 不复写平台事实");
  assert.equal(seen[0].ensureComment, true);
  assert.ok(seen[0].comment.includes("#4277（devops-web）"), "评论从已落 metadata 重建");
});

test("already_stopped + TFS 全收敛 → noop；skipped 原因透传", async () => {
  const issue = {
    ...ISSUE,
    status: "blocked",
    metadata: {
      ...ISSUE.metadata,
      "pr.abandoned": JSON.stringify([{ repo_key: "devops-web", pr_id: 4277, event_key: "MULT-40#devops-web#4277#abandoned", detected_at: "t" }]),
    },
  };
  const noop = await processIssue(multicaStub().client, CFG, issue, { attempts: 0, successes: 0 }, abandonedPr, () => {},
    (async () => ({ changed: false, comment_added: false })) as any);
  assert.equal(noop?.tfs_escalate?.action, "noop");
  assert.match(String(noop?.detail), /already_stopped/);

  const skipped = await processIssue(multicaStub().client, { ...CFG, sync: undefined }, issue, { attempts: 0, successes: 0 }, abandonedPr, () => {},
    (async () => ({})) as any);
  assert.equal(skipped?.tfs_escalate?.action, "skipped");
  assert.match(String(skipped?.detail), /TFS 升级跳过/);
});

test("TFS 升级失败上抛 → 由上层记入 failures（平台事实已落，下一轮 repair）", async () => {
  const m = multicaStub();
  const escalate = async () => { throw new Error("TFS 写失败"); };
  await assert.rejects(
    () => processIssue(m.client, CFG, ISSUE, { attempts: 0, successes: 0 }, abandonedPr, () => {}, escalate as any),
    /TFS 写失败/,
  );
  assert.equal(m.calls[1][2], "blocked", "平台 stopped 事实先于 TFS 写入");
});

test("诊断评论模板：确定性（无时间戳），含工作项/PR/已执行动作", () => {
  const a = buildAbandonedComment({ issueKey: "MULT-40", tfsId: 272305, entries: [{ repo_key: "devops-web", pr_id: 4277 }, { repo_key: "web2", pr_id: 9 }] });
  const b = buildAbandonedComment({ issueKey: "MULT-40", tfsId: 272305, entries: [{ repo_key: "devops-web", pr_id: 4277 }, { repo_key: "web2", pr_id: 9 }] });
  assert.equal(a, b, "重跑生成同一评论（History 判重依赖确定性）");
  assert.ok(a.startsWith(ABANDONED_ESCALATE_MARKER));
  assert.ok(a.includes("TFS 272305（MULT-40）"));
  assert.ok(a.includes("#4277（devops-web）、#9（web2）"));
  assert.ok(a.includes("multica:blocked"));
});

// --- 收口路由模式（2026-12-09）：Bug 直跑 / 需求交接 ---

const completedPr = async () => ({ status: "ok" as const, pr: { status: "completed", sourceBranch: "feat/272305", targetBranch: "dev" } });

test("全部 completed + 需求 → finalize，delivery_mode=requirement（沿用交接 Lead）", async () => {
  const m = multicaStub();
  const action = await processIssue(m.client, CFG, ISSUE, { attempts: 0, successes: 0 }, completedPr as any);
  assert.equal(action?.action, "finalize");
  assert.equal(action?.delivery_mode, "requirement");
  assert.equal(m.calls[0]?.[0], "setMetadata", "先持久化 completed 事件");
});

test("全部 completed + 独立 Bug → finalize，delivery_mode=bug（pr-status-sync 直跑收口信号）", async () => {
  const issue: IssueRecord = {
    ...ISSUE,
    metadata: { ...ISSUE.metadata, "tfs.type": "Bug", "bug.delivery": "[]" },
  };
  const action = await processIssue(multicaStub().client, CFG, issue, { attempts: 0, successes: 0 }, completedPr as any);
  assert.equal(action?.action, "finalize");
  assert.equal(action?.delivery_mode, "bug");
});

test("done 残留 pending 的 resume_finalize 同样携带 delivery_mode（Bug）", async () => {
  const issue: IssueRecord = {
    ...ISSUE,
    status: "done",
    metadata: { ...ISSUE.metadata, "tfs.type": "Bug", "bug.delivery": "[]", "finalize.pending": "{}" },
  };
  const action = await processIssue(multicaStub().client, CFG, issue, { attempts: 0, successes: 0 });
  assert.equal(action?.action, "resume_finalize");
  assert.equal(action?.delivery_mode, "bug");
});

test("pending 已存在的 resume_finalize（需求）→ delivery_mode=requirement", async () => {
  const issue: IssueRecord = { ...ISSUE, metadata: { ...ISSUE.metadata, "finalize.pending": "{}" } };
  const action = await processIssue(multicaStub().client, CFG, issue, { attempts: 0, successes: 0 }, completedPr as any);
  assert.equal(action?.action, "resume_finalize");
  assert.equal(action?.delivery_mode, "requirement");
});

// --- D25：--apply 确定性动作计划（planApplyAction 纯函数） ---

const applyOpts = (handoff: "auto" | "none" = "auto") =>
  ({ apply: true, handoff, dryRun: false, config: "r.json" });

function actionWith(patch: Partial<Action>): Action {
  return { issue: "MULT-1", action: "finalize", ...patch } as Action;
}

test("apply：Bug 交付 → finalize --phase all（不受 --handoff 影响）", () => {
  const plan = planApplyAction(actionWith({ delivery_mode: "bug" }), applyOpts("none"));
  assert.ok(plan && "args" in plan);
  assert.deepEqual((plan as { args: string[] }).args, [
    "delivery", "finalize", "--phase", "all", "--issue", "MULT-1", "--config", "r.json",
  ]);
});

test("apply：需求交付默认交接 Delivery Lead", () => {
  const plan = planApplyAction(actionWith({ delivery_mode: "requirement" }), applyOpts("auto"));
  assert.ok(plan && "args" in plan);
  assert.deepEqual((plan as { args: string[] }).args, [
    "delivery", "handoff", "--issue", "MULT-1", "--config", "r.json",
  ]);
});

test("apply：需求交付 + --handoff none → 只记录事实不交接", () => {
  const plan = planApplyAction(actionWith({ delivery_mode: "requirement" }), applyOpts("none"));
  assert.ok(plan && "skip" in plan);
  assert.match((plan as { skip: string }).skip, /handoff none/);
});

test("apply：resume_finalize 与 finalize 同路由", () => {
  const plan = planApplyAction(actionWith({ action: "resume_finalize", delivery_mode: "bug" }), applyOpts());
  assert.ok(plan && "args" in plan);
  assert.equal((plan as { args: string[] }).args[1], "finalize");
});

test("apply：noop / stopped_abandoned / unknown 无动作", () => {
  for (const a of ["noop", "stopped_abandoned", "unknown"] as const) {
    assert.equal(planApplyAction(actionWith({ action: a }), applyOpts()), null);
  }
});
