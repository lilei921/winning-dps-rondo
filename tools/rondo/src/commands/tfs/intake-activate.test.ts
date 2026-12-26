/**
 * intake-activate.ts D3 单测（bot 自动跑方案 §10-D3 + §8-1）：planActivation / planActivations。
 * 覆盖：空队列（无候选）、幂等跳过（非 backlog/blocked）、Owner 保护（人工接管不抢单）、
 * 未同步跳过（Issue 未创建）、blocked 恢复（bot 持有 → 恢复 / needs_human 停放 → 不动）、
 * 限额封顶（超出降级 skip 且保序、skip 不占名额、满限额后惰性不查证）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  ARBITRATION_WINDOW_MS,
  CLAIM_STEP_ORDER,
  buildClaimComment,
  buildResumeWakeMessage,
  buildYieldComment,
  parseClaimTimes,
  planActivation,
  planActivationStart,
  planActivations,
  planArbitration,
  planClaim,
  planResumeClaim,
  type ActivationIssue,
} from "./intake-activate.js";
import { buildSquadWakeComment } from "./activation-start.js";

const SA = "AI003(DC Copilot) <WINNING\\AI003>";
const HUMAN = "lintao(林涛) <WINNING\\lintao>";

const WAYFINDER = "agent-wayfinder-001";
const BOT_EXECUTOR = "agent-bugfix-002";
const SQUAD = "squad-delivery-001";
const LEADER = "agent-delivery-lead-001";

function issue(status: string, assignee: string = WAYFINDER, type = "agent"): ActivationIssue {
  return { id: "issue-1", status, assignee_id: assignee, assignee_type: type };
}

test("backlog + 准入 Agent → activate（from=backlog）", () => {
  assert.deepEqual(planActivation(issue("backlog"), WAYFINDER), { action: "activate", issueId: "issue-1", from: "backlog", ownerId: WAYFINDER, ownerType: "agent" });
});

test("幂等：已 todo / doing / done → skip，不重复激活", () => {
  for (const status of ["todo", "doing", "done"]) {
    const d = planActivation(issue(status), WAYFINDER);
    assert.equal(d.action, "skip", status);
    assert.match((d as { reason: string }).reason, /幂等/);
  }
});

test("Owner 保护：backlog 但人工已接管（assignee 非准入 Agent）→ skip 不抢单", () => {
  const d = planActivation(issue("backlog", "agent-human-002"), WAYFINDER);
  assert.equal(d.action, "skip");
  assert.match((d as { reason: string }).reason, /人工已接管/);
});

test("未同步（Issue 不存在 / 缺 id）→ skip 等下一轮", () => {
  assert.equal(planActivation(null, WAYFINDER).action, "skip");
  assert.equal(planActivation({ status: "backlog", assignee_id: WAYFINDER }, WAYFINDER).action, "skip");
});

test("blocked 恢复：bot 执行持有（Owner 非准入 Agent）→ activate（from=blocked）", () => {
  assert.deepEqual(planActivation(issue("blocked", BOT_EXECUTOR), WAYFINDER), { action: "activate", issueId: "issue-1", from: "blocked", ownerId: BOT_EXECUTOR, ownerType: "agent" });
});

test("blocked 恢复：Squad 持有 → activate 且携带 squad 事实（启动原语据此分叉）", () => {
  assert.deepEqual(planActivation(issue("blocked", SQUAD, "squad"), WAYFINDER), { action: "activate", issueId: "issue-1", from: "blocked", ownerId: SQUAD, ownerType: "squad" });
});

test("blocked 且 Owner 缺失（assignee_id 空）→ skip（启动目标不可考，停手不猜）", () => {
  const d = planActivation({ id: "issue-1", status: "blocked", assignee_id: "", assignee_type: "" }, WAYFINDER);
  assert.equal(d.action, "skip");
  assert.match((d as { reason: string }).reason, /Owner 缺失/);
});

test("启动原语：Squad 持有 → status-then-wake-leader；agent / member / 缺类型 → status-with-start", () => {
  assert.deepEqual(planActivationStart({ ownerId: SQUAD, ownerType: "squad" }), { mode: "status-then-wake-leader", squadId: SQUAD });
  assert.deepEqual(planActivationStart({ ownerId: SQUAD, ownerType: "SQUAD" }), { mode: "status-then-wake-leader", squadId: SQUAD }, "类型大小写不敏感");
  assert.deepEqual(planActivationStart({ ownerId: WAYFINDER, ownerType: "agent" }), { mode: "status-with-start" });
  assert.deepEqual(planActivationStart({ ownerId: "member-1", ownerType: "member" }), { mode: "status-with-start" });
  assert.deepEqual(planActivationStart({ ownerId: "", ownerType: "squad" }), { mode: "status-with-start" }, "缺 id 不猜，回落状态写");
  assert.deepEqual(planActivationStart({}), { mode: "status-with-start" });
});

test("Squad 唤醒评论：标识+业务说明 + 指向队长的 mention 链路（同值指派空操作后的唤醒原语）", () => {
  const c = buildSquadWakeComment({ leaderId: LEADER, leaderName: "Delivery Lead", note: "blocked 已解除，请续跑。" });
  assert.match(c, /^【bot 激活】blocked 已解除，请续跑。/);
  assert.ok(c.includes(`[@Delivery Lead](mention://agent/${LEADER})`), "mention 链路必须指向队长 Agent ID");
});

test("Squad 唤醒评论：队长显示名缺失回落展示名，链接仍用 ID（不猜）", () => {
  const c = buildSquadWakeComment({ leaderId: LEADER, leaderName: "  ", note: "x" });
  assert.ok(c.includes(`[@Squad 队长](mention://agent/${LEADER})`));
});

// --- blocked 恢复回派（v1.4.11）：升级时 escalate 已回派人类 owner，恢复前须把执行权收回 SA ---

test("恢复回派：running 在位 ∧ AssignedTo=metadata 人类 owner → 改派 SA", () => {
  const d = planResumeClaim({ assignedTo: HUMAN, tags: ["AI-AUTO-DEV", "multica:running"], metaAssignee: HUMAN, serviceAccount: SA });
  assert.deepEqual(d, { action: "reclaim", reassign: true, currentAssignee: HUMAN });
});

test("恢复回派：AssignedTo 已是 SA → 幂等跳过改派（不重复写）", () => {
  const d = planResumeClaim({ assignedTo: SA, tags: ["multica:running"], metaAssignee: HUMAN, serviceAccount: SA });
  if (d.action !== "reclaim") assert.fail("应为 reclaim");
  assert.equal(d.reassign, false);
});

test("恢复回派守卫：hold / blocked 残留 / running 不在位 → skip（人的刹车 / 信号未稳 / 疑似接管）", () => {
  const base = { assignedTo: HUMAN, metaAssignee: HUMAN, serviceAccount: SA };
  assert.equal(planResumeClaim({ ...base, tags: ["multica:running", "MULTICA:HOLD"] }).action, "skip");
  assert.equal(planResumeClaim({ ...base, tags: ["multica:running", "multica:blocked"] }).action, "skip");
  const noRun = planResumeClaim({ ...base, tags: ["AI-AUTO-DEV"] });
  assert.equal(noRun.action, "skip");
  assert.match((noRun as { reason: string }).reason, /接管|收口/);
});

test("恢复回派守卫：AssignedTo 空 / metadata 缺失 / 陌生执行者 → fail（停手不猜）", () => {
  const tags = ["multica:running"];
  assert.equal(planResumeClaim({ assignedTo: "  ", tags, metaAssignee: HUMAN, serviceAccount: SA }).action, "fail");
  assert.equal(planResumeClaim({ assignedTo: HUMAN, tags, metaAssignee: undefined, serviceAccount: SA }).action, "fail");
  const stranger = planResumeClaim({ assignedTo: "wangwh(汪文汉) <WINNING\\wangwh>", tags, metaAssignee: HUMAN, serviceAccount: SA });
  assert.equal(stranger.action, "fail");
  assert.match((stranger as { reason: string }).reason, /转派|接管/);
});

test("blocked 但 Owner 仍是准入 Agent = needs_human 停放 → skip（等的是人不是标）", () => {
  const d = planActivation(issue("blocked", WAYFINDER), WAYFINDER);
  assert.equal(d.action, "skip");
  assert.match((d as { reason: string }).reason, /needs_human/);
});

/** 测试用查找表：tfsId → Issue 事实；未登记的 id 返回 null（未同步）。 */
function lookupFrom(table: Record<string, ActivationIssue>, counter?: { calls: string[] }): (tfsId: string) => ActivationIssue | null {
  return (tfsId) => {
    counter?.calls.push(tfsId);
    return table[tfsId] ?? null;
  };
}

