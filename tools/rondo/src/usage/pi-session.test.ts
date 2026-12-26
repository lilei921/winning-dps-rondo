import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseRunExport,
  parseSessionMap,
  projectPiSession,
  reconcileRuns,
  reconcileUsageFiles,
  type UsageRunInput,
  type UsageTokens,
} from "./pi-session.js";

const MODEL = "model-fixture";
const tokens = (input: number, cacheRead = 0, cacheWrite = 0, output = 0): UsageTokens => ({
  input, cache_read: cacheRead, cache_write: cacheWrite, output,
});

function assistant(
  id: string,
  usage: { input: number; cacheRead?: number; cacheWrite?: number; output: number } | undefined,
  provider = "wincode",
  model = MODEL,
): string {
  return JSON.stringify({
    type: "message",
    id,
    timestamp: "2026-12-14T00:00:00.000Z",
    message: {
      role: "assistant",
      provider,
      model,
      content: [{ type: "text", text: `assistant正文-${id}` }],
      ...(usage ? { usage: { cacheRead: 0, cacheWrite: 0, ...usage } } : {}),
    },
  });
}

function platform(input: number, cacheRead = 0, cacheWrite = 0, output = 0, provider = "pi", model = MODEL) {
  return {
    provider,
    model,
    input_tokens: input,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    output_tokens: output,
  };
}

function run(id: string, sessionPath: string, usage: unknown[] = [platform(0)]): UsageRunInput {
  return parseRunExport([{
    id,
    workspace_id: "workspace-fixture",
    issue_id: `issue-${id}`,
    root_issue_id: "root-fixture",
    agent_id: "agent-fixture",
    runtime_id: "runtime-fixture",
    result: { session_id: sessionPath, output: "不得透传的result正文" },
    attribution: { token: "不得透传的凭据" },
    usage,
  }])[0];
}

