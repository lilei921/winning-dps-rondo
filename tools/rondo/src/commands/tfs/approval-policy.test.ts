/**
 * approval-policy.ts 单测（D9 自动批落地方案）。
 * 覆盖：parsePolicy 校验/fail-closed；glob（** 跨段与零段、* 段内、大小写）；
 * approval_scope 形状校验与解析；computePendingUntil 工作时段顺延（时段内原样/夜间顺延/
 * 周末跨到周一）；evaluatePolicy 全分支（off/熔断/声明缺失/touches 否决/denylist/阈值/
 * ui_minor allowlist 与验收标准/verify 非法/两档 happy path/intentional 只走 ui_minor）；
 * parsePending 回合；recordVeto/loadPolicyState 熔断跳闸与持久化。
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  computePendingUntil,
  evaluatePolicy,
  globToRegExp,
  loadPolicy,
  loadPolicyState,
  matchAnyGlob,
  parseApprovalScope,
  parsePending,
  parsePolicy,
  policyStatePath,
  recordVeto,
  scopePathPart,
  approvalScopeViolation,
  type PolicyFile,
} from "./approval-policy.js";

const POLICY: PolicyFile = {
  policy_version: "1.0.0",
  enabled: true,
  tiers: {
    corrective: { max_repos: 1, max_lines: 200, max_files: 10 },
    ui_minor: { max_repos: 1, max_lines: 100, max_files: 5, require_acceptance_criteria: true, force_verify_agent: true },
  },
  paths: {
    ui_allowlist: ["src/views/**", "src/styles/**"],
    denylist: ["**/router/**", "**/*.sql", "**/package.json"],
  },
  veto_window: { minutes: 30, work_hours: { start: "09:00", end: "19:00", weekdays_only: true } },
  kill_switch: { consecutive_vetoes: 2 },
};

const SCOPE = {
  affected_repos: ["bi-web"],
  affected_paths: ["bi-web:src/views/Foo.vue"],
  estimate: { lines: 40, files: 2 },
  touches_contract: false,
  touches_permission_or_route: false,
  touches_data_or_migration: false,
};

const NO_VETO = { consecutive_vetoes: 0, tripped: false };

// --- parsePolicy ---

test("parsePolicy：合法文件通过；enabled 非 true 一律 false", () => {
  const p = parsePolicy({ ...POLICY, enabled: "yes" });
  assert.equal(p.enabled, false);
  assert.equal(p.tiers.corrective?.max_lines, 200);
});

test("parsePolicy：缺 policy_version / tiers 空 / denylist 非数组 / 窗长非正 / 熔断非正 一律抛", () => {
  assert.throws(() => parsePolicy({}));
  assert.throws(() => parsePolicy({ ...POLICY, tiers: {} }));
  assert.throws(() => parsePolicy({ ...POLICY, paths: { ui_allowlist: [], denylist: "x" } }));
  assert.throws(() => parsePolicy({ ...POLICY, veto_window: { minutes: 0 } }));
  assert.throws(() => parsePolicy({ ...POLICY, kill_switch: { consecutive_vetoes: 0 } }));
  assert.throws(() => parsePolicy({ ...POLICY, veto_window: { minutes: 30, work_hours: { start: "9点", end: "19:00" } } }));
});

test("loadPolicy：文件缺失/非法 → null（fail-closed 功能关闭）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rondo-policy-"));
  assert.equal(loadPolicy(path.join(dir, "sync-config.json")), null);
  fs.writeFileSync(path.join(dir, "auto-approval-policy.json"), "{bad json");
  assert.equal(loadPolicy(path.join(dir, "sync-config.json")), null);
  fs.writeFileSync(path.join(dir, "auto-approval-policy.json"), JSON.stringify(POLICY));
  assert.equal(loadPolicy(path.join(dir, "sync-config.json"))?.policy_version, "1.0.0");
});

// --- glob ---

test("glob：** 跨段与零段、* 段内、大小写不敏感", () => {
  assert.ok(globToRegExp("**/router/**").test("src/router/index.ts"));
  assert.ok(globToRegExp("**/router/**").test("router/index.ts"), "**/ 须能匹配零段");
  assert.ok(globToRegExp("src/views/**").test("src/views/a/b/c.vue"));
  assert.ok(!globToRegExp("src/*").test("src/a/b"), "* 不跨段");
  assert.ok(globToRegExp("**/package.json").test("Package.json"), "大小写不敏感");
  assert.ok(globToRegExp("**/*.sql").test("db/migrations/001.sql"));
});

