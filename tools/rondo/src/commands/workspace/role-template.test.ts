/**
 * role-template.ts 单测（角色模板方案 §6 / §8 / §9）。
 * 覆盖：模板结构校验（绑定键/未知键/版本/角色）、占位符、插值、overlay 不变量、
 * role 选择与 --role 断言矩阵、真实模板文件与现网 WIQL 对齐。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveMulticaRoot } from "../../clients/repo-root.js";
import {
  assertOverlayAgainstRoleTemplate,
  hasBotOnlyKeys,
  interpolateTemplate,
  loadRoleTemplate,
  resolveRoleForRun,
  validateAdmissionTag,
  validateRoleTemplate,
} from "./role-template.js";

const BOT_QUERY = [
  "SELECT [System.Id], [System.WorkItemType], [System.Title], [System.AssignedTo],",
  "       [System.State], [System.Tags], [System.CreatedDate], [System.ChangedDate]",
  "FROM workitems",
  "WHERE [System.WorkItemType] IN ('需求','Bug')",
  "  AND [System.State] IN ('已建议','已分析','活动')",
  "  AND [System.Tags] CONTAINS '{{admission_tag}}'",
  "  AND [System.AssignedTo] IN ({{assignees}})",
  "  AND [System.Tags] NOT CONTAINS 'multica:hold'",
  "  AND [System.Tags] NOT CONTAINS 'multica:blocked'",
  "ORDER BY [System.ChangedDate]",
];

const BOT_TPL = {
  schema_version: 1,
  role: "bot",
  tfs_query_template: BOT_QUERY,
  require: ["role", "service_account", "admission_tag", "tag_batch.assignees"],
  forbid: ["approval_mirror_map"],
  tag_batch_tag_from: "admission_tag",
};

const HUMAN_TPL = {
  schema_version: 1,
  role: "human",
  require: [],
  forbid: ["service_account", "admission_tag"],
};

test("模板校验：合法 bot/human 通过", () => {
  assert.equal(validateRoleTemplate(BOT_TPL, "bot").tag_batch_tag_from, "admission_tag");
  assert.deepEqual(validateRoleTemplate(HUMAN_TPL, "human").forbid, ["service_account", "admission_tag"]);
});

test("模板校验：绑定键/未知键/版本/角色不一致 → 拒绝", () => {
  assert.throws(() => validateRoleTemplate({ ...BOT_TPL, workspace_id: "w" }, "bot"), /绑定键/);
  assert.throws(() => validateRoleTemplate({ ...BOT_TPL, whatever: 1 }, "bot"), /未知键/);
  assert.throws(() => validateRoleTemplate({ ...BOT_TPL, schema_version: 2 }, "bot"), /schema_version/);
  assert.throws(() => validateRoleTemplate(BOT_TPL, "human"), /role 字段不一致/);
});

test("模板校验：未知占位符 / human 携带查询模板 / require-forbid 重叠 → 拒绝", () => {
  assert.throws(
    () => validateRoleTemplate({ ...BOT_TPL, tfs_query_template: ["SELECT '{{nope}}'"] }, "bot"),
    /未知占位符/,
  );
  assert.throws(
    () => validateRoleTemplate({ ...HUMAN_TPL, tfs_query_template: ["SELECT 1"] }, "human"),
    /仅 bot/,
  );
  assert.throws(
    () => validateRoleTemplate({ ...BOT_TPL, require: ["service_account"], forbid: ["service_account"] }, "bot"),
    /重叠/,
  );
});

test("loadRoleTemplate：文件缺失 → UnknownError", () => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-role-"));
  try {
    assert.throws(() => loadRoleTemplate(dir, "bot"), /不存在/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadRoleTemplate：真实模板文件存在且 bot 查询模板与现网 WIQL 逐行一致", (t) => {
  let root: string;
  try {
    root = resolveMulticaRoot().multicaRoot;
  } catch {
    t.skip("不在 monorepo 内，跳过真实模板核对");
    return;
  }
  const shared = join(root, "workspace-skills", "_shared");
  const bot = loadRoleTemplate(shared, "bot");
  const human = loadRoleTemplate(shared, "human");
  assert.equal(bot.role, "bot");
  assert.equal(human.role, "human");
  assert.deepEqual(bot.tfs_query_template, BOT_QUERY, "bot 模板必须与迁移前 overlay 的 WIQL 逐行一致");
});

test("interpolateTemplate：替换 admission_tag；残留占位符/空值 → 拒绝", () => {
  assert.deepEqual(interpolateTemplate(["a '{{admission_tag}}' b"], { admission_tag: "AI-AUTO-DEV" }), ["a 'AI-AUTO-DEV' b"]);
  assert.throws(() => interpolateTemplate(["x {{other}}"], { admission_tag: "t" }), /残留/);
  assert.throws(() => interpolateTemplate(["x {{admission_tag}}"], { admission_tag: "  " }), /值为空/);
});

test("validateAdmissionTag：空 / 含 ';' / 含 ',' → 拒绝", () => {
  assert.equal(validateAdmissionTag(" AI-AUTO-DEV "), "AI-AUTO-DEV");
  assert.throws(() => validateAdmissionTag(""), /非空/);
  assert.throws(() => validateAdmissionTag("a;b"), /;/);
  assert.throws(() => validateAdmissionTag("a,b"), /,/);
});

test("assertOverlayAgainstRoleTemplate：require 缺失 / forbid 越界 → 拒绝；human 合法通过", () => {
  const bot = validateRoleTemplate(BOT_TPL, "bot");
  assert.throws(() => assertOverlayAgainstRoleTemplate({ role: "bot" }, bot), /service_account/);
  assert.throws(
    () => assertOverlayAgainstRoleTemplate({
      role: "bot", service_account: "SA", admission_tag: "AI-AUTO-DEV", tag_batch: { assignees: [] }, approval_mirror_map: { lintao: "x" },
    }, bot),
    /禁止配置 approval_mirror_map/,
  );
  assert.doesNotThrow(() => assertOverlayAgainstRoleTemplate({
    role: "bot", service_account: "SA", admission_tag: "AI-AUTO-DEV", tag_batch: { assignees: [] },
  }, bot));
  const human = validateRoleTemplate(HUMAN_TPL, "human");
  assert.doesNotThrow(() => assertOverlayAgainstRoleTemplate({ role: "human", approval_mirror_map: { lintao: "sugar_7678" } }, human));
  assert.throws(() => assertOverlayAgainstRoleTemplate({ role: "human", service_account: "SA" }, human), /禁止配置 service_account/);
});

test("human 受限 tag_batch：允许显式 tag；assignees/未知键/空 tag/分隔符 → 拒绝", () => {
  const human = validateRoleTemplate(HUMAN_TPL, "human");
  assert.doesNotThrow(() => assertOverlayAgainstRoleTemplate({ role: "human", tag_batch: { tag: "AI-AUTO-DEV" } }, human));
  assert.throws(
    () => assertOverlayAgainstRoleTemplate({ role: "human", tag_batch: { tag: "AI-AUTO-DEV", assignees: [] } }, human),
    /仅支持 tag/,
  );
  assert.throws(
    () => assertOverlayAgainstRoleTemplate({ role: "human", tag_batch: { note: "x" } }, human),
    /仅支持 tag/,
  );
  assert.throws(() => assertOverlayAgainstRoleTemplate({ role: "human", tag_batch: {} }, human), /非空/);
  assert.throws(() => assertOverlayAgainstRoleTemplate({ role: "human", tag_batch: { tag: "a;b" } }, human), /;/);
  assert.throws(() => assertOverlayAgainstRoleTemplate({ role: "human", tag_batch: "AI-AUTO-DEV" }, human), /必须是对象/);
});

test("resolveRoleForRun：overlay.role 是唯一事实，--role 仅断言", () => {
  assert.equal(resolveRoleForRun({ role: "bot" }, "bot"), "bot");
  assert.throws(() => resolveRoleForRun({ role: "human" }, "bot"), /断言失败/);
  assert.throws(() => resolveRoleForRun({}, "bot"), /未记录 role/);
  assert.throws(() => resolveRoleForRun({ service_account: "SA" }, undefined), /未记录 role/);
  assert.equal(resolveRoleForRun({}, undefined), undefined);
  assert.equal(resolveRoleForRun({ approval_mirror_map: { lintao: "x" } }, undefined), undefined);
  assert.throws(() => resolveRoleForRun({ role: "nope" }, undefined), /非法/);
});

test("hasBotOnlyKeys：service_account / admission_tag / tag_batch 任一在场", () => {
  assert.equal(hasBotOnlyKeys({}), false);
  assert.equal(hasBotOnlyKeys({ tfs_query: ["x"] }), false);
  assert.equal(hasBotOnlyKeys({ service_account: "SA" }), true);
  assert.equal(hasBotOnlyKeys({ admission_tag: "AI-AUTO-DEV" }), true);
  assert.equal(hasBotOnlyKeys({ tag_batch: { assignees: [] } }), true);
});

test("测试夹具与真实模板同步漂移防护：human 模板不含 bot 键", (t) => {
  let root: string;
  try {
    root = resolveMulticaRoot().multicaRoot;
  } catch {
    t.skip("不在 monorepo 内，跳过真实模板核对");
    return;
  }
  const shared = join(root, "workspace-skills", "_shared");
  const human = loadRoleTemplate(shared, "human");
  assert.ok((human.forbid ?? []).includes("service_account"));
  assert.ok(!(human.forbid ?? []).includes("tag_batch"), "human 受限 tag_batch 支持后 forbid 不应再含 tag_batch");
  assert.equal(human.tfs_query_template, undefined);
});