function sessionFile(t: TestContext, lines: string[], name = "session.jsonl"): string {
  const dir = mkdtempSync(join(tmpdir(), "rondo-usage-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, name);
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
  return path;
}

function map(path: string, ...ids: string[]) {
  return parseSessionMap(Object.fromEntries(ids.map(id => [id, path])));
}

test("流式投影只计 assistant usage，保留零值并排除 compaction 控制记录", async (t) => {
  const path = sessionFile(t, [
    JSON.stringify({ type: "session", id: "header", cwd: "不得输出" }),
    JSON.stringify({ type: "message", id: "sys", message: { role: "system", content: "系统正文", sections: { preamble: "规则🚀", tools: "ab" } } }),
    JSON.stringify({ type: "message", id: "user", message: { role: "user", content: "用户秘密正文" } }),
    assistant("a1", { input: 10, cacheRead: 20, output: 3 }),
    JSON.stringify({ type: "compaction", usage: { input: 9999, output: 9999 } }),
    JSON.stringify({ type: "message", id: "tool", message: { role: "toolResult", content: [{ type: "text", text: "工具秘密正文" }] } }),
    assistant("a2", { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }),
    JSON.stringify({ type: "context_edit", usage: { input: 8888, output: 8888 } }),
  ]);
  const projected = await projectPiSession(path, "run-1");
  assert.equal(projected.calls.length, 2);
  assert.equal(projected.calls.filter(call => call.zero_usage).length, 1);
  assert.equal(projected.excludedControlUsageCount, 2);
  assert.equal(projected.invalid, false);
  assert.deepEqual(projected.calls[0].usage, tokens(10, 20, 0, 3));
  assert.equal(projected.calls[1].zero_usage, true);
  assert.deepEqual(projected.sections.map(section => [section.name, section.char_count]), [["preamble", 4], ["tools", 2]]);
  assert.deepEqual(projected.totals, {
    message_count: 5,
    assistant_message_count: 2,
    tool_result_count: 1,
    tool_result_char_count: 6,
  });
  assert.equal(projected.calls[1].session_visible_position.preceding_tool_result_count, 1);
  assert.equal(projected.calls[1].session_visible_position.preceding_assistant_message_count, 1);
  const serialized = JSON.stringify(projected);
  for (const secret of ["用户秘密正文", "工具秘密正文", "系统正文", "assistant正文", path]) {
    assert.ok(!serialized.includes(secret));
  }
});

test("平台多 usage 记录先聚合；一对一跨 provider 标识按 model 和四字段 PASS", async (t) => {
  const path = sessionFile(t, [
    assistant("a1", { input: 5, cacheRead: 7, output: 2 }),
    assistant("a2", { input: 6, cacheRead: 8, output: 3 }),
  ]);
  const record = run("run-1", path, [platform(4, 5, 0, 1), platform(7, 10, 0, 4)]);
  const result = await reconcileRuns([record], map(path, "run-1"), { includeCalls: true });
  assert.equal(result.result, "PASS");
  assert.equal(result.call_count, 2);
  assert.deepEqual(result.runs[0].usage_groups, [{
    platform_provider: "pi",
    session_provider: "wincode",
    model: MODEL,
    platform_usage: tokens(11, 15, 0, 5),
    projected_usage: tokens(11, 15, 0, 5),
    delta: tokens(0, 0, 0, 0),
  }]);
  assert.ok(result.runs[0].coverage_warnings.includes("provider_values_differ"));
  assert.equal(result.runs[0].calls?.length, 2);
});

test("任一 Token 字段不同均为 MISMATCH，delta 保留 projected-platform", async (t) => {
  const path = sessionFile(t, [assistant("a1", { input: 10, output: 5 })]);
  const result = await reconcileRuns([run("run-1", path, [platform(10, 0, 0, 8)])], map(path, "run-1"));
  assert.equal(result.result, "MISMATCH");
  assert.deepEqual(result.runs[0].usage_groups[0].delta, tokens(0, 0, 0, -3));
  assert.equal(result.runs[0].usage_groups[0].platform_usage.output, 8);
  assert.equal(result.runs[0].usage_groups[0].projected_usage.output, 5);
});

test("assistant 缺 usage 不伪造成零，已有零值事件仍保留", async (t) => {
  const path = sessionFile(t, [
    assistant("zero", { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }),
    assistant("missing", undefined),
  ]);
  const result = await reconcileRuns([run("run-1", path, [platform(0)])], map(path, "run-1"));
  assert.equal(result.result, "INVALID");
  assert.equal(result.call_count, 1);
  assert.equal(result.zero_usage_call_count, 1);
  assert.equal(result.runs[0].session_visible_totals.assistant_message_count, 2);
  assert.ok(result.runs[0].coverage_warnings.some(warning => warning.startsWith("assistant_usage_missing@")));
});

test("损坏 JSONL 和非对象消息显性 INVALID，不静默通过", async (t) => {
  const path = sessionFile(t, [assistant("a1", { input: 1, output: 1 }), "{broken", JSON.stringify({ type: "message" })]);
  const result = await reconcileRuns([run("run-1", path, [platform(1, 0, 0, 1)])], map(path, "run-1"));
  assert.equal(result.result, "INVALID");
  assert.equal(result.runs[0].parse_warning_count, 2);
  assert.ok(result.runs[0].coverage_warnings.includes("jsonl_parse_error@2"));
  assert.ok(result.runs[0].coverage_warnings.includes("message_invalid@3"));
});

test("session 文件不存在返回 UNAVAILABLE，不回退读取其他文件", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-usage-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, "absent.jsonl");
  const result = await reconcileRuns([run("run-1", missing)], map(missing, "run-1"));
  assert.equal(result.result, "UNAVAILABLE");
  assert.deepEqual(result.runs[0].coverage_warnings, ["session_file_unavailable"]);
  assert.equal(result.runs[0].session_file_sha256, null);
});

test("run-id 过滤不能消除共享 session 歧义", async (t) => {
  const path = sessionFile(t, [assistant("a1", { input: 1, output: 1 })]);
  const records = [run("run-1", path, [platform(1, 0, 0, 1)]), run("run-2", path, [platform(1, 0, 0, 1)])];
  const result = await reconcileRuns(records, map(path, "run-1", "run-2"), { runId: "run-1" });
  assert.equal(result.run_count, 1);
  assert.equal(result.result, "UNKNOWN");
  assert.equal(result.call_count, 0);
  assert.ok(result.runs[0].coverage_warnings.includes("shared_session_boundary_unknown"));
});

