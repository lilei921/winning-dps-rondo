/**
 * sync.ts D2 纯函数单测（bot 自动跑方案 §10-D2）：resolveTfsQuery overlay 覆盖钩子。
 * 缺省 = base 原对象零变化；字符串/行数组统一渲染为行数组；非法输入 fail-closed。
 * D11（§10-D11）：renderSyncConfig 的 tag_batch 顶层透传——缺段不渲染，给段轻校验后原样落。
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatAssigneesForWiql, policyRenderTarget, POLICY_RENDER_KEY, renderRegistry, resolveTfsQuery, renderSyncConfig, renderSyncConfigWithRole, syncConfigTargetSkills, validateTagBatchAssignees } from "./sync.js";
import { validateRoleTemplate } from "./role-template.js";

const BASE = { query_command: ["rondo", "query", "--wiql", "SELECT ... WHERE AssignedTo = @me"], query_command_note: "基线说明" };

test("overlay 无 tfs_query → 返回 base 原对象（零变化）", () => {
  assert.equal(resolveTfsQuery(BASE, undefined), BASE);
});

test("tfs_query 单字符串 → 替换 WIQL 单参数，命令前缀原样保留，base 其他键保留", () => {
  const out = resolveTfsQuery(BASE, "SELECT ... WHERE Tags CONTAINS 'AI-AUTO-DEV'");
  assert.deepEqual(out.query_command, ["rondo", "query", "--wiql", "SELECT ... WHERE Tags CONTAINS 'AI-AUTO-DEV'"]);
  assert.equal(out.query_command_note, "基线说明");
  assert.deepEqual(BASE.query_command[3], "SELECT ... WHERE AssignedTo = @me", "base 不被污染");
});

test("tfs_query 行数组 → 单行 join 成单个 argv 元素（换行在 Windows cmd shim 会被截断）", () => {
  const lines = ["SELECT a", "FROM workitems", "WHERE x"];
  const out = resolveTfsQuery(BASE, lines);
  assert.deepEqual(out.query_command, ["rondo", "query", "--wiql", "SELECT a FROM workitems WHERE x"]);
  assert.ok(!String(out.query_command[3]).includes("\n"), "渲染产物不得含换行");
});

test("tfs_query 非法（空数组/空串/非字符串元素）→ fail-closed 抛错", () => {
  assert.throws(() => resolveTfsQuery(BASE, []), /tfs_query/);
  assert.throws(() => resolveTfsQuery(BASE, "   "), /tfs_query/);
  assert.throws(() => resolveTfsQuery(BASE, ["ok", " "]), /tfs_query/);
  // @ts-expect-error 运行期防御：非字符串元素
  assert.throws(() => resolveTfsQuery(BASE, [1]), /tfs_query/);
});

test("base query_command 缺 --wiql 参数位 → fail-closed 抛错（不猜前缀）", () => {
  assert.throws(() => resolveTfsQuery({ query_command: ["SELECT ..."] }, "SELECT 1"), /--wiql/);
  assert.throws(() => resolveTfsQuery({}, "SELECT 1"), /--wiql/);
});

// --- D11：renderSyncConfig 的 tag_batch 顶层渲染 ---

const SYNC_BASE = {
  tfs: { query_command: ["SELECT ... WHERE AssignedTo = @me"] },
  multica: { cli: "multica", intake_agent: "TFS Sync Agent", initial_status: "backlog", cli_note: "n" },
  sync: { status_field: "System.State" },
};
const OVERLAY_MIN = { workspace_id: "ws-1", project: "proj-1" };

test("overlay 无 tag_batch → 渲染结果不含 tag_batch 键（行为零变化）", () => {
  const out = renderSyncConfig(SYNC_BASE, OVERLAY_MIN);
  assert.equal("tag_batch" in out, false);
  assert.equal(out.sync, SYNC_BASE.sync, "无 service_account 时 sync 原对象零变化");
});

test("overlay 有 tag_batch → 顶层原样透传（含空名单 = 待配形态）", () => {
  const out = renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, tag_batch: { assignees: [], tag: "AI-AUTO-DEV" } });
  assert.deepEqual(out.tag_batch, { assignees: [], tag: "AI-AUTO-DEV" });
  const out2 = renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, tag_batch: { assignees: ["lintao(林涛) <WINNING\\lintao>"] } });
  assert.deepEqual(out2.tag_batch, { assignees: ["lintao(林涛) <WINNING\\lintao>"] });
});

test("tag_batch 非法（assignees 非数组/含空串，tag 空串）→ fail-closed 抛错", () => {
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, tag_batch: { assignees: [""] } }), /tag_batch\.assignees/);
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, tag_batch: { tag: "  " } }), /tag_batch\.tag/);
  // @ts-expect-error 运行期防御：assignees 非数组
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, tag_batch: { assignees: "x" } }), /tag_batch\.assignees/);
});

// --- D10/D13：renderSyncConfig 的 approval 三键 sync 段透传 ---

test("approval 三键缺省 → sync 原对象零变化（ skipped 零写入语义）", () => {
  const out = renderSyncConfig(SYNC_BASE, OVERLAY_MIN);
  assert.equal(out.sync, SYNC_BASE.sync);
  assert.equal("approval_mirror_map" in out.sync, false);
});

test("approval 三键配置 → sync 段原样透传；与 service_account 共存键序稳定", () => {
  const out = renderSyncConfig(SYNC_BASE, {
    ...OVERLAY_MIN,
    service_account: "AI003(DC Copilot) <WINNING\\AI003>",
    approval_keyword: "批准",
    approval_timeout_hours: 24,
    approval_mirror_map: { lintao: "sugar_7678" },
  });
  assert.deepEqual(out.sync, {
    status_field: "System.State",
    service_account: "AI003(DC Copilot) <WINNING\\AI003>",
    approval_keyword: "批准",
    approval_timeout_hours: 24,
    approval_mirror_map: { lintao: "sugar_7678" },
  });
});

test("approval 三键非法（空关键词/非正数超时/空映射值）→ fail-closed 抛错", () => {
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, approval_keyword: "  " }), /approval_keyword/);
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, approval_timeout_hours: 0 }), /approval_timeout_hours/);
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, approval_timeout_hours: -1 }), /approval_timeout_hours/);
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, approval_mirror_map: { lintao: "" } }), /approval_mirror_map/);
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, approval_mirror_map: { "": "x" } }), /approval_mirror_map/);
  // @ts-expect-error 运行期防御：mirror_map 非对象
  assert.throws(() => renderSyncConfig(SYNC_BASE, { ...OVERLAY_MIN, approval_mirror_map: ["lintao"] }), /approval_mirror_map/);
});

// --- sync-config 渲染目标双写（2026-12-16 技能合并：tfs-sync/finalize-delivery/pull-request/
//     bug-delivery/delivery-flow 五处收敛为 platform-sync + delivery 两处）---

test("syncConfigTargetSkills：scope 命中清单与固定键序（platform-sync → delivery）", () => {
  assert.deepEqual(syncConfigTargetSkills(new Set(["platform-sync", "delivery"])), ["platform-sync", "delivery"]);
  assert.deepEqual(syncConfigTargetSkills(new Set(["delivery", "platform-sync"])), ["platform-sync", "delivery"]);
  assert.deepEqual(syncConfigTargetSkills(new Set(["delivery"])), ["delivery"]);
  assert.deepEqual(syncConfigTargetSkills(new Set(["platform-sync"])), ["platform-sync"]);
  // 合并后旧包名不再渲染（防漏写：旧名不得复活）
  assert.deepEqual(syncConfigTargetSkills(new Set(["tfs-sync", "finalize-delivery", "pull-request", "bug-delivery", "delivery-flow"])), []);
  assert.deepEqual(syncConfigTargetSkills(new Set(["analysis", "engineering"])), []);
});

// --- 角色模板路径：三层合并（角色模板方案 §8） ---

const BOT_QUERY_LINES = [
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

const BOT_TEMPLATE = validateRoleTemplate({
  schema_version: 1,
  role: "bot",
  tfs_query_template: BOT_QUERY_LINES,
  require: ["role", "service_account", "admission_tag", "tag_batch.assignees"],
  forbid: ["approval_mirror_map"],
  tag_batch_tag_from: "admission_tag",
}, "bot");

const HUMAN_TEMPLATE = validateRoleTemplate({
  schema_version: 1,
  role: "human",
  require: [],
  forbid: ["service_account", "admission_tag"],
}, "human");

const ROLE_BASE = {
  admission: { tag: "AI-AUTO-DEV" },
  tfs: { query_command: ["rondo", "query", "--wiql", "SELECT ... WHERE AssignedTo = @me"] },
  multica: { cli: "multica", intake_agent: "TFS Sync Agent", initial_status: "backlog", cli_note: "n" },
  sync: { status_field: "System.State" },
};
const SA = "AI003(DC Copilot) <WINNING\\AI003>";
const BOT_OVERLAY = {
  workspace_id: "ws-1",
  project: "proj-1",
  role: "bot",
  service_account: SA,
  admission_tag: "AI-AUTO-DEV",
  tag_batch: { assignees: [] },
};

test("bot 角色：模板插值 WIQL + tag_batch.tag 派生 + 空名单渲染哨兵", () => {
  const out = renderSyncConfigWithRole(ROLE_BASE, BOT_TEMPLATE, BOT_OVERLAY as never);
  assert.match(String(out.tfs.query_command[3]), /CONTAINS 'AI-AUTO-DEV'/);
  assert.match(String(out.tfs.query_command[3]), /\[System\.AssignedTo\] IN \('__none__'\)/, "空名单不得命中任何人");
  assert.deepEqual(out.tag_batch, { assignees: [], tag: "AI-AUTO-DEV" });
  assert.equal(out.sync.service_account, SA);
});

test("bot 角色：补标名单渲染进 AssignedTo IN（多名单、单引号转义）", () => {
  const out = renderSyncConfigWithRole(ROLE_BASE, BOT_TEMPLATE, {
    ...BOT_OVERLAY,
    tag_batch: { assignees: ["WINNING\\lintao", "O'Brien"] },
  } as never);
  const wiql = String(out.tfs.query_command[3]);
  assert.match(wiql, /\[System\.AssignedTo\] IN \('WINNING\\lintao', 'O''Brien'\)/);
  assert.ok(!wiql.includes("\n"), "渲染产物不得含换行");
  assert.equal(formatAssigneesForWiql([]), "'__none__'");
});

test("bot 角色：显式 tfs_query 覆盖模板；缺 admission_tag 仍拒绝", () => {
  const out = renderSyncConfigWithRole(ROLE_BASE, BOT_TEMPLATE, { ...BOT_OVERLAY, tfs_query: ["SELECT custom"] } as never);
  assert.deepEqual(out.tfs.query_command, ["rondo", "query", "--wiql", "SELECT custom"]);
  assert.throws(
    () => renderSyncConfigWithRole(ROLE_BASE, BOT_TEMPLATE, { ...BOT_OVERLAY, admission_tag: undefined } as never),
    /admission_tag/,
  );
});

test("human 角色：无 tag_batch；mirror map 正常；bot 键越界拒绝", () => {
  const human = { workspace_id: "ws-2", project: "proj-2", role: "human", approval_mirror_map: { lintao: "sugar_7678" } };
  const out = renderSyncConfigWithRole(ROLE_BASE, HUMAN_TEMPLATE, human as never);
  assert.equal("tag_batch" in out, false);
  assert.deepEqual(out.sync.approval_mirror_map, { lintao: "sugar_7678" });
  assert.deepEqual(out.tfs, ROLE_BASE.tfs, "human 无覆盖 → 回落 base 原对象");
  assert.throws(
    () => renderSyncConfigWithRole(ROLE_BASE, HUMAN_TEMPLATE, { ...human, service_account: SA } as never),
    /禁止配置 service_account/,
  );
});

test("human 受限补标（2026-12-07）：显式 tag → 渲染 { tag }（无 assignees）；assignees/漂移拒绝", () => {
  const human = { workspace_id: "ws-2", project: "proj-2", role: "human", tag_batch: { tag: "AI-AUTO-DEV" } };
  const out = renderSyncConfigWithRole(ROLE_BASE, HUMAN_TEMPLATE, human as never);
  assert.deepEqual(out.tag_batch, { tag: "AI-AUTO-DEV" });
  assert.equal("assignees" in (out.tag_batch as object), false);
  assert.throws(
    () => renderSyncConfigWithRole(ROLE_BASE, HUMAN_TEMPLATE, { ...human, tag_batch: { tag: "AI-AUTO-DEV", assignees: [] } } as never),
    /仅支持 tag/,
  );
  assert.throws(
    () => renderSyncConfigWithRole(ROLE_BASE, HUMAN_TEMPLATE, { ...human, tag_batch: { tag: "OTHER" } } as never),
    /不一致/,
  );
});

test("准入标单一事实源：bot admission_tag 与 base admission.tag 漂移 → fail-closed", () => {
  assert.throws(
    () => renderSyncConfigWithRole(ROLE_BASE, BOT_TEMPLATE, { ...BOT_OVERLAY, admission_tag: "OTHER" } as never),
    /不一致/,
  );
  assert.throws(
    () => renderSyncConfigWithRole({ ...ROLE_BASE, admission: undefined }, BOT_TEMPLATE, BOT_OVERLAY as never),
    /缺少 admission\.tag/,
  );
});

test("迁移回归：角色模板路径与 legacy overlay 路径产物一致（tfs/multica/sync/tag_batch）", () => {
  const legacy = renderSyncConfig(ROLE_BASE, {
    workspace_id: "ws-1",
    project: "proj-1",
    service_account: SA,
    tfs_query: BOT_QUERY_LINES.map((l) => l
      .replace("{{admission_tag}}", "AI-AUTO-DEV")
      .replace("{{assignees}}", formatAssigneesForWiql([]))),
    tag_batch: { assignees: [], tag: "AI-AUTO-DEV" },
  } as never);
  const role = renderSyncConfigWithRole(ROLE_BASE, BOT_TEMPLATE, BOT_OVERLAY as never);
  assert.deepEqual(role.tfs, legacy.tfs);
  assert.deepEqual(role.multica, legacy.multica);
  assert.deepEqual(role.sync, legacy.sync);
  assert.deepEqual(role.tag_batch, legacy.tag_batch);
});

test("validateTagBatchAssignees：非数组/空串拒绝；合法数组拷贝返回", () => {
  assert.deepEqual(validateTagBatchAssignees([]), []);
  assert.deepEqual(validateTagBatchAssignees(["a"]), ["a"]);
  assert.throws(() => validateTagBatchAssignees("x"), /assignees/);
  assert.throws(() => validateTagBatchAssignees([""]), /assignees/);
});

// --- D9：policy base 角色门控渲染（policyRenderTarget）---

const POLICY_BASE_CONTENT = JSON.stringify({ policy_version: "1.0.0", enabled: false, tiers: {}, paths: {}, veto_window: { minutes: 30 }, kill_switch: { consecutive_vetoes: 2 } }, null, 2) + "\n";

function makeSharedDir(content?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rondo-sync-shared-"));
  if (content !== undefined) fs.writeFileSync(path.join(dir, "auto-approval-policy.base.json"), content);
  return dir;
}

test("policyRenderTarget：bot 角色 + platform-sync 在 scope → 逐字节渲染 base 内容", () => {
  const t = policyRenderTarget(new Set(["platform-sync"]), BOT_TEMPLATE, makeSharedDir(POLICY_BASE_CONTENT));
  assert.equal(t?.skill, "platform-sync");
  assert.equal(t?.relPath, "config/auto-approval-policy.json");
  assert.equal(t?.content, POLICY_BASE_CONTENT, "渲染产物须逐字节等于 base（含格式与 notes）");
  assert.equal(POLICY_RENDER_KEY, "platform-sync/config/auto-approval-policy.json");
});

test("policyRenderTarget：human 角色 / 无模板（legacy）→ null 不渲染不推", () => {
  const dir = makeSharedDir(POLICY_BASE_CONTENT);
  assert.equal(policyRenderTarget(new Set(["platform-sync"]), HUMAN_TEMPLATE, dir), null);
  assert.equal(policyRenderTarget(new Set(["platform-sync"]), undefined, dir), null);
});

test("policyRenderTarget：bot 角色但 platform-sync 不在 scope → null", () => {
  assert.equal(policyRenderTarget(new Set(["delivery"]), BOT_TEMPLATE, makeSharedDir(POLICY_BASE_CONTENT)), null);
});

test("policyRenderTarget：base 缺失/非法 JSON → fail-closed 抛错（不产出半个 target）", () => {
  assert.throws(() => policyRenderTarget(new Set(["platform-sync"]), BOT_TEMPLATE, makeSharedDir()), /不存在/);
  assert.throws(() => policyRenderTarget(new Set(["platform-sync"]), BOT_TEMPLATE, makeSharedDir("{bad json")), /不是合法 JSON/);
});

// --- M4：renderRegistry 的 validation overlay 校验与投影 ---

function makeRepoContext(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rondo-sync-context-"));
  const p = path.join(dir, "repo-context.yaml");
  fs.writeFileSync(p, [
    "version: 0.7.0",
    "repos:",
    "  - repo_id: app",
    "    repo_type: backend",
    "    repo_path: app-server",
    "    repo_url: https://example.com/proj/app-server.git",
    "    target_branch: dev",
    "    responsibility: 后端",
    "    keywords: [app]",
    "    not_responsible_for: [前端]",
    "    tfs_project: PRJ",
    "",
  ].join("\n"));
  return p;
}

const VALIDATION_ENTRY = {
  argv: ["node", "scripts/check.mjs"],
  timeout_ms: 30000,
  env: { NODE_OPTIONS: "--openssl-legacy-provider" },
  toolchain: [{ name: "node", argv: ["node", "--version"] }],
  fingerprint_env: ["JAVA_HOME"],
};

test("renderRegistry：缺省 validation → 不渲染 validation 键（M2/M3 字段零变化）", () => {
  const { registry } = renderRegistry({ runtime: { multica_cli: "multica" }, delivery: {} }, makeRepoContext());
  assert.deepEqual(registry.app, {
    repo_path: "app-server",
    repo_url: "https://example.com/proj/app-server.git",
    repo_type: "backend",
    tfs_repo: "app-server",
    tfs_project: "PRJ",
    default_target_branch: "dev",
  });
  assert.equal("validation" in registry.app!, false);
});

test("renderRegistry：合法 validation → 投影进 registry[repo].validation，其余键保留", () => {
  const { registry } = renderRegistry(
    { runtime: { multica_cli: "multica" }, delivery: {}, validation: { app: { build: VALIDATION_ENTRY } } },
    makeRepoContext(),
  );
  assert.deepEqual(registry.app!.validation, { build: VALIDATION_ENTRY });
  assert.equal(registry.app!.repo_path, "app-server");
  assert.equal(registry.app!.repo_type, "backend");
  assert.equal(registry.app!.tfs_repo, "app-server");
  assert.equal(registry.app!.default_target_branch, "dev");
});

test("renderRegistry：非法 validation（未知 repo/字段/秘密/预算）写任何渲染目标前 fail-closed", () => {
  const ctx = makeRepoContext();
  assert.throws(() => renderRegistry({ runtime: {}, validation: { ghost: { build: VALIDATION_ENTRY } } }, ctx), /未知仓库/);
  assert.throws(() => renderRegistry({ runtime: {}, validation: { app: { build: { ...VALIDATION_ENTRY, extra: true } } } }, ctx), /未知字段/);
  assert.throws(() => renderRegistry({ runtime: {}, validation: { app: { build: { ...VALIDATION_ENTRY, env: { NPM_TOKEN: "x" } } } } }, ctx), /秘密类变量/);
  assert.throws(() => renderRegistry({ runtime: {}, validation: { app: { build: { ...VALIDATION_ENTRY, argv: ["bash", "-lc", "npm run build"] } } } }, ctx), /shell/);
  assert.throws(() => renderRegistry({ runtime: {}, validation: { app: { build: { ...VALIDATION_ENTRY, timeout_ms: 0 } } } }, ctx), /timeout_ms/);
});
