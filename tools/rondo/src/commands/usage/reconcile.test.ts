import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../index.js", import.meta.url));

interface Fixture {
  dir: string;
  runs: string;
  map: string;
  session: string;
}

function fixture(t: TestContext, outputTokens = 2): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "rondo-usage-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = join(dir, "session.jsonl");
  const runs = join(dir, "runs.json");
  const map = join(dir, "map.json");
  writeFileSync(session, JSON.stringify({
    type: "message",
    id: "assistant-1",
    message: {
      role: "assistant",
      provider: "wincode",
      model: "model-fixture",
      content: [{ type: "text", text: "不得输出的正文" }],
      usage: { input: 3, cacheRead: 4, cacheWrite: 0, output: 2 },
    },
  }) + "\n", "utf8");
  writeFileSync(runs, JSON.stringify([{
    id: "run-1",
    workspace_id: "workspace-fixture",
    agent_id: "agent-fixture",
    result: { session_id: session, output: "result秘密" },
    usage: [{
      provider: "pi",
      model: "model-fixture",
      input_tokens: 3,
      cache_read_tokens: 4,
      cache_write_tokens: 0,
      output_tokens: outputTokens,
    }],
  }]), "utf8");
  writeFileSync(map, JSON.stringify({ "run-1": session }), "utf8");
  return { dir, runs, map, session };
}

function invoke(args: string[]) {
  return spawnSync(process.execPath, [cli, "usage", "reconcile", ...args], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
    timeout: 20_000,
  });
}

test("CLI 默认只出摘要，--events 才出逐调用事件，stdout 无正文和路径", (t) => {
  const files = fixture(t);
  const args = ["--runs", files.runs, "--session-map", files.map, "--output", "json"];
  const summary = invoke(args);
  assert.equal(summary.status, 0, summary.stderr);
  const summaryJson = JSON.parse(summary.stdout);
  assert.equal(summaryJson.result, "PASS");
  assert.equal(summaryJson.call_count, 1);
  assert.equal(Object.hasOwn(summaryJson.runs[0], "calls"), false);

  const events = invoke([...args, "--events"]);
  assert.equal(events.status, 0, events.stderr);
  const eventsJson = JSON.parse(events.stdout);
  assert.equal(eventsJson.runs[0].calls.length, 1);
  assert.equal(eventsJson.runs[0].calls[0].schema_version, "model-call-usage/v1");
  for (const forbidden of ["不得输出的正文", "result秘密", files.session, files.dir]) {
    assert.ok(!events.stdout.includes(forbidden), forbidden);
  }
});

test("CLI 对账不一致 exit 2，仍输出 platform/projected/delta", (t) => {
  const files = fixture(t, 9);
  const result = invoke(["--runs", files.runs, "--session-map", files.map]);
  assert.equal(result.status, 2, result.stderr);
  const json = JSON.parse(result.stdout);
  assert.equal(json.result, "MISMATCH");
  assert.equal(json.runs[0].usage_groups[0].platform_usage.output, 9);
  assert.equal(json.runs[0].usage_groups[0].projected_usage.output, 2);
  assert.equal(json.runs[0].usage_groups[0].delta.output, -7);
});

test("CLI 输入文件缺失 exit 3，错误不回显绝对路径", (t) => {
  const files = fixture(t);
  const missing = join(files.dir, "missing.json");
  const result = invoke(["--runs", missing, "--session-map", files.map]);
  assert.equal(result.status, 3, result.stderr);
  const json = JSON.parse(result.stdout);
  assert.equal(json.result, "UNAVAILABLE");
  assert.deepEqual(json.coverage_warnings, ["runs_file_unavailable"]);
  assert.ok(!result.stdout.includes(files.dir));
});

test("CLI 用法错误 exit 64，不输出伪对账 JSON", () => {
  for (const args of [[], ["--runs", "only.json"], ["--runs", "a", "--session-map", "b", "--output", "text"], ["--unknown"]]) {
    const result = invoke(args);
    assert.equal(result.status, 64, args.join(" "));
    assert.equal(result.stdout, "");
  }
});
