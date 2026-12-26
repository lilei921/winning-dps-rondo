/**
 * mirror-approval.ts 单测（bot 自动跑方案 §10-D13 + 开发计划阶段 3.6）。
 * 覆盖：extractOwnerKeys（整串三形态）/ planMirrorApproval（胎记外不涉——扫描键由命令层保证；
 * 作者匹配 member.user_id、非 owner 排除、水印幂等、整行批准才镜像 / 行首驳回镜像整条、模糊不触发）/ appendWatermark。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  appendWatermark,
  extractOwnerKeys,
  planMirrorAnswer,
  planMirrorApproval,
} from "./mirror-approval.js";

const OWNER = "lintao(林涛) <WINNING\\lintao>";
const UID = "6e7da63d-0378-4189-bd3e-75f5c8c10417";

test("extractOwnerKeys：整串拆显示名与 unique name（反斜杠后段，小写）", () => {
  assert.deepEqual(extractOwnerKeys(OWNER), { display: "lintao(林涛)", unique: "lintao" });
  assert.deepEqual(extractOwnerKeys("WINNING\\wangwh"), { display: "WINNING\\wangwh", unique: "wangwh" });
  assert.deepEqual(extractOwnerKeys("AI003(DC Copilot) <WINNING\\AI003>"), { display: "AI003(DC Copilot)", unique: "ai003" });
});

const C = (id: string, content: string, author_id: string = UID, author_type: string = "member") => ({ id, content, author_id, author_type });

test("镜像：owner 本人整行「批准」→ 入选，镜像内容就是该整行原文", () => {
  const d = planMirrorApproval({ comments: [C("c1", "批准")], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [{ id: "c1", content: "批准", kind: "approve" }]);
});

test("镜像：多行评论含整行批准 → 只镜像该整行（不带上下文，守卫⑤ 原样）", () => {
  const d = planMirrorApproval({ comments: [C("c1", "看过了\n批准")], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [{ id: "c1", content: "批准", kind: "approve" }]);
});

test("镜像：行首「不批准：原因」→ 镜像整条原文（保留原因）", () => {
  const content = "不批准：缺验收标准\n补充：先补接口幂等说明";
  const d = planMirrorApproval({ comments: [C("c1", content)], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [{ id: "c1", content, kind: "reject" }]);
});

test("镜像：行首「分析不合理」→ reject 镜像；句中提及不触发", () => {
  const d = planMirrorApproval({
    comments: [C("c1", "分析不合理：影响面漏了老数据"), C("c2", "这段分析不合理的地方展开下")],
    ownerUserId: UID,
    mirroredIds: new Set(),
  });
  assert.deepEqual(d.toMirror, [{ id: "c1", content: "分析不合理：影响面漏了老数据", kind: "reject" }]);
  assert.match(d.skipped[0].reason, /模糊语义不触发/);
});

test("镜像：同评论兼有批准与驳回 → 只镜像一次且取 reject（与桥保守优先一致）", () => {
  const content = "批准\n不批准：再想想";
  const d = planMirrorApproval({ comments: [C("c1", content)], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [{ id: "c1", content, kind: "reject" }]);
});

test("守卫③：他人 / agent 作者评论不镜像", () => {
  const d = planMirrorApproval({ comments: [C("c1", "批准", "other-user-id"), C("c2", "批准", UID, "agent")], ownerUserId: UID, mirroredIds: new Set() });
  assert.equal(d.toMirror.length, 0);
  assert.equal(d.skipped.length, 2);
  assert.match(d.skipped[0].reason, /作者非 owner/);
});

test("守卫③负样本：「批准。」/ 模糊语义不触发", () => {
  const d = planMirrorApproval({ comments: [C("c1", "批准。"), C("c2", "批准但把 X 改掉")], ownerUserId: UID, mirroredIds: new Set() });
  assert.equal(d.toMirror.length, 0);
});

test("水印幂等：已镜像评论绝不再选", () => {
  const d = planMirrorApproval({ comments: [C("c1", "批准"), C("c2", "批准")], ownerUserId: UID, mirroredIds: new Set(["c1"]) });
  assert.deepEqual(d.toMirror, [{ id: "c2", content: "批准", kind: "approve" }]);
  assert.match(d.skipped[0].reason, /水印已镜像/);
});

test("appendWatermark：CSV 追加去重", () => {
  assert.equal(appendWatermark(undefined, "c1"), "c1");
  assert.equal(appendWatermark("c1", "c2"), "c1,c2");
  assert.equal(appendWatermark("c1,c2", "c1"), "c1,c2");
});

// --- mirror-answer（待定问题收口守卫 2026-12-02 v1.1）：planMirrorAnswer ---

test("答复镜像：本人任意内容评论即答复 → 整条原文入选（不定关键词）", () => {
  const d = planMirrorAnswer({ comments: [C("c1", "选 8px 紧凑那个"), C("c2", "再想想，先按默认建议走")], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [
    { id: "c1", content: "选 8px 紧凑那个" },
    { id: "c2", content: "再想想，先按默认建议走" },
  ]);
});

test("答复镜像：他人 / agent 作者评论不镜像（author 校验同 D13③）", () => {
  const d = planMirrorAnswer({ comments: [C("c1", "选 A", "other-user-id"), C("c2", "选 A", UID, "agent")], ownerUserId: UID, mirroredIds: new Set() });
  assert.equal(d.toMirror.length, 0);
  assert.equal(d.skipped.length, 2);
  assert.match(d.skipped[0].reason, /作者非 owner/);
});

test("答复镜像：水印幂等（已镜像绝不二次入选）；空内容评论不镜像", () => {
  const d = planMirrorAnswer({ comments: [C("c1", "选 A"), C("c2", "   "), C("c3", "选 B")], ownerUserId: UID, mirroredIds: new Set(["c1"]) });
  assert.deepEqual(d.toMirror, [{ id: "c3", content: "选 B" }]);
  assert.match(d.skipped[0].reason, /水印已镜像/);
  assert.match(d.skipped[1].reason, /无文本内容/);
});

test("答复镜像：HTML 包裹的纯文本评论同样入选（normalizeCommentLines 判空用）", () => {
  const d = planMirrorAnswer({ comments: [C("c1", "<p>按默认建议，用 12px 常规</p>")], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [{ id: "c1", content: "<p>按默认建议，用 12px 常规</p>" }], "镜像整条原文（含 HTML），TFS 侧原样落作者评论");
});

test("答复镜像：【TFS 待定镜像】机写块前缀排除（防 self-loop——人工作区发帖身份=owner，不排除则被当成答复镜像回 TFS 代摘双标）", () => {
  const mirror = [
    "【TFS 待定镜像】",
    "- TFS 270968 评论 rev 12；时间：2026-12-03T09:00:00.000Z；作者：AI003(DC Copilot) <WINNING\AI003>",
    "- 本块为机器镜像仅供参考，答复请另发新评论（本块不会被当作答复）",
    "",
    "【bot 待定】",
    "1. 间距基准选哪个？",
  ].join("\n");
  const d = planMirrorAnswer({ comments: [C("c1", mirror), C("c2", "选 8px 紧凑")], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [{ id: "c2", content: "选 8px 紧凑" }], "机写镜像块不视作答复；人的新评论正常入选");
  assert.equal(d.skipped.length, 1);
  assert.match(d.skipped[0].reason, /self-loop/);
});

test("答复镜像：人复制整个镜像块（含头行）当新答复发 → 同样排除（fail-closed，不生效，重发即可）", () => {
  const d = planMirrorAnswer({ comments: [C("c1", "【TFS 待定镜像】\n我复制了整块，答复是选 A")], ownerUserId: UID, mirroredIds: new Set() });
  assert.equal(d.toMirror.length, 0);
  assert.match(d.skipped[0].reason, /self-loop/);
});

// --- 通用评论镜像 self-loop 防线（人侧影子收敛与可见性方案 2026-12-03 §3.5，硬要求测试钉死） ---

test("批准镜像：【TFS 镜像】机写块排除——含整行「批准」的镜像评论也不触发批准镜像（加锁钉死）", () => {
  // 构造最坏形态：镜像原文里真有整行「批准」（如【bot 自动批准生效】类评论）——无前缀排除时
  // 本评论会被当成 owner 批准镜像回 TFS（发帖身份=owner 本人）。整行精确匹配是第一道防线，本闸是兜底。
  const mirror = [
    "【TFS 镜像】TFS rev 12 · AI003(DC Copilot) <WINNING\\AI003> · 2026-12-03T09:00:00.000Z",
    "",
    "【bot 自动批准生效】",
    "- 否决窗到期无否决，自动批生效。",
    "批准",
  ].join("\n");
  const d = planMirrorApproval({ comments: [C("c1", mirror), C("c2", "批准")], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [{ id: "c2", content: "批准", kind: "approve" }], "机写镜像块不视作批准；人的整行批准正常入选");
  assert.match(d.skipped[0].reason, /self-loop/);
});

test("批准镜像：含【bot 待批】全文的【TFS 镜像】评论不触发批准/驳回镜像", () => {
  const mirror = [
    "【TFS 镜像】TFS rev 8 · AI003 · t",
    "",
    "【bot 待批】",
    "- 批准方式：回复本工作项，整行「批准」；不批准请回复「不批准：<原因>」。",
  ].join("\n");
  const d = planMirrorApproval({ comments: [C("c1", mirror)], ownerUserId: UID, mirroredIds: new Set() });
  assert.equal(d.toMirror.length, 0);
  assert.match(d.skipped[0].reason, /【TFS 镜像】机写块/);
});

test("答复镜像：【TFS 镜像】机写块排除（通用评论镜像产物不被当成答复镜像回 TFS、不代摘双标）", () => {
  const mirror = "【TFS 镜像】TFS rev 5 · AI003 · t\n\n【bot 认领】\n本项由 bot 认领";
  const d = planMirrorAnswer({ comments: [C("c1", mirror), C("c2", "选 8px 紧凑")], ownerUserId: UID, mirroredIds: new Set() });
  assert.deepEqual(d.toMirror, [{ id: "c2", content: "选 8px 紧凑" }]);
  assert.match(d.skipped[0].reason, /self-loop/);
});
