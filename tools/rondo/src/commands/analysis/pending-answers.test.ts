/**
 * analysis pending-answers 纯函数单测（MULT-9 P0-1）：
 * latest mark 选择 / owner 过滤 / 多轮待定 / 截断 / 16KB 上限。
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { WorkItemUpdate } from "../../tfs/api/workitem.js";
import { OPEN_DECISIONS_MARK } from "../tfs/approval-bridge.js";
import {
  fitPendingPayload,
  PENDING_ANSWERS_LIMITS,
  planPendingAnswers,
} from "./pending-answers.js";

function U(rev: number, author: string, historyNew?: string, at = `2026-12-18T00:00:${String(rev).padStart(2, "0")}Z`): WorkItemUpdate {
  return { rev, author, at, ...(historyNew !== undefined ? { historyNew } : {}) };
}

test("planPendingAnswers：无 mark → mark=null / answers=[]", () => {
  const out = planPendingAnswers({
    owner: "张三 <zhangsan>",
    updates: [U(1, "zhangsan", "<p>普通评论</p>")],
  });
  assert.deepEqual(out, { mark: null, answers: [] });
});

test("planPendingAnswers：latest mark 取 rev 最大者，仅其后 owner 答复，忽略非 owner / 无 History", () => {
  const updates = [
    U(1, "AI003", `<p>${OPEN_DECISIONS_MARK} 第一轮问题</p>`),
    U(2, "zhangsan", "<p>第一轮答复</p>"),
    U(3, "AI003", `<p>${OPEN_DECISIONS_MARK} 第二轮问题</p>`, "2026-12-18T01:00:00Z"),
    U(4, "lisi", "<p>非 owner 评论</p>"),
    U(5, "AI003"), // 无 History 增量的修订不算答复
    U(6, "zhangsan", "<p>第二轮答复 A<br>第二轮答复 B</p>", "2026-12-18T02:00:00Z"),
  ];
  const out = planPendingAnswers({ owner: "张三 <zhangsan>", updates });
  assert.deepEqual(out.mark, { rev: 3, at: "2026-12-18T01:00:00Z", author: "AI003" });
  assert.equal(out.answers.length, 1);
  assert.equal(out.answers[0].rev, 6);
  assert.deepEqual(out.answers[0].lines, ["第二轮答复 A", "第二轮答复 B"]);
  assert.equal(out.answers[0].truncated, undefined);
});

test("planPendingAnswers：乱序 updates 仍取最大 rev 的 mark", () => {
  const out = planPendingAnswers({
    owner: "张三 <zhangsan>",
    updates: [
      U(5, "AI003", `<p>${OPEN_DECISIONS_MARK} 新</p>`),
      U(2, "AI003", `<p>${OPEN_DECISIONS_MARK} 旧</p>`),
      U(6, "zhangsan", "<p>新答复</p>"),
    ],
  });
  assert.equal(out.mark?.rev, 5);
  assert.equal(out.answers.length, 1);
  assert.deepEqual(out.answers[0].lines, ["新答复"]);
});

test("planPendingAnswers：owner 缺失 → 保留 mark、无答复（fail-closed 不猜作者）", () => {
  const out = planPendingAnswers({
    owner: "  ",
    updates: [U(1, "AI003", `<p>${OPEN_DECISIONS_MARK}</p>`), U(2, "zhangsan", "<p>答复</p>")],
  });
  assert.equal(out.mark?.rev, 1);
  assert.deepEqual(out.answers, []);
});

test("planPendingAnswers：行数/行长截断并标 truncated:true", () => {
  const longLine = "字".repeat(PENDING_ANSWERS_LIMITS.max_line_chars + 20);
  const linesHtml = Array.from({ length: 15 }, (_, i) => `<p>line-${i} ${longLine}</p>`).join("");
  const out = planPendingAnswers({
    owner: "张三 <zhangsan>",
    updates: [U(1, "AI003", `<p>${OPEN_DECISIONS_MARK}</p>`), U(2, "zhangsan", linesHtml)],
  });
  assert.equal(out.answers.length, 1);
  assert.equal(out.answers[0].lines.length, PENDING_ANSWERS_LIMITS.max_lines_per_answer);
  assert.equal(out.answers[0].truncated, true);
  assert.equal(out.answers[0].lines[0].length, PENDING_ANSWERS_LIMITS.max_line_chars + 1);
  assert.ok(out.answers[0].lines[0].endsWith("…"));
});

test("fitPendingPayload：小载荷原样紧凑 JSON；超 16KB 时收缩/丢弃较旧答复并标 truncated/omitted", () => {
  const small = { result: "PASS", tfs: { answers: [{ rev: 2, at: "t", author: "u", lines: ["ok"] }] } };
  assert.equal(fitPendingPayload(small), JSON.stringify(small));

  const answers = Array.from({ length: 60 }, (_, i) => ({
    rev: 100 + i,
    at: "2026-12-18T00:00:00Z",
    author: "zhangsan",
    lines: Array.from({ length: 10 }, () => "x".repeat(240)),
  }));
  const payload = { result: "PASS", tfs: { answers } };
  const out = fitPendingPayload(payload);
  assert.ok(Buffer.byteLength(out, "utf8") <= PENDING_ANSWERS_LIMITS.max_bytes, `bytes=${Buffer.byteLength(out, "utf8")}`);
  const parsed = JSON.parse(out) as { tfs: { answers: Array<{ rev: number; lines: string[]; truncated?: boolean }>; answers_omitted?: number } };
  assert.ok(parsed.tfs.answers.length > 0);
  assert.ok((parsed.tfs.answers_omitted ?? 0) > 0);
  // 保留最新（shift 丢弃较旧）
  assert.equal(parsed.tfs.answers[parsed.tfs.answers.length - 1].rev, 159);
  for (const a of parsed.tfs.answers) {
    assert.equal(a.truncated, true);
    assert.ok(a.lines.length <= 4);
    assert.ok(a.lines.every((l) => l.length <= 121));
  }
});