test("空队列 → planActivations 空进空出", () => {
  assert.deepEqual(planActivations([], lookupFrom({}), WAYFINDER, 10), []);
});

test("限额：activate 超过 limit 的部分降级 skip，顺序不变（FIFO）", () => {
  const table = Object.fromEntries(["1", "2", "3", "4"].map((id) => [id, { id: `issue-${id}`, status: "backlog", assignee_id: WAYFINDER }]));
  const out = planActivations(["1", "2", "3", "4"], lookupFrom(table), WAYFINDER, 2);
  assert.deepEqual(out.map((e) => e.decision.action), ["activate", "activate", "skip", "skip"]);
  assert.match((out[2].decision as { reason: string }).reason, /--limit 2/);
  assert.deepEqual(out.map((e) => e.tfsId), ["1", "2", "3", "4"], "原序保持");
});

test("限额：skip 不占名额（已 todo 的项不消耗限额），且满限额后惰性不查证", () => {
  const table = {
    "1": { id: "issue-1", status: "todo", assignee_id: WAYFINDER },     // 幂等 skip，不占名额
    "2": { id: "issue-2", status: "backlog", assignee_id: WAYFINDER },  // activate ①
    "3": { id: "issue-3", status: "blocked", assignee_id: BOT_EXECUTOR }, // 恢复 activate ②，满限额
    "4": { id: "issue-4", status: "backlog", assignee_id: WAYFINDER },  // 限额 skip，不应被查证
  };
  const counter = { calls: [] as string[] };
  const out = planActivations(["1", "2", "3", "4"], lookupFrom(table, counter), WAYFINDER, 2);
  assert.deepEqual(
    out.map((e) => [e.decision.action, e.decision.action === "activate" ? e.decision.from : "-"]),
    [["skip", "-"], ["activate", "backlog"], ["activate", "blocked"], ["skip", "-"]],
  );
  assert.deepEqual(counter.calls, ["1", "2", "3"], "第 4 项满限额后不再查证");
});

