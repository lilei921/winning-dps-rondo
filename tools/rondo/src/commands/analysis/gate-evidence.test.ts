/**
 * changeEvidenceDigest 的 LF 规范化（master-convergence-plan）：
 * 同一逻辑内容以 LF / CRLF 落盘时 digest 必须相等——per-task worktree 模型下
 * Gate 与 complete 常落在不同 worktree，Windows checkout 的换行转换不得造成假漂移。
 * 同时钉住：内容真实变化仍改变 digest；handoff.json canonicalJson 语义不受影响。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeEvidenceDigest } from "./gate-evidence.js";

function setup(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "rondo-gate-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "logs"), { recursive: true });
  return dir;
}

const FILES: Record<string, string> = {
  ".openspec.yaml": "schema: intentional-change\ncreated: 2026-11-17\n",
  "proposal.md": "# 提案\n\n正文\n",
  "tasks.md": "## Tasks\n\n- [ ] 1.1 事项\n",
  "logs/ai-review.md": "# Review\n\nAPPROVED\n",
};

/** 引用 logs/ai-review.md 进入证据集（ai_review.findings_ref 契约路径）。 */
const META: Record<string, unknown> = {
  "analysis.ai_review.findings_ref": "logs/ai-review.md",
};

function writeAll(dir: string, eol: "\n" | "\r\n", mutate = false): void {
  for (const [name, text] of Object.entries(FILES)) {
    const body = (mutate && name === "tasks.md" ? text.replace("1.1", "1.2") : text).replace(/\n/g, eol);
    writeFileSync(join(dir, ...name.split("/")), body);
  }
}

test("LF 与 CRLF 工作树产出相同 change_digest", (t) => {
  const lf = setup(t);
  const crlf = setup(t);
  writeAll(lf, "\n");
  writeAll(crlf, "\r\n");
  assert.equal(changeEvidenceDigest(lf, META), changeEvidenceDigest(crlf, META));
});

test("内容真实变化仍改变 digest（规范化不吞差异）", (t) => {
  const a = setup(t);
  const b = setup(t);
  writeAll(a, "\n");
  writeAll(b, "\n", true);
  assert.notEqual(changeEvidenceDigest(a, META), changeEvidenceDigest(b, META));
});

test("analysis-handoff.json：gate 顶层字段豁免与 canonicalJson 语义保持", (t) => {
  const a = setup(t);
  const b = setup(t);
  writeAll(a, "\n");
  writeAll(b, "\r\n");
  const handoff = JSON.stringify({ issue: "MULT-X", gate: { result: "PASS", note: "豁免字段" }, facts: { a: 1 } });
  writeFileSync(join(a, "analysis-handoff.json"), handoff);
  // 键序不同 + gate 内容不同 + CRLF 落盘：规范化与 canonicalJson 后仍应等价
  const handoffReordered = "{\r\n  \"facts\": {\"a\": 1},\r\n  \"gate\": {\"result\": \"FAIL\"},\r\n  \"issue\": \"MULT-X\"\r\n}\r\n";
  writeFileSync(join(b, "analysis-handoff.json"), handoffReordered);
  assert.equal(changeEvidenceDigest(a, META), changeEvidenceDigest(b, META));
});
