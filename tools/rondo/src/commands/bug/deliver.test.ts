import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../index.js", import.meta.url));
const MOCK = fileURLToPath(new URL("../../../test/mock-multica.cjs", import.meta.url));

test("bug deliver 纯 root@ 缺 sync-config 仍 PASS，非 verbose 透出免 PR 送审 skip", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-bug-deliver-root-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  writeFileSync(statePath, JSON.stringify({
    status: "in_progress",
    metadata: {
      "tfs.id": "276081",
      pr_prep: JSON.stringify([{ repo_key: "root@main", source_branch: "main" }]),
    },
  }), "utf8");
  const config = join(dir, "repo-registry.json");
  writeFileSync(config, JSON.stringify({
    runtime: { multica_cli: MOCK, workspace_id: "ws-test" },
    registry: {},
  }), "utf8");
  const evidence = join(dir, "bug-evidence.json");
  writeFileSync(evidence, "{}", "utf8");

  const r = spawnSync(process.execPath, [
    CLI, "bug", "deliver", "--config", config, "--issue", "issue-1", "--evidence", evidence,
  ], { encoding: "utf8", env: { ...process.env, MOCK_STATE: statePath } });
  assert.equal(r.status, 0, `${r.stderr}${r.stdout}`);
  const body = JSON.parse(r.stdout);
  assert.equal(body.result, "PASS");
  assert.deepEqual(body.unknown, []);
  assert.equal(body.steps.materialize.status, "PASS");
  assert.equal(body.steps.materialize.data.steps.tfs_pr_request.status, "skipped");
  assert.match(body.steps.materialize.data.steps.tfs_pr_request.detail, /免 PR 路由/);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.metadata.current_pr, "[]");
  assert.equal(state.status, "in_review");
});
