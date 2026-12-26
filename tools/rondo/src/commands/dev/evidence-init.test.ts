import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { buildEvidenceScaffold, defaultEvidencePath } from "./evidence-init.js";

test("defaultEvidencePath：无 repo 或多 repo 用 evidence-<tfsId>.json；单 repo 加后缀", () => {
  const chg = join("/c/chg");
  assert.equal(defaultEvidencePath(chg, "275081", []), join(chg, "evidence-275081.json"));
  assert.equal(defaultEvidencePath(chg, "275081", ["app", "api"]), join(chg, "evidence-275081.json"));
  assert.equal(defaultEvidencePath(chg, "275081", ["app"]), join(chg, "evidence-275081-app.json"));
  assert.equal(defaultEvidencePath(chg, "275081", ["root"]), join(chg, "evidence-275081-root.json"));
});

test("buildEvidenceScaffold：语义字段全留空（不预填 PASS），机械事实预填且不共享引用", () => {
  const contractFiles = { algorithm: "sha256" as const, files: { "proposal.md": "abc", "tasks.md": "def" } };
  const commits = [{ repo_path: "/run/app", branch: "feat/1", sha: "a".repeat(40) }];
  const scaffold = buildEvidenceScaffold({ changeRef: "chg-1", taskRefs: ["1.1", "1.2"], commits, contractFiles });
  assert.equal(scaffold.change_ref, "chg-1");
  assert.deepEqual(scaffold.task_refs, ["1.1", "1.2"]);
  assert.deepEqual(scaffold.local_validation, { result: "", summary: "", evidence_refs: [] });
  assert.deepEqual(scaffold.code_review, { result: "", findings: [] });
  assert.equal((scaffold.pr_preparation as Record<string, unknown>).result, undefined);
  assert.equal(scaffold.pr_preparation.required, true);
  assert.equal(scaffold.pr_preparation.title, "");
  assert.equal(scaffold.pr_preparation.description_ref, "");
  assert.deepEqual(scaffold.blockers, []);
  assert.deepEqual(scaffold.commits, commits);
  assert.deepEqual(scaffold.contract_files, contractFiles);
  assert.notEqual(scaffold.commits, commits);
  assert.notEqual(scaffold.contract_files.files, contractFiles.files);
  assert.deepEqual(scaffold.task_refs, ["1.1", "1.2"]);
});
