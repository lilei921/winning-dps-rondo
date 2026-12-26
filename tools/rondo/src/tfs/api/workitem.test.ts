/**
 * workitem.ts D1/D5 纯函数单测（bot 自动跑方案 §10）：
 * splitTags / planTagChange（tags 整体覆盖防护）+ assigneeMatches（三形态同人判定）。
 * 命令体的真机行为（打标/摘标/改派/幂等回读）见方案 A19/A20 探针与阶段 1 出口冒烟。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { FailError, UnknownError } from "../client.js";
import { confirmedTfsWrite, splitTags, planTagChange, assigneeMatches } from "./workitem.js";

test("splitTags：分号/逗号分隔 + trim + 去空 + 大小写不敏感去重保序", () => {
  assert.deepEqual(splitTags("AI-AUTO-DEV; multica:running;AI-AUTO-DEV"), ["AI-AUTO-DEV", "multica:running"]);
  assert.deepEqual(splitTags("a, b;c"), ["a", "b", "c"]);
  assert.deepEqual(splitTags(""), []);
  assert.deepEqual(splitTags(null), []);
  assert.deepEqual(splitTags(undefined), []);
  assert.deepEqual(splitTags("  ; ;  "), []);
});

test("planTagChange：add 并集（已在位跳过，大小写不敏感）", () => {
  const r = planTagChange(["AI-AUTO-DEV"], ["ai-auto-dev", "multica:running"], []);
  assert.deepEqual(r.next, ["AI-AUTO-DEV", "multica:running"]);
  assert.deepEqual(r.added, ["multica:running"]);
  assert.deepEqual(r.removed, []);
  assert.equal(r.changed, true);
});

test("planTagChange：remove 命中即删（大小写不敏感），未命中不算变化", () => {
  const r = planTagChange(["AI-AUTO-DEV", "multica:running"], [], ["MULTICA:RUNNING", "no-such"]);
  assert.deepEqual(r.next, ["AI-AUTO-DEV"]);
  assert.deepEqual(r.removed, ["multica:running"]);
  assert.equal(r.changed, true);
  const noop = planTagChange(["a"], [], ["no-such"]);
  assert.equal(noop.changed, false);
  assert.deepEqual(noop.next, ["a"]);
});

test("planTagChange：noop——全部 add 已在位且无 remove → changed:false（幂等零写入）", () => {
  const r = planTagChange(["AI-AUTO-DEV", "x"], ["ai-auto-dev"], []);
  assert.equal(r.changed, false);
  assert.deepEqual(r.next, ["AI-AUTO-DEV", "x"]);
});

test("planTagChange：add 与 remove 同标 → remove 先生效（先删后加语义不适用：目标态含该标）", () => {
  // 调用方不应同轮加删同标；若发生，remove 从现态剔除后 add 重新挂上（净效果=保留，但记 changed）
  const r = planTagChange(["a"], ["a"], ["a"]);
  assert.deepEqual(r.next, ["a"]);
  assert.equal(r.changed, true);
});

test("assigneeMatches：整串 / unique name / 显示名三形态同人（大小写不敏感）", () => {
  const cur = "lintao（林涛） <WINNING\\lintao>";
  assert.equal(assigneeMatches(cur, cur), true);
  assert.equal(assigneeMatches(cur, "WINNING\\lintao"), true);
  assert.equal(assigneeMatches(cur, "winning\\LINTAO"), true);
  assert.equal(assigneeMatches(cur, "lintao（林涛）"), true);
  assert.equal(assigneeMatches(cur, "AI003(DC Copilot) <WINNING\\AI003>"), false);
  assert.equal(assigneeMatches(cur, "WINNING\\AI003"), false);
});

test("assigneeMatches：边界——空值/无尖括号格式/目标首尾空白", () => {
  assert.equal(assigneeMatches(null, "x"), false);
  assert.equal(assigneeMatches(undefined, "x"), false);
  assert.equal(assigneeMatches("plain-name", "x"), false);
  assert.equal(assigneeMatches("plain-name", "PLAIN-NAME"), true);
  assert.equal(assigneeMatches("a <b>", "  b  "), true);
  assert.equal(assigneeMatches("a <b>", ""), false);
});

test("DL-02 confirmedTfsWrite：happy path 恰好一次写、零回读", async () => {
  let writes = 0, reads = 0;
  const out = await confirmedTfsWrite("测试字段", async () => { writes++; return "ok"; }, async () => { reads++; return "server"; });
  assert.deepEqual(out, { value: "ok", recovered: false });
  assert.deepEqual({ writes, reads }, { writes: 1, reads: 0 });
});

test("DL-02 confirmedTfsWrite：瞬态失败后回读已生效 → 采用服务端事实，不重试", async () => {
  let writes = 0;
  const out = await confirmedTfsWrite("测试字段", async () => { writes++; throw new UnknownError("socket hang up"); }, async () => "server-fact");
  assert.deepEqual(out, { value: "server-fact", recovered: true });
  assert.equal(writes, 1);
});

test("DL-02 confirmedTfsWrite：回读未生效 → 有界重试一次；仍瞬态则再回读", async () => {
  let writes = 0, reads = 0;
  const out = await confirmedTfsWrite(
    "测试字段",
    async () => { writes++; throw new UnknownError("TFS 请求超时（45s）"); },
    async () => { reads++; return reads === 1 ? null : "recovered"; },
  );
  assert.deepEqual(out, { value: "recovered", recovered: true });
  assert.deepEqual({ writes, reads }, { writes: 2, reads: 2 });
});

test("DL-02 confirmedTfsWrite：回读失败 → [write-unconfirmed] UNKNOWN，禁止因读失败二次盲写", async () => {
  let writes = 0;
  await assert.rejects(
    confirmedTfsWrite(
      "测试字段",
      async () => { writes++; throw new UnknownError("ECONNRESET"); },
      async () => { throw new UnknownError("socket hang up"); },
    ),
    (e) => e instanceof UnknownError && e.message.includes("[write-unconfirmed]") && e.message.includes("回读失败"),
  );
  assert.equal(writes, 1);
});

test("DL-02 confirmedTfsWrite：重试后仍不可确认 → [write-unconfirmed] UNKNOWN", async () => {
  let writes = 0, reads = 0;
  await assert.rejects(
    confirmedTfsWrite(
      "测试字段",
      async () => { writes++; throw new UnknownError("ETIMEDOUT"); },
      async () => { reads++; return null; },
    ),
    (e) => e instanceof UnknownError && e.message.includes("[write-unconfirmed]"),
  );
  assert.deepEqual({ writes, reads }, { writes: 2, reads: 2 });
});

test("DL-02 confirmedTfsWrite：非瞬态业务拒绝不重试不回读", async () => {
  let writes = 0, reads = 0;
  await assert.rejects(
    confirmedTfsWrite(
      "测试字段",
      async () => { writes++; throw new FailError("HTTP 400"); },
      async () => { reads++; return "x"; },
    ),
    (e) => e instanceof FailError && e.message === "HTTP 400",
  );
  assert.deepEqual({ writes, reads }, { writes: 1, reads: 0 });
});
