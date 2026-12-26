/**
 * autopilot-roles.ts 单测（2026-12-07）：autopilot 按工作区角色过滤。
 * 覆盖：未声明 roles 全角色生成 / 声明后仅命中角色生成 / role 未记录时不生成受限条目 /
 * roles 校验（空数组、非法值、重复值）/ 过滤保持原清单顺序。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { filterAutopilotsByRole, validateAutopilotRoles } from "./autopilot-roles.js";

const tfsSync = { title: "TFS Sync" };
const prSync = { title: "PR Status Sync" };
const tagBatch = { title: "TFS Tag Batch", roles: ["bot"] as const };
const bridge = { title: "TFS Approval Bridge", roles: ["bot"] as const };
const manifest = [tfsSync, prSync, tagBatch, bridge];

test("entries without roles are generated in both workspaces", () => {
  assert.deepEqual(filterAutopilotsByRole(manifest, "bot").map((a) => a.title), ["TFS Sync", "PR Status Sync", "TFS Tag Batch", "TFS Approval Bridge"]);
  assert.deepEqual(filterAutopilotsByRole(manifest, "human").map((a) => a.title), ["TFS Sync", "PR Status Sync"]);
});

test("unknown role does not generate role-scoped entries (fail-safe)", () => {
  assert.deepEqual(filterAutopilotsByRole(manifest, undefined).map((a) => a.title), ["TFS Sync", "PR Status Sync"]);
});

test("role-scoped entry is filtered out of non-matching workspaces", () => {
  const humanOnly = [{ title: "Human Mirror", roles: ["human"] as const }, tfsSync];
  assert.deepEqual(filterAutopilotsByRole(humanOnly, "human").map((a) => a.title), ["Human Mirror", "TFS Sync"]);
  assert.deepEqual(filterAutopilotsByRole(humanOnly, "bot").map((a) => a.title), ["TFS Sync"]);
});

test("filter preserves manifest order", () => {
  assert.deepEqual(filterAutopilotsByRole(manifest, "bot").map((a) => a.title), manifest.map((a) => a.title));
});

test("roles validation rejects empty, illegal and duplicate values", () => {
  assert.deepEqual(validateAutopilotRoles(manifest), []);
  assert.deepEqual(validateAutopilotRoles([{ title: "A" }, { title: "B", roles: ["bot", "human"] }]), []);
  assert.ok(validateAutopilotRoles([{ title: "A", roles: [] }])[0].includes("非空数组"));
  assert.ok(validateAutopilotRoles([{ title: "A", roles: ["robot"] }])[0].includes("非法值"));
  assert.ok(validateAutopilotRoles([{ title: "A", roles: ["bot", "bot"] }])[0].includes("重复值"));
});