test("限额：limit=1 只放第一个 activate", () => {
  const table = Object.fromEntries(["1", "2"].map((id) => [id, { id: `issue-${id}`, status: "backlog", assignee_id: WAYFINDER }]));
  const out = planActivations(["1", "2"], lookupFrom(table), WAYFINDER, 1);
  assert.deepEqual(out.map((e) => e.decision.action), ["activate", "skip"]);
});

// --- 认领序列（阶段 2.2，方案 §3.2/§5）：planClaim / buildClaimComment ---

test("认领：新鲜认领（人类经办人 + 无 running + metadata 空）→ 四步全量，顺序固定先记账后改派", () => {
  const d = planClaim({ assignedTo: HUMAN, tags: ["AI-AUTO-DEV"], metaAssignee: undefined, serviceAccount: SA });
  if (d.action !== "claim") assert.fail("应为 claim");
  assert.deepEqual(d.steps, [...CLAIM_STEP_ORDER], "steps 必须等于全量固定顺序");
  assert.equal(d.recordAssignee, HUMAN, "记账值 = 新鲜回读的原经办人整串");
  assert.equal(d.originalAssignee, HUMAN);
});

test("认领：steps 顺序恒为 CLAIM_STEP_ORDER 子序列（含部分步骤场景）", () => {
  const d = planClaim({ assignedTo: HUMAN, tags: ["AI-AUTO-DEV", "multica:running"], metaAssignee: HUMAN, serviceAccount: SA });
  if (d.action !== "claim") assert.fail("应为 claim");
  assert.deepEqual(d.steps, ["reassign", "comment"], "记账同人跳过 + running 已在位跳过");
  assert.equal("recordAssignee" in d, false);
});

test("认领：恢复续跑（已是 SA 持有）→ 只补缺，绝不重复写认领评论", () => {
  const d = planClaim({ assignedTo: SA, tags: ["AI-AUTO-DEV"], metaAssignee: HUMAN, serviceAccount: SA });
  if (d.action !== "claim") assert.fail("应为 claim");
  assert.deepEqual(d.steps, ["tag_running"], "只补 running 标；reassign/comment 跳过");
});