test("matchAnyGlob：返回命中的 pattern，未命中 null", () => {
  assert.equal(matchAnyGlob(["**/router/**"], "src/router/a.ts"), "**/router/**");
  assert.equal(matchAnyGlob(["**/router/**"], "src/views/a.ts"), null);
});

test("scopePathPart：取 <repo>:<path> 的路径段", () => {
  assert.equal(scopePathPart("bi-web:src/views/Foo.vue"), "src/views/Foo.vue");
  assert.equal(scopePathPart("no-colon"), "no-colon");
});

// --- approval_scope ---

test("approvalScopeViolation：缺布尔声明/坏路径形态/坏 estimate 一律否决", () => {
  assert.equal(approvalScopeViolation(SCOPE), null);
  assert.ok(approvalScopeViolation({ ...SCOPE, touches_contract: undefined }));
  assert.ok(approvalScopeViolation({ ...SCOPE, affected_paths: ["no-repo-prefix"] }));
  assert.ok(approvalScopeViolation({ ...SCOPE, estimate: { lines: -1, files: 2 } }));
  assert.ok(approvalScopeViolation({ ...SCOPE, affected_repos: [] }));
});

test("parseApprovalScope：缺失/坏 JSON/非法形状 → null", () => {
  assert.equal(parseApprovalScope(undefined), null);
  assert.equal(parseApprovalScope("{bad"), null);
  assert.equal(parseApprovalScope(JSON.stringify({ ...SCOPE, touches_contract: "no" })), null);
  assert.ok(parseApprovalScope(JSON.stringify(SCOPE)));
});

// --- computePendingUntil ---

const WH = { start: "09:00", end: "19:00", weekdays_only: true };

test("computePendingUntil：截止落在工作时段内 → 原样 now+minutes", () => {
  // 2026-12-02 是周三
  const now = new Date(2026, 11, 2, 10, 0, 0).toISOString();
  const until = new Date(computePendingUntil(now, 30, WH));
  assert.equal(until.getHours(), 10);
  assert.equal(until.getMinutes(), 30);
});

test("computePendingUntil：截止落在时段外（18:50+30min=19:20）→ 顺延到次日 09:00+30min", () => {
  const now = new Date(2026, 11, 2, 18, 50, 0).toISOString();
  const until = new Date(computePendingUntil(now, 30, WH));
  assert.equal(until.getDate(), 3);
  assert.equal(until.getHours(), 9);
  assert.equal(until.getMinutes(), 30);
});

test("computePendingUntil：周五夜间 → 顺延到周一；未配 work_hours 不偏移", () => {
  const friday = new Date(2026, 11, 4, 20, 0, 0).toISOString(); // 2026-12-04 周五
  const until = new Date(computePendingUntil(friday, 30, WH));
  assert.equal(until.getDay(), 1, "周一");
  assert.equal(until.getHours(), 9);
  const raw = new Date(computePendingUntil(friday, 30, undefined));
  assert.equal(raw.getHours(), 20, "未配 work_hours 原样 +30min");
  assert.equal(raw.getMinutes(), 30);
});

// --- evaluatePolicy ---

test("evaluatePolicy：policy null → off；熔断 tripped → human_required", () => {
  assert.equal(evaluatePolicy({ policy: null, state: NO_VETO, changeKind: "corrective", verifyRecommendation: "not_required", scope: null }).decision, "off");
  const d = evaluatePolicy({ policy: POLICY, state: { consecutive_vetoes: 2, tripped: true, tripped_at: "2026-12-02T00:00:00Z" }, changeKind: "corrective", verifyRecommendation: "not_required", scope: SCOPE });
  assert.equal(d.decision, "human_required");
  assert.ok(d.reasons[0].includes("熔断"));
});

test("evaluatePolicy：scope 缺失 / touches_* 任一 true / denylist 命中 → human_required", () => {
  assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "corrective", verifyRecommendation: "not_required", scope: null }).decision, "human_required");
  for (const k of ["touches_contract", "touches_permission_or_route", "touches_data_or_migration"] as const) {
    assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "corrective", verifyRecommendation: "not_required", scope: { ...SCOPE, [k]: true } }).decision, "human_required", k);
  }
  const d = evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "corrective", verifyRecommendation: "not_required", scope: { ...SCOPE, affected_paths: ["bi-web:src/router/index.ts"] } });
  assert.equal(d.decision, "human_required");
  assert.ok(d.reasons[0].includes("一票否决"));
});

