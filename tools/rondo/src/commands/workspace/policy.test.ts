/**
 * policy.ts 单测（角色模板方案 §7）：patch 合并、角色不变量、名单增删、文件输入、
 * unset、策略键投影与 effective 输出。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPolicySet,
  applyPolicyUnset,
  assigneeIdentity,
  effectivePolicy,
  pickPolicyKeys,
} from "./policy.js";
import { validateRoleTemplate, type RoleTemplate } from "./role-template.js";

const SA = "AI003(DC Copilot) <WINNING\\AI003>";

test("bot 最小配置：role + service_account + admission_tag → 自动补空名单", () => {
  const { next, changes } = applyPolicySet({}, { role: "bot", serviceAccount: SA, admissionTag: "AI-AUTO-DEV" });
  assert.deepEqual(next, {
    role: "bot",
    service_account: SA,
    admission_tag: "AI-AUTO-DEV",
    tag_batch: { assignees: [] },
  });
  assert.ok(changes.some((c) => c.key === "tag_batch.assignees"));
  assert.equal(applyPolicySet({}, { role: "bot", serviceAccount: SA, admissionTag: "AI-AUTO-DEV" }).next.admission_tag, "AI-AUTO-DEV");
});

test("human 最小配置：role + member → approval_mirror_map（键小写）", () => {
  const { next } = applyPolicySet({}, { role: "human", members: [{ key: "lintao", value: "sugar_7678" }] });
  assert.deepEqual(next, { role: "human", approval_mirror_map: { lintao: "sugar_7678" } });
});

test("缺少 role（overlay 也没有）→ 拒绝", () => {
  assert.throws(() => applyPolicySet({}, { approvalKeyword: "批准" }), /需要.*role/);
});

test("角色越界：bot 配 approval/member、human 配 bot 键 → 拒绝", () => {
  assert.throws(
    () => applyPolicySet({ role: "bot" }, { members: [{ key: "lintao", value: "x" }] }),
    /禁止 approval/,
  );
  assert.throws(
    () => applyPolicySet({ role: "human" }, { admissionTag: "AI-AUTO-DEV" }),
    /禁止 service_account/,
  );
});

test("角色切换必须显式清理另一角色专属键", () => {
  const bot = { role: "bot", service_account: SA, admission_tag: "AI-AUTO-DEV", tag_batch: { assignees: [] } };
  assert.throws(() => applyPolicySet(bot, { role: "human" }), /先 unset/);
  const human = { role: "human", approval_mirror_map: { lintao: "sugar_7678" } };
  assert.throws(
    () => applyPolicySet(human, { role: "bot", serviceAccount: SA, admissionTag: "AI-AUTO-DEV" }),
    /approval_mirror_map/,
  );
});

test("补标名单：增量添加去重、按 unique name 删除、文件整表替换", () => {
  const base = { role: "bot", service_account: SA, admission_tag: "AI-AUTO-DEV", tag_batch: { assignees: ["lintao(林涛) <WINNING\\lintao>"] } };
  const added = applyPolicySet(base, { addAssignees: ["lintao(林涛) <WINNING\\lintao>", "zhangsan(张三) <WINNING\\zhangsan>"] }).next;
  assert.deepEqual((added.tag_batch as { assignees: string[] }).assignees, [
    "lintao(林涛) <WINNING\\lintao>",
    "zhangsan(张三) <WINNING\\zhangsan>",
  ]);
  const removed = applyPolicySet(added, { removeAssignees: ["winning\\LINAO", "lintao"] }).next;
  assert.deepEqual((removed.tag_batch as { assignees: string[] }).assignees, ["zhangsan(张三) <WINNING\\zhangsan>"]);
  const replaced = applyPolicySet(removed, { assignees: [] }).next;
  assert.deepEqual((replaced.tag_batch as { assignees: string[] }).assignees, []);
  assert.equal(assigneeIdentity("lintao(林涛) <WINNING\\lintao>"), "lintao");
});

test("tag_batch 规范化：丢弃手工 tag/note，只留 assignees", () => {
  const { next } = applyPolicySet(
    { role: "bot", service_account: SA, admission_tag: "AI-AUTO-DEV", tag_batch: { assignees: [], tag: "X", note: "手写" } },
    {},
  );
  assert.deepEqual(next.tag_batch, { assignees: [] });
});

test("human 受限补标：--tag-batch-tag 写入显式 tag；名单入口与 bot 派生入口拒绝", () => {
  const { next, changes } = applyPolicySet({ role: "human" }, { tagBatchTag: "AI-AUTO-DEV" });
  assert.deepEqual(next.tag_batch, { tag: "AI-AUTO-DEV" });
  assert.ok(changes.some((c) => c.key === "tag_batch.tag"));
  assert.throws(() => applyPolicySet({ role: "human" }, { tagBatchTag: "a;b" }), /;/);
  assert.throws(() => applyPolicySet({ role: "human" }, { addAssignees: ["x"] }), /补标名单/);
  assert.throws(() => applyPolicySet({ role: "human" }, { assignees: [] }), /补标名单/);
  assert.throws(() => applyPolicySet({ role: "bot", serviceAccount: SA, admissionTag: "AI-AUTO-DEV" }, { tagBatchTag: "AI-AUTO-DEV" }), /派生/);
});

test("human 不变量：存量 tag_batch 含 assignees → 任何写入 fail-closed", () => {
  assert.throws(
    () => applyPolicySet({ role: "human", tag_batch: { tag: "AI-AUTO-DEV", assignees: [] } } as never, {}),
    /仅支持 tag/,
  );
});

test("tfs_query：文件行写入 / clear 删除 / 两者同时 → 拒绝", () => {
  const set = applyPolicySet({ role: "human" }, { tfsQueryLines: ["SELECT 1", "FROM workitems"] }).next;
  assert.deepEqual(set.tfs_query, ["SELECT 1", "FROM workitems"]);
  const cleared = applyPolicySet(set, { clearTfsQuery: true }).next;
  assert.equal("tfs_query" in cleared, false);
  assert.throws(() => applyPolicySet(set, { clearTfsQuery: true, tfsQueryLines: ["x"] }), /不能同时/);
  assert.throws(() => applyPolicySet({ role: "human" }, { tfsQueryLines: [] }), /内容为空/);
});

test("bot 不变量：缺 service_account / 缺 admission_tag → 拒绝", () => {
  assert.throws(() => applyPolicySet({ role: "bot" }, {}), /service_account/);
  assert.throws(() => applyPolicySet({ role: "bot", service_account: SA }, {}), /admission_tag/);
});

test("applyPolicyUnset：支持的 key、tag_batch.assignees 置空、未知 key 拒绝", () => {
  const base = { role: "bot", service_account: SA, admission_tag: "AI-AUTO-DEV", tag_batch: { assignees: ["a"] }, tfs_query: ["x"] };
  assert.equal("service_account" in applyPolicyUnset(base, "service_account").next, false);
  assert.deepEqual((applyPolicyUnset(base, "tag_batch.assignees").next.tag_batch as { assignees: string[] }).assignees, []);
  assert.equal("tfs_query" in applyPolicyUnset(base, "tfs_query").next, false);
  assert.throws(() => applyPolicyUnset(base, "workspace_id"), /不支持/);
  // human 不存在名单形态：unset 名单键 → 用法错误；整体删除 tag_batch 正常
  const human = { role: "human", tag_batch: { tag: "AI-AUTO-DEV" } };
  assert.throws(() => applyPolicyUnset(human, "tag_batch.assignees"), /不存在 tag_batch\.assignees/);
  assert.equal("tag_batch" in applyPolicyUnset(human, "tag_batch").next, false);
});

test("pickPolicyKeys：只输出策略键（绑定键与 note/tag 不输出）", () => {
  const overlay = {
    workspace_id: "w",
    project: "p",
    role: "bot",
    service_account: SA,
    admission_tag: "AI-AUTO-DEV",
    tag_batch: { assignees: [], tag: "AI-AUTO-DEV", note: "x" },
    approval_mirror_map: { lintao: "sugar_7678" },
  };
  assert.deepEqual(pickPolicyKeys(overlay), {
    role: "bot",
    service_account: SA,
    admission_tag: "AI-AUTO-DEV",
    tag_batch: { assignees: [] },
    approval_mirror_map: { lintao: "sugar_7678" },
  });
  // human 投影显式 tag 形态
  assert.deepEqual(
    pickPolicyKeys({ role: "human", tag_batch: { tag: "AI-AUTO-DEV" } }),
    { role: "human", tag_batch: { tag: "AI-AUTO-DEV" } },
  );
});

const BOT_TEMPLATE: RoleTemplate = validateRoleTemplate({
  schema_version: 1,
  role: "bot",
  tfs_query_template: ["SELECT 1 WHERE Tags CONTAINS '{{admission_tag}}'"],
  require: ["role", "service_account", "admission_tag", "tag_batch.assignees"],
  forbid: ["approval_mirror_map"],
}, "bot");

test("effectivePolicy：模板插值来源 + 空名单 pending + 不变量", () => {
  const eff = effectivePolicy(
    { role: "bot", service_account: SA, admission_tag: "AI-AUTO-DEV", tag_batch: { assignees: [] } },
    BOT_TEMPLATE,
  );
  assert.equal(eff.query_source, "role_template");
  assert.deepEqual(eff.effective_tfs_query, ["SELECT 1 WHERE Tags CONTAINS 'AI-AUTO-DEV'"]);
  assert.deepEqual(eff.tag_batch, { assignees: [], tag: "AI-AUTO-DEV", effective: "pending_assignees" });
  assert.deepEqual(eff.invariants, { ok: true, problems: [] });
});

test("effectivePolicy：overlay 显式覆盖优先；不变量失败如实上报", () => {
  const eff = effectivePolicy(
    { role: "bot", admission_tag: "AI-AUTO-DEV", tfs_query: ["SELECT custom"], tag_batch: { assignees: ["a"] } },
    BOT_TEMPLATE,
  );
  assert.equal(eff.query_source, "overlay");
  assert.deepEqual(eff.effective_tfs_query, ["SELECT custom"]);
  assert.equal((eff.tag_batch as { effective: string }).effective, "active");
  assert.equal((eff.invariants as { ok: boolean }).ok, false);
  assert.match((eff.invariants as { problems: string[] }).problems[0], /service_account/);
});

const HUMAN_TEMPLATE: RoleTemplate = validateRoleTemplate({
  schema_version: 1,
  role: "human",
  require: [],
  forbid: ["service_account", "admission_tag"],
}, "human");

test("effectivePolicy：human 显式 tag → assignee_self 生效；无配置 → null", () => {
  const on = effectivePolicy({ role: "human", tag_batch: { tag: "AI-AUTO-DEV" } }, HUMAN_TEMPLATE);
  assert.deepEqual(on.tag_batch, { tag: "AI-AUTO-DEV", scope: "assignee_self", effective: "active" });
  assert.deepEqual(on.invariants, { ok: true, problems: [] });
  const off = effectivePolicy({ role: "human" }, HUMAN_TEMPLATE);
  assert.equal(off.tag_batch, null);
});
