import assert from "node:assert/strict";
import { test } from "node:test";
import {
  planResourceChanges,
  planWorkspaceRepoChanges,
  type ProjectResourceCurrent,
} from "./resources-reconcile.js";
import type { DesiredRepo } from "../../clients/repo-context.js";

const desired: DesiredRepo[] = [
  { repoId: "root", url: "https://e.com/root.git", ref: "master" },
  { repoId: "app", url: "https://e.com/app.git", ref: "dev" },
  { repoId: "web", url: "https://e.com/web.git", ref: "dev" },
];

function gh(id: string, url: string, ref?: string): ProjectResourceCurrent {
  return { id, resource_type: "github_repo", label: id, resource_ref: { url, ...(ref ? { ref } : {}) } };
}

test("层①：全量缺失 → 全部待挂", () => {
  const plan = planResourceChanges(desired, []);
  assert.deepEqual(plan.add, desired);
  assert.deepEqual(plan.unchanged, []);
  assert.deepEqual(plan.refDrift, []);
  assert.deepEqual(plan.localDirectory, []);
  assert.deepEqual(plan.strayGithubRepo, []);
});

test("层①：URL 匹配按 ref 分流 unchanged / refDrift；refDrift 不进 add", () => {
  const plan = planResourceChanges(desired, [
    gh("r1", "https://e.com/root.git", "master"),
    gh("r2", "https://e.com/app.git", "release"),
  ]);
  assert.deepEqual(plan.unchanged, [desired[0]]);
  assert.deepEqual(plan.add, [desired[2]]);
  assert.deepEqual(plan.refDrift, [
    { repoId: "app", url: "https://e.com/app.git", mountedRef: "release", desiredRef: "dev" },
  ]);
});

test("层①：已挂无 ref 视为漂移（mountedRef undefined）", () => {
  const plan = planResourceChanges([desired[0]], [gh("r1", "https://e.com/root.git")]);
  assert.deepEqual(plan.refDrift, [
    { repoId: "root", url: "https://e.com/root.git", mountedRef: undefined, desiredRef: "master" },
  ]);
});

test("层①：local_directory 与 stray 列明；其他资源类型不参与", () => {
  const plan = planResourceChanges([desired[0]], [
    gh("r1", "https://e.com/root.git", "master"),
    gh("r9", "https://e.com/ghost.git", "dev"),
    { id: "l1", resource_type: "local_directory", label: "旧本地目录" },
    { id: "s3", resource_type: "object_storage", label: "无关类型" },
  ]);
  assert.deepEqual(plan.unchanged, [desired[0]]);
  assert.deepEqual(plan.localDirectory, [{ id: "l1", label: "旧本地目录" }]);
  assert.deepEqual(plan.strayGithubRepo, [{ id: "r9", url: "https://e.com/ghost.git", ref: "dev" }]);
  // object_storage 原样保留，不出现在任何分类
  assert.ok(!JSON.stringify(plan).includes("s3"));
});

test("层①：stray github_repo 缺 resource_ref 不崩", () => {
  const plan = planResourceChanges(desired, [{ id: "rx", resource_type: "github_repo" }]);
  assert.deepEqual(plan.strayGithubRepo, [{ id: "rx", url: undefined, ref: undefined }]);
});

test("层②：add / unchanged / stray 三分", () => {
  const plan = planWorkspaceRepoChanges(
    ["https://e.com/root.git", "https://e.com/app.git"],
    ["https://e.com/app.git", "https://e.com/old.git"],
  );
  assert.deepEqual(plan.add, ["https://e.com/root.git"]);
  assert.deepEqual(plan.unchanged, ["https://e.com/app.git"]);
  assert.deepEqual(plan.stray, ["https://e.com/old.git"]);
});

test("层②：全量一致与全量缺失", () => {
  assert.deepEqual(planWorkspaceRepoChanges(["a", "b"], ["a", "b"]), { add: [], unchanged: ["a", "b"], stray: [] });
  assert.deepEqual(planWorkspaceRepoChanges(["a"], []), { add: ["a"], unchanged: [], stray: [] });
  assert.deepEqual(planWorkspaceRepoChanges([], ["a"]), { add: [], unchanged: [], stray: ["a"] });
});