test("认领：全已就位（SA + running + 记账在）→ 空 steps 幂等", () => {
  const d = planClaim({ assignedTo: SA, tags: ["AI-AUTO-DEV", "multica:running"], metaAssignee: HUMAN, serviceAccount: SA });
  if (d.action !== "claim") assert.fail("应为 claim");
  assert.deepEqual(d.steps, []);
});

test("认领记账：metadata 是 SA 痕迹 → 随新 AssignedTo 更新；已是其他人类 owner → 绝不覆盖", () => {
  const d1 = planClaim({ assignedTo: HUMAN, tags: [], metaAssignee: SA, serviceAccount: SA });
  if (d1.action !== "claim") assert.fail("应为 claim");
  assert.equal(d1.recordAssignee, HUMAN, "SA 痕迹被真人覆盖");
  const OTHER = "wangwh(汪文汉) <WINNING\wangwh>";
  const d2 = planClaim({ assignedTo: HUMAN, tags: [], metaAssignee: OTHER, serviceAccount: SA });
  if (d2.action !== "claim") assert.fail("应为 claim");
  assert.equal("recordAssignee" in d2, false, "人类 owner 不被覆盖（D4 规则⑤）");
});

test("认领守卫：间隙中人侧打了 hold / blocked → skip 停手（大小写不敏感）", () => {
  const d1 = planClaim({ assignedTo: HUMAN, tags: ["AI-AUTO-DEV", "MULTICA:HOLD"], metaAssignee: undefined, serviceAccount: SA });
  assert.equal(d1.action, "skip");
  assert.match((d1 as { reason: string }).reason, /hold/);
  const d2 = planClaim({ assignedTo: HUMAN, tags: ["multica:blocked"], metaAssignee: undefined, serviceAccount: SA });
  assert.equal(d2.action, "skip");
});

test("认领守卫：AssignedTo 为空 → fail（回寄地址缺失，停手不猜）", () => {
  for (const empty of [null, undefined, "  "]) {
    const d = planClaim({ assignedTo: empty, tags: [], metaAssignee: undefined, serviceAccount: SA });
    assert.equal(d.action, "fail");
    assert.match((d as { reason: string }).reason, /回寄地址缺失/);
  }
});