test("evaluatePolicy：仓库数/规模超阈值 → human_required", () => {
  assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "corrective", verifyRecommendation: "not_required", scope: { ...SCOPE, affected_repos: ["a", "b"] } }).decision, "human_required");
  assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "corrective", verifyRecommendation: "not_required", scope: { ...SCOPE, estimate: { lines: 201, files: 2 } } }).decision, "human_required");
});

test("evaluatePolicy：corrective happy path → auto_approve(tier corrective，不强制 verify)", () => {
  const d = evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "corrective", verifyRecommendation: "not_required", scope: SCOPE });
  assert.equal(d.decision, "auto_approve");
  if (d.decision === "auto_approve") {
    assert.equal(d.tier, "corrective");
    assert.equal(d.force_verify_agent, false);
  }
});

test("evaluatePolicy：intentional 只走 ui_minor 档——路径全中 allowlist + 验收标准才放行，强制 verify", () => {
  const ok = evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "intentional", verifyRecommendation: "not_required", scope: { ...SCOPE, acceptance_criteria_present: true } });
  assert.equal(ok.decision, "auto_approve");
  if (ok.decision === "auto_approve") {
    assert.equal(ok.tier, "ui_minor");
    assert.equal(ok.force_verify_agent, true);
  }
  // 路径出 allowlist → human
  assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "intentional", verifyRecommendation: "not_required", scope: { ...SCOPE, affected_paths: ["bi-web:src/api/client.ts"], acceptance_criteria_present: true } }).decision, "human_required");
  // 验收标准缺失 → human
  assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "intentional", verifyRecommendation: "not_required", scope: SCOPE }).decision, "human_required");
  // 规模走 ui_minor 阈值（100 行）而非 corrective（200 行）
  assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "intentional", verifyRecommendation: "not_required", scope: { ...SCOPE, estimate: { lines: 150, files: 2 }, acceptance_criteria_present: true } }).decision, "human_required");
});

test("evaluatePolicy：verify recommendation 非法 / change_kind 缺失 → human_required", () => {
  assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: "corrective", verifyRecommendation: "maybe", scope: SCOPE }).decision, "human_required");
  assert.equal(evaluatePolicy({ policy: POLICY, state: NO_VETO, changeKind: undefined, verifyRecommendation: "not_required", scope: SCOPE }).decision, "human_required");
});

// --- parsePending ---

test("parsePending：合法回合；缺字段/坏时间/坏 JSON → null", () => {
  const p = { tier: "corrective", policy_version: "1.0.0", pending_until: "2026-12-02T10:30:00.000Z", force_verify_agent: false, scope_hash: "abc", marked_at: "2026-12-02T10:00:00.000Z" };
  assert.deepEqual(parsePending(JSON.stringify(p)), p);
  assert.equal(parsePending(undefined), null);
  assert.equal(parsePending("{bad"), null);
  assert.equal(parsePending(JSON.stringify({ ...p, pending_until: "not-a-date" })), null);
  assert.equal(parsePending(JSON.stringify({ ...p, tier: "vip" })), null);
});

// --- 熔断状态 ---

test("recordVeto/loadPolicyState：计数累加、达阈值跳闸、跳闸后不重复记 tripped_at", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rondo-home-"));
  const prevProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  try {
    const ws = "ws-test-1";
    assert.deepEqual(loadPolicyState(ws), { consecutive_vetoes: 0, tripped: false });
    const s1 = recordVeto(ws, 2, "2026-12-02T10:00:00.000Z");
    assert.deepEqual(s1, { consecutive_vetoes: 1, tripped: false, tripped_at: undefined });
    const s2 = recordVeto(ws, 2, "2026-12-02T11:00:00.000Z");
    assert.equal(s2?.tripped, true);
    assert.equal(s2?.tripped_at, "2026-12-02T11:00:00.000Z");
    const s3 = recordVeto(ws, 2, "2026-12-02T12:00:00.000Z");
    assert.equal(s3?.consecutive_vetoes, 3);
    assert.equal(s3?.tripped_at, "2026-12-02T11:00:00.000Z", "已跳闸不再改 tripped_at");
    // 持久化回读一致
    assert.equal(loadPolicyState(ws).tripped, true);
    assert.ok(fs.existsSync(policyStatePath(ws)));
  } finally {
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  }
});
