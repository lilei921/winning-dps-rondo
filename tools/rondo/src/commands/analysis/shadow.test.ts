import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../index.js", import.meta.url));
const MOCK = fileURLToPath(new URL("../../../test/mock-multica.cjs", import.meta.url));

test("stage/complete 影子闸先于 facts 与 Git：含空串胎记也 PASS noop，状态零变化", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-analysis-shadow-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = join(dir, "registry.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-test" },
    registry: { r1: { repo_path: "r1", repo_url: "https://example.invalid/r1", tfs_project: "Proj" } },
  }), "utf8");
  const missingFacts = join(dir, "must-not-be-read.json");
  const missingRoot = join(dir, "must-not-be-used");

  for (const value of ["review", "running", ""]) {
    for (const command of ["stage", "complete"]) {
      const statePath = join(dir, `state-${command}-${value || "empty"}.json`);
      const initial = JSON.stringify({ status: "in_progress", metadata: { "tfs.bot_state": value } });
      writeFileSync(statePath, initial, "utf8");
      const r = spawnSync(process.execPath, [CLI,
        "analysis", command, "--issue", "issue-1", "--facts", missingFacts,
        "--workspace-id", "ws-test", "--registry-config", cfg,
        "--root-repo", missingRoot, "--multica", MOCK,
      ], { encoding: "utf8", env: { ...process.env, MOCK_STATE: statePath } });
      assert.equal(r.status, 0, `${command}/${JSON.stringify(value)}: ${r.stderr}${r.stdout}`);
      const body = JSON.parse(r.stdout);
      assert.equal(body.result, "PASS");
      assert.equal(body.noop, true);
      assert.equal(body.changed, false);
      assert.deepEqual(body.metadata_keys, []);
      assert.match(body.reason, /tfs\.bot_state/);
      assert.equal(readFileSync(statePath, "utf8"), initial);
    }
  }
});