test("重复 Run 与重复映射只报告一次且 INVALID，不重复累计", async (t) => {
  const path = sessionFile(t, [assistant("a1", { input: 1, output: 1 })]);
  const records = [run("run-1", path, [platform(1, 0, 0, 1)]), run("run-1", path, [platform(1, 0, 0, 1)])];
  const sessionMap = parseSessionMap([{ run_id: "run-1", session_file: path }, { run_id: "run-1", session_file: path }]);
  const result = await reconcileRuns(records, sessionMap);
  assert.equal(result.run_count, 1);
  assert.equal(result.result, "INVALID");
  assert.ok(result.runs[0].coverage_warnings.includes("duplicate_run_or_mapping"));
});

test("同 model 多 provider 仅精确配对；剩余双侧组无法判界时 UNKNOWN", async (t) => {
  const exactPath = sessionFile(t, [
    assistant("a1", { input: 5, output: 1 }, "p1"),
    assistant("a2", { input: 7, output: 2 }, "p2"),
  ]);
  const exact = await reconcileRuns([
    run("run-1", exactPath, [platform(5, 0, 0, 1, "p1"), platform(7, 0, 0, 2, "p2")]),
  ], map(exactPath, "run-1"));
  assert.equal(exact.result, "PASS");
  assert.equal(exact.runs[0].usage_groups.length, 2);

  const ambiguousPath = sessionFile(t, [
    assistant("a1", { input: 5, output: 1 }, "s1"),
    assistant("a2", { input: 7, output: 2 }, "s2"),
  ]);
  const ambiguous = await reconcileRuns([
    run("run-1", ambiguousPath, [platform(5, 0, 0, 1, "p1"), platform(7, 0, 0, 2, "p2")]),
  ], map(ambiguousPath, "run-1"));
  assert.equal(ambiguous.result, "UNKNOWN");
  assert.ok(ambiguous.runs[0].coverage_warnings.includes("provider_groups_unpaired"));
});

test("只在一侧出现的 model 组为 MISMATCH", async (t) => {
  const path = sessionFile(t, [assistant("a1", { input: 2, output: 1 }, "wincode", "other-model")]);
  const result = await reconcileRuns([run("run-1", path, [platform(2, 0, 0, 1)])], map(path, "run-1"));
  assert.equal(result.result, "MISMATCH");
  assert.equal(result.runs[0].usage_groups.length, 2);
});

test("相同输入重复处理结果确定，输入哈希不变且 Unicode／秘密／路径不外泄", async (t) => {
  const path = sessionFile(t, [assistant("消息🚀", { input: 3, output: 2 })]);
  const dir = mkdtempSync(join(tmpdir(), "rondo-usage-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runsPath = join(dir, "runs.json");
  const mapPath = join(dir, "map.json");
  writeFileSync(runsPath, JSON.stringify([{
    id: "run-1",
    result: { session_id: path, output: "result秘密🚀" },
    attribution: { Authorization: "Bearer 秘密" },
    metadata: { comment: "评论秘密" },
    usage: [platform(3, 0, 0, 2)],
  }]), "utf8");
  writeFileSync(mapPath, JSON.stringify({ "run-1": path }), "utf8");
  const before = [runsPath, mapPath, path].map(file => createHash("sha256").update(readFileSync(file)).digest("hex"));
  const options = { runsPath, sessionMapPath: mapPath, includeCalls: true };
  const first = await reconcileUsageFiles(options);
  const second = await reconcileUsageFiles(options);
  assert.deepEqual(first, second);
  assert.equal(first.result, "PASS");
  const after = [runsPath, mapPath, path].map(file => createHash("sha256").update(readFileSync(file)).digest("hex"));
  assert.deepEqual(after, before);
  const serialized = JSON.stringify(first);
  for (const forbidden of ["result秘密", "Bearer 秘密", "评论秘密", "assistant正文", path, "attribution", "metadata", "session_id"]) {
    assert.ok(!serialized.includes(forbidden), forbidden);
  }
  for (const call of first.runs[0].calls ?? []) {
    assert.match(call.message_ref_sha256, /^[0-9a-f]{64}$/);
    assert.equal(Object.hasOwn(call, "content"), false);
    assert.equal(Object.hasOwn(call, "arguments"), false);
  }
});
