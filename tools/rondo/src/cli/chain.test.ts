/**
 * chain.ts 单测（轮次优化重构方案 §6 复合命令编排层）：纯函数部分。
 * 覆盖：parseFlags 值/开关判定；projectCounts 数组按长度、数值按值、缺失忽略；
 * runChain 的 exposeDataOnPass 嵌套送审残留投影与顶层状态聚合。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliInvocation, parseFlags, projectCounts, runChain } from "./chain.js";

test("parseFlags：--key value 进 values，独立开关进 flags", () => {
  const { values, flags } = parseFlags([
    "delivery", "finalize", "--phase", "all", "--issue", "MULT-1", "--dry-run", "--verbose",
  ]);
  assert.equal(values.phase, "all");
  assert.equal(values.issue, "MULT-1");
  assert.ok(flags.has("dry-run"));
  assert.ok(flags.has("verbose"));
  assert.equal(flags.has("phase"), false);
});

test("parseFlags：最后一个 --flag 无值 → 视为开关", () => {
  const { values, flags } = parseFlags(["--config", "x.json", "--apply"]);
  assert.equal(values.config, "x.json");
  assert.ok(flags.has("apply"));
});

test("projectCounts：数组取长度、数值取原值、缺失键忽略", () => {
  const counts = projectCounts({ created: 3, skipped: [{}, {}], other: "x" }, ["created", "skipped", "other", "missing"]);
  assert.deepEqual(counts, { created: 3, skipped: 2 });
});

test("projectCounts：无匹配字段返回 undefined", () => {
  assert.equal(projectCounts({ a: "x" }, ["b"]), undefined);
  assert.equal(projectCounts(null, ["b"]), undefined);
});

test("cliInvocation：以无 .js 后缀软链接启动时解析为真实 .js 入口", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-chain-entry-link-"));
  const realEntry = join(dir, "dist-entry.js");
  const link = join(dir, "rondo");
  const originalEntry = process.argv[1];
  t.after(() => {
    process.argv[1] = originalEntry;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(realEntry, "process.exit(0);\n", "utf8");
  try {
    symlinkSync(realEntry, link, "file");
  } catch (exc) {
    if (process.platform === "win32") return;
    throw exc;
  }
  process.argv[1] = link;

  assert.deepEqual(cliInvocation(), [process.execPath, realpathSync(realEntry)]);
});

test("cliInvocation：真实 .js 入口直接返回，非 JS 入口仍抛 UnknownError", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-chain-entry-plain-"));
  const entry = join(dir, "leaf.js");
  const nonJs = join(dir, "rondo");
  const originalEntry = process.argv[1];
  t.after(() => {
    process.argv[1] = originalEntry;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(entry, "process.exit(0);\n", "utf8");
  writeFileSync(nonJs, "#!/bin/sh\n", "utf8");

  process.argv[1] = entry;
  assert.deepEqual(cliInvocation(), [process.execPath, realpathSync(entry)]);

  process.argv[1] = nonJs;
  assert.throws(() => cliInvocation(), /无法定位 rondo 入口/);
});

test("runChain：exposeDataOnPass 投影 PASS 叶子的嵌套送审残留，不升格顶层 UNKNOWN", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-chain-expose-pass-"));
  const entry = join(dir, "leaf.cjs");
  const originalEntry = process.argv[1];
  t.after(() => {
    process.argv[1] = originalEntry;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(entry, `process.stdout.write(JSON.stringify({
    result: "PASS",
    steps: { tfs_pr_request: { status: "unknown", detail: "sync-config.json 不可达" } },
  }));`, "utf8");
  process.argv[1] = entry;

  const outcome = runChain([{ name: "materialize", args: [], exposeDataOnPass: true }]);
  assert.equal(outcome.result, "PASS");
  assert.deepEqual(outcome.failed, []);
  assert.deepEqual(outcome.unknown, []);
  const data = outcome.steps.materialize.data as {
    steps: { tfs_pr_request: { status: string; detail: string } };
  };
  assert.equal(data.steps.tfs_pr_request.status, "unknown");
  assert.match(data.steps.tfs_pr_request.detail, /sync-config\.json 不可达/);
});