test("认领评论：必带时间戳/原经办人/接管方式（不拼未实证的深链 URL；不写无消费方的评论接管支路）", () => {
  const c = buildClaimComment({
    tfsId: "268901", at: "2026-11-27T07:00:00.000Z",
    originalAssignee: HUMAN, serviceAccount: SA,
    workspaceId: "ws-1", issueId: "issue-1",
  });
  assert.match(c, /【bot 认领】/);
  assert.match(c, /认领时间：2026-11-27T07:00:00\.000Z/);
  assert.match(c, /原经办人：lintao\(林涛\) <WINNING\\lintao>/);
  assert.match(c, /执行身份：AI003/);
  // 接管入口写实：助理通道 + 摘标（两者都经 rondo tfs takeover 或 claim-check 落地）；真实 id 插值
  assert.match(c, /接管：告诉你的助理「接管 TFS 268901」/);
  assert.match(c, /摘 multica:running 标/);
  assert.doesNotMatch(c, /人工接管/, "评论「人工接管」无代码消费方，不得再作承诺");
  assert.doesNotMatch(c, /rondo tfs takeover/, "人面文案不暴露 CLI 命令");
  assert.doesNotMatch(c, /<id>/, "id 必须插值");
  assert.match(c, /multica:hold/);
  assert.doesNotMatch(c, /https?:\/\//, "不拼猜测深链");
});

// --- 认领竞态仲裁（阶段 2.4，方案 §7）：parseClaimTimes / planArbitration / buildYieldComment ---

test("仲裁解析：History HTML 中提取所有【bot 认领】块的认领时间（保序，容 HTML 标签与转义）", () => {
  const html = [
    `<div>【bot 认领】</div><div>- 工作项：TFS 268901；认领时间：2026-11-27T07:00:00.000Z<br>`,
    `- 原经办人（回寄地址）：lintao(林涛) &lt;WINNING\\lintao&gt;</div>`,
    `<div>【bot 认领】</div><div>- 工作项：TFS 268901；认领时间：2026-11-27T07:00:05.500Z</div>`,
  ].join("");
  assert.deepEqual(parseClaimTimes(html), ["2026-11-27T07:00:00.000Z", "2026-11-27T07:00:05.500Z"]);
});

test("仲裁解析：【bot 认领礼让】评论不被误计为认领（措辞双保险）", () => {
  const html = [
    `<div>【bot 认领】</div><div>- 工作项：TFS 268901；认领时间：2026-11-27T07:00:00.000Z</div>`,
    `<div>【bot 认领礼让】</div><div>- 本 bot 认领时刻 2026-11-27T07:00:05.000Z，检测到窗口内更早认领（2026-11-27T07:00:00.000Z），礼让。</div>`,
  ].join("");
  assert.deepEqual(parseClaimTimes(html), ["2026-11-27T07:00:00.000Z"], "礼让块不产出认领时间");
});

test("仲裁解析：无认领评论 / 空 History → 空数组", () => {
  assert.deepEqual(parseClaimTimes(""), []);
  assert.deepEqual(parseClaimTimes("<div>普通人评论：认领时间未到</div>"), []);
});

test("仲裁判定：只我一条 → win；含我自己时间戳的列表 → win（自身被排除）", () => {
  const my = "2026-11-27T07:00:05.000Z";
  assert.deepEqual(planArbitration(my, [my]), { outcome: "win" });
  assert.deepEqual(planArbitration(my, []), { outcome: "win" });
});

test("仲裁判定：窗口内有更早认领 → yield，报最早者", () => {
  const my = "2026-11-27T07:00:05.000Z";
  const d = planArbitration(my, ["2026-11-27T07:00:00.000Z", "2026-11-27T07:00:02.000Z", my]);
  assert.deepEqual(d, { outcome: "yield", earlierAt: "2026-11-27T07:00:00.000Z" });
});

test("仲裁判定：更晚的认领 → win（晚者回读会看到我而礼让，判定收敛）", () => {
  const my = "2026-11-27T07:00:00.000Z";
  assert.deepEqual(planArbitration(my, [my, "2026-11-27T07:00:08.000Z"]), { outcome: "win" });
});

test("仲裁判定：超过窗口的旧 episode → 忽略（win）；窗口边界恰好 10 分钟 → yield", () => {
  const my = "2026-11-27T07:00:00.000Z";
  const old = new Date(Date.parse(my) - ARBITRATION_WINDOW_MS - 1).toISOString();
  assert.deepEqual(planArbitration(my, [old, my]), { outcome: "win" });
  const edge = new Date(Date.parse(my) - ARBITRATION_WINDOW_MS).toISOString();
  const d = planArbitration(my, [edge, my]);
  assert.equal(d.outcome, "yield");
});

test("礼让评论：必带 tfsId/双方时刻/自愈说明，且绝不含「认领时间：」（防误计措辞禁区）", () => {
  const c = buildYieldComment({ tfsId: "268901", at: "2026-11-27T07:00:05.000Z", earlierAt: "2026-11-27T07:00:00.000Z", serviceAccount: SA });
  assert.match(c, /【bot 认领礼让】/);
  assert.match(c, /TFS 268901/);
  assert.match(c, /2026-11-27T07:00:05\.000Z/);
  assert.match(c, /2026-11-27T07:00:00\.000Z/);
  assert.doesNotMatch(c, /认领时间：/);
  assert.deepEqual(parseClaimTimes(`<div>${c}</div>`), [], "礼让评论自身不被解析出产认领时间");
});

// --- v1.5：question 态恢复唤醒路由（buildResumeWakeMessage） ---

test("恢复唤醒文案：open_decisions_pending 在位 → 定向 @Workitem Analyst 消费答复（v1.5 路由修复）", () => {
  const c = buildResumeWakeMessage({ "analysis.open_decisions_pending": "abc123" });
  assert.match(c, /@Workitem Analyst/);
  assert.match(c, /【bot 待定】/);
  assert.match(c, /清空 open_decisions/);
  assert.match(c, /删除 analysis\.open_decisions_pending/);
  assert.match(c, /不得派发 Engineer/);
  assert.match(c, /不在 Issue 直接请求批准/);
});

test("恢复唤醒文案：pending 缺失 → 通用文案（普通 blocked 恢复零变化）", () => {
  const c = buildResumeWakeMessage({ "analysis.conclusion": "{}" });
  assert.equal(c, "TFS 侧 multica:blocked 已解除，Issue 已回到 todo，请以当前事实重新评估阶段并续跑。");
});
