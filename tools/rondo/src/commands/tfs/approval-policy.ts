/**
 * approval-policy.ts — 分析审批门自动批策略判定（D9 落地方案，docs/plans/bot-auto-run/共享工作区bot自动跑-分析审批门自动批落地方案.md）。
 *
 * 定位：审批桥 review-request 的送批前分流阀门 + 独立只读 CLI（影子/人工核查）。
 * 全部判定为确定性纯函数，AI 不参与判定；输入的信任分层：
 *   - 机械事实：analysis.change_kind（Gate 已核）、analysis.verify_agent.recommendation、
 *     approval_scope 声明的形状与数值（阈值/计数/glob 比对）——由本模块机器核验；
 *   - 语义声明：approval_scope 的 touches_* / acceptance_criteria_present 等布尔——
 *     Analyst 申报，缺失/非法一律按 human_required（不明即不放行，fail-closed）。
 *   注意（2026-12-02 实施修正）：分析阶段业务代码 diff 尚不存在（analysis.source 锚定
 *   规格根仓 openspec 工件 commit），声明路径只能做 glob 合规核验，欠声明由 PR 人工门
 *   与后续 scope-drift 检查兜底（落地方案 §8 遗留）。
 *
 *  policy 文件解析：默认 <sync-config 所在目录>/auto-approval-policy.json，
 *  可被 sync.auto_approval_policy（相对 config 目录）覆盖；文件缺失/非法 → 功能关闭。
 *  供给链（2026-12-02 v1.2）：权威源 = workspace/workspace-skills/_shared/auto-approval-policy.base.json
 *  （tracked），sync 渲染管线仅 bot 角色渲染为 platform-sync/config/auto-approval-policy.json
 *  （gitignored 渲染产物，policyRenderTarget）；human/legacy 路径不渲染、本地残留清理 +
 *  平台侧 delete reconcile 自动摘除——policy 只存在于 bot 工作区。
 *  熔断状态文件：~/.multica/state/auto-approval-<workspaceId>.json（rondo 自有目录，
 *  不进 sync 树，避免被 sync 渲染覆盖）；tripped → 一律 human_required。
 *
 *  CLI：rondo tfs approval-policy --id <tfs-id> --config <sync-config>
 *    只读计算并输出判定（不写 TFS / metadata / state）；bot 工作区专属（无 service_account → skipped）。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { markLeafExecuted } from "../../cli/output.js";
import { FailError as TfsFailError } from "../../tfs/client.js";
import { loadConfig, MulticaClient } from "./reconcile-workitem.js";

export const POLICY_FILE_NAME = "auto-approval-policy.json";
export const PENDING_KEY = "analysis.auto_approval_pending";
export const AUTO_APPROVE_MARK = "【bot 自动批准】";
export const AUTO_RELEASE_MARK = "【bot 自动批准生效】";

// ---------------------------------------------------------------------------
// policy 文件与熔断状态
// ---------------------------------------------------------------------------

export interface PolicyTier {
  max_repos: number;
  max_lines: number;
  max_files: number;
  require_acceptance_criteria?: boolean;
  force_verify_agent?: boolean;
}

export interface PolicyFile {
  policy_version: string;
  enabled: boolean;
  tiers: { corrective?: PolicyTier; ui_minor?: PolicyTier };
  paths: { ui_allowlist: string[]; denylist: string[] };
  veto_window: { minutes: number; work_hours?: { start: string; end: string; weekdays_only?: boolean } };
  kill_switch: { consecutive_vetoes: number };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function stringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");
}

function parseTier(v: unknown): PolicyTier | undefined {
  if (v === undefined) return undefined;
  if (!isPlainObject(v) || !nonNegativeInt(v.max_repos) || !nonNegativeInt(v.max_lines) || !nonNegativeInt(v.max_files)) {
    throw new Error("tiers 条目必须含非负整数 max_repos/max_lines/max_files");
  }
  return {
    max_repos: v.max_repos, max_lines: v.max_lines, max_files: v.max_files,
    require_acceptance_criteria: v.require_acceptance_criteria === true,
    force_verify_agent: v.force_verify_agent === true,
  };
}

/** 解析并校验 policy 文件内容；非法 → throw（调用方折叠为功能关闭）。 */
export function parsePolicy(raw: unknown): PolicyFile {
  if (!isPlainObject(raw)) throw new Error("policy 必须是 JSON 对象");
  if (typeof raw.policy_version !== "string" || !raw.policy_version.trim()) throw new Error("缺 policy_version");
  if (!isPlainObject(raw.tiers)) throw new Error("缺 tiers");
  const tiers = { corrective: parseTier(raw.tiers.corrective), ui_minor: parseTier(raw.tiers.ui_minor) };
  if (!tiers.corrective && !tiers.ui_minor) throw new Error("tiers 至少定义一档（corrective/ui_minor）");
  if (!isPlainObject(raw.paths) || !stringArray(raw.paths.ui_allowlist) || !stringArray(raw.paths.denylist)) {
    throw new Error("paths.ui_allowlist / paths.denylist 必须是非空字符串数组");
  }
  if (!isPlainObject(raw.veto_window) || !nonNegativeInt(raw.veto_window.minutes) || raw.veto_window.minutes <= 0) {
    throw new Error("veto_window.minutes 必须是正整数");
  }
  let workHours: PolicyFile["veto_window"]["work_hours"];
  if (raw.veto_window.work_hours !== undefined) {
    const wh = raw.veto_window.work_hours;
    const hm = (v: unknown) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
    if (!isPlainObject(wh) || !hm(wh.start) || !hm(wh.end)) throw new Error("veto_window.work_hours.start/end 必须是 HH:mm");
    workHours = { start: wh.start as string, end: wh.end as string, weekdays_only: wh.weekdays_only !== false };
  }
  if (!isPlainObject(raw.kill_switch) || !nonNegativeInt(raw.kill_switch.consecutive_vetoes) || raw.kill_switch.consecutive_vetoes <= 0) {
    throw new Error("kill_switch.consecutive_vetoes 必须是正整数");
  }
  return {
    policy_version: raw.policy_version.trim(),
    enabled: raw.enabled === true,
    tiers,
    paths: { ui_allowlist: raw.paths.ui_allowlist, denylist: raw.paths.denylist },
    veto_window: { minutes: raw.veto_window.minutes, work_hours: workHours },
    kill_switch: { consecutive_vetoes: raw.kill_switch.consecutive_vetoes },
  };
}

/** policy 文件路径：sync.auto_approval_policy（相对 config 目录）或同目录约定文件名。 */
export function resolvePolicyPath(configPath: string, explicit?: string): string {
  const dir = path.dirname(path.resolve(configPath));
  return explicit ? path.resolve(dir, explicit) : path.join(dir, POLICY_FILE_NAME);
}

/** 加载 policy：文件缺失/非法 → null（功能关闭，fail-closed，不抛）。 */
export function loadPolicy(configPath: string, explicit?: string): PolicyFile | null {
  const p = resolvePolicyPath(configPath, explicit);
  try {
    return parsePolicy(JSON.parse(fs.readFileSync(p, "utf8")));
  } catch {
    return null;
  }
}

export interface PolicyState { consecutive_vetoes: number; tripped: boolean; tripped_at?: string }

export function policyStatePath(workspaceId: string): string {
  const safe = workspaceId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
  return path.join(os.homedir(), ".multica", "state", `auto-approval-${safe}.json`);
}

export function loadPolicyState(workspaceId: string): PolicyState {
  try {
    const raw = JSON.parse(fs.readFileSync(policyStatePath(workspaceId), "utf8")) as unknown;
    if (isPlainObject(raw) && nonNegativeInt(raw.consecutive_vetoes)) {
      return { consecutive_vetoes: raw.consecutive_vetoes, tripped: raw.tripped === true, tripped_at: typeof raw.tripped_at === "string" ? raw.tripped_at : undefined };
    }
  } catch { /* 缺失/损坏按零态 */ }
  return { consecutive_vetoes: 0, tripped: false };
}

/**
 * 记一次自动批项被否决（熔断计数 +1，达阈值即 tripped）。返回新状态。
 * 写失败不抛（熔断是增强防线，不得卡死升级主流程），以 undefined 返回表示未持久化。
 */
export function recordVeto(workspaceId: string, threshold: number, now: string): PolicyState | undefined {
  const cur = loadPolicyState(workspaceId);
  const next: PolicyState = { consecutive_vetoes: cur.consecutive_vetoes + 1, tripped: cur.tripped, tripped_at: cur.tripped_at };
  if (!next.tripped && next.consecutive_vetoes >= threshold) {
    next.tripped = true;
    next.tripped_at = now;
  }
  try {
    const p = policyStatePath(workspaceId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(next, null, 2) + "\n", "utf8");
    return next;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// glob（无第三方依赖：** 跨段、* 段内、? 单字符；统一正斜杠小写比较）
// ---------------------------------------------------------------------------

export function globToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, "/");
  let out = "^";
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i];
    if (c === "*") {
      if (norm[i + 1] === "*") {
        // **/ 可匹配零段（"a/**/b" 命中 "a/b"）
        if (norm[i + 2] === "/") { out += "(?:[^/]+/)*"; i += 2; } else { out += ".*"; i += 1; }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(out + "$", "i");
}

export function matchAnyGlob(patterns: readonly string[], p: string): string | null {
  const norm = p.replace(/\\/g, "/");
  for (const g of patterns) {
    if (globToRegExp(g).test(norm)) return g;
  }
  return null;
}

// ---------------------------------------------------------------------------
// approval_scope 声明（facts.approval_scope → metadata analysis.approval_scope）
// ---------------------------------------------------------------------------

export interface ApprovalScope {
  affected_repos: string[];
  /** 形态 "<repo>:<repo 相对路径>"；glob 只匹配路径段。 */
  affected_paths: string[];
  estimate: { lines: number; files: number };
  touches_contract: boolean;
  touches_permission_or_route: boolean;
  touches_data_or_migration: boolean;
  zero_behavior_change?: boolean;
  acceptance_criteria_present?: boolean;
}

/** 形状校验（stage 与 policy 判定共用同一判据）；合法返回 null，否则返回原因。 */
export function approvalScopeViolation(v: unknown): string | null {
  if (!isPlainObject(v)) return "approval_scope 必须是对象";
  if (!stringArray(v.affected_repos) || v.affected_repos.length === 0) return "approval_scope.affected_repos 必须是非空字符串数组（至少声明一个受影响仓库）";
  if (!Array.isArray(v.affected_paths) || v.affected_paths.some((x) => typeof x !== "string" || !/^[^:]+:[^/:*?"<>|][^:*?"<>|]*$/.test(x))) {
    return "approval_scope.affected_paths 必须是 \"<repo>:<路径>\" 字符串数组";
  }
  if (!isPlainObject(v.estimate) || !nonNegativeInt(v.estimate.lines) || !nonNegativeInt(v.estimate.files)) {
    return "approval_scope.estimate 必须含非负整数 lines/files";
  }
  for (const k of ["touches_contract", "touches_permission_or_route", "touches_data_or_migration"] as const) {
    if (typeof v[k] !== "boolean") return `approval_scope.${k} 必须是布尔（不明即不放行，不得缺省）`;
  }
  if (v.zero_behavior_change !== undefined && typeof v.zero_behavior_change !== "boolean") return "approval_scope.zero_behavior_change 必须是布尔";
  if (v.acceptance_criteria_present !== undefined && typeof v.acceptance_criteria_present !== "boolean") return "approval_scope.acceptance_criteria_present 必须是布尔";
  return null;
}

export function parseApprovalScope(raw: string | undefined): ApprovalScope | null {
  if (!raw?.trim()) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return approvalScopeViolation(v) === null ? (v as ApprovalScope) : null;
  } catch {
    return null;
  }
}

/** 声明路径的路径段（"<repo>:<path>" → "<path>"）。 */
export function scopePathPart(entry: string): string {
  const i = entry.indexOf(":");
  return i === -1 ? entry : entry.slice(i + 1);
}

// ---------------------------------------------------------------------------
// 否决窗（工作时段顺延：截止点落在时段外 → 顺延到下一时段起点 + 窗长）
// ---------------------------------------------------------------------------

function hmToMinutes(hm: string): number {
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + m;
}

/** 下一个工作时段起点（严格晚于 from 的候选；from 恰在时段内返回 from 当日起点不可用——调用方先判在内）。 */
function nextWorkStart(from: Date, wh: { start: string; end: string; weekdays_only?: boolean }): Date {
  const startMin = hmToMinutes(wh.start);
  const d = new Date(from.getTime());
  for (let i = 0; i < 14; i++) {
    const candidate = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, 0, 0, 0, 0);
    candidate.setMinutes(startMin);
    const day = candidate.getDay();
    const isWorkday = !wh.weekdays_only || (day >= 1 && day <= 5);
    if (isWorkday && candidate.getTime() > from.getTime()) return candidate;
  }
  return from; // 不可达（14 天内必有工作日），防御返回
}

/**
 * 否决窗截止时刻（本机时区）：now + minutes 落在工作时段内 → 原样；
 * 落在时段外 → 顺延到「下一工作时段起点 + 窗长」。未配 work_hours → 不偏移。
 */
export function computePendingUntil(nowISO: string, minutes: number, wh?: { start: string; end: string; weekdays_only?: boolean }): string {
  const now = new Date(nowISO);
  let until = new Date(now.getTime() + minutes * 60_000);
  if (!wh) return until.toISOString();
  const inHours = (d: Date) => {
    const day = d.getDay();
    if (wh.weekdays_only !== false && (day === 0 || day === 6)) return false;
    const mins = d.getHours() * 60 + d.getMinutes();
    return mins >= hmToMinutes(wh.start) && mins < hmToMinutes(wh.end);
  };
  if (inHours(until)) return until.toISOString();
  const start = nextWorkStart(until, { ...wh, weekdays_only: wh.weekdays_only !== false });
  until = new Date(start.getTime() + minutes * 60_000);
  return until.toISOString();
}

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

export type PolicyDecision =
  | { decision: "auto_approve"; tier: "corrective" | "ui_minor"; reasons: string[]; policy_version: string; force_verify_agent: boolean }
  | { decision: "human_required"; reasons: string[]; policy_version: string }
  | { decision: "off"; reason: string };

/**
 * 策略判定（纯函数）。denylist 一票否决优先级最高；tier 选择：
 * corrective → corrective 档；intentional → 仅 ui_minor 档（路径须全中 ui_allowlist）。
 * 任何缺口一律 human_required（fail-closed），不因配置/数据故障放开闸门。
 */
export function evaluatePolicy(input: {
  policy: PolicyFile | null;
  state: PolicyState;
  changeKind: string | undefined;
  verifyRecommendation: string | undefined;
  scope: ApprovalScope | null;
}): PolicyDecision {
  const policy = input.policy;
  if (!policy) return { decision: "off", reason: "policy 文件缺失/非法（功能未启用）" };
  const reasons: string[] = [];
  if (input.state.tripped) {
    return { decision: "human_required", reasons: [`熔断已触发（${input.state.tripped_at ?? "未知时刻"}），恢复须人工重开`], policy_version: policy.policy_version };
  }
  const scope = input.scope;
  if (!scope) return { decision: "human_required", reasons: ["analysis.approval_scope 缺失/非法（声明缺失不放行）"], policy_version: policy.policy_version };
  if (scope.touches_contract) reasons.push("声明触碰对外契约");
  if (scope.touches_permission_or_route) reasons.push("声明触碰权限/路由");
  if (scope.touches_data_or_migration) reasons.push("声明触碰数据/迁移");
  if (reasons.length > 0) return { decision: "human_required", reasons, policy_version: policy.policy_version };
  for (const entry of scope.affected_paths) {
    const hit = matchAnyGlob(policy.paths.denylist, scopePathPart(entry));
    if (hit) return { decision: "human_required", reasons: [`路径 ${entry} 命中一票否决项 ${hit}`], policy_version: policy.policy_version };
  }
  const kind = input.changeKind;
  const tierName = kind === "corrective" ? "corrective" : kind === "intentional" ? "ui_minor" : null;
  if (!tierName) return { decision: "human_required", reasons: [`change_kind（${kind ?? "缺失"}）不可判定`], policy_version: policy.policy_version };
  const tier = policy.tiers[tierName];
  if (!tier) return { decision: "human_required", reasons: [`policy 未定义 ${tierName} 档`], policy_version: policy.policy_version };
  if (scope.affected_repos.length > tier.max_repos) {
    return { decision: "human_required", reasons: [`受影响仓库 ${scope.affected_repos.length} 超阈值 ${tier.max_repos}`], policy_version: policy.policy_version };
  }
  if (scope.estimate.lines > tier.max_lines || scope.estimate.files > tier.max_files) {
    return { decision: "human_required", reasons: [`规模超阈值（${scope.estimate.lines} 行/${scope.estimate.files} 文件 > ${tier.max_lines} 行/${tier.max_files} 文件）`], policy_version: policy.policy_version };
  }
  if (tierName === "ui_minor") {
    for (const entry of scope.affected_paths) {
      if (!matchAnyGlob(policy.paths.ui_allowlist, scopePathPart(entry))) {
        return { decision: "human_required", reasons: [`路径 ${entry} 未命中 UI allowlist（ui_minor 档须全中）`], policy_version: policy.policy_version };
      }
    }
    if (tier.require_acceptance_criteria && scope.acceptance_criteria_present !== true) {
      return { decision: "human_required", reasons: ["ui_minor 档要求验收标准完备声明（acceptance_criteria_present=true）"], policy_version: policy.policy_version };
    }
  }
  if (input.verifyRecommendation !== "required" && input.verifyRecommendation !== "not_required") {
    return { decision: "human_required", reasons: [`verify_agent.recommendation（${input.verifyRecommendation ?? "缺失"}）非法`], policy_version: policy.policy_version };
  }
  return {
    decision: "auto_approve",
    tier: tierName,
    reasons: [
      `tier=${tierName}：仓库 ${scope.affected_repos.length}/${tier.max_repos}，规模 ${scope.estimate.lines} 行/${scope.estimate.files} 文件（阈值 ${tier.max_lines}/${tier.max_files}）`,
      `声明路径 ${scope.affected_paths.length} 条全部合规（denylist 未命中${tierName === "ui_minor" ? "，ui_allowlist 全中" : ""}）`,
      `verify recommendation=${input.verifyRecommendation}${tier.force_verify_agent ? "（本档强制 verify_agent_required=true）" : ""}`,
    ],
    policy_version: policy.policy_version,
    force_verify_agent: tier.force_verify_agent === true,
  };
}

// ---------------------------------------------------------------------------
// pending metadata（两段式：窗未关只写 pending，human_approval 窗关才写）
// ---------------------------------------------------------------------------

export interface AutoApprovalPending {
  tier: "corrective" | "ui_minor";
  policy_version: string;
  pending_until: string;
  force_verify_agent: boolean;
  scope_hash: string;
  marked_at: string;
}

export function parsePending(raw: string | undefined): AutoApprovalPending | null {
  if (!raw?.trim()) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!isPlainObject(v)) return null;
    if ((v.tier !== "corrective" && v.tier !== "ui_minor") || typeof v.policy_version !== "string" ||
        typeof v.pending_until !== "string" || typeof v.scope_hash !== "string" || typeof v.marked_at !== "string") return null;
    if (Number.isNaN(Date.parse(v.pending_until))) return null;
    return v as unknown as AutoApprovalPending;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// CLI（只读判定）
// ---------------------------------------------------------------------------

function getArg(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(`--${key}`);
  return i !== -1 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

/** commander 注册：group=tfs。 */
export function registerTfsApprovalPolicy(group: Command): void {
  group
    .command("approval-policy")
    .description("分析审批门自动批策略判定（只读：policy+熔断+approval_scope → auto_approve/human_required；不写任何状态）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      const argv = cmd.args as string[];
      const usage = "用法: rondo tfs approval-policy --id <tfs-id> --config <sync-config>";
      const configPath = getArg(argv, "config");
      const idRaw = getArg(argv, "id");
      if (!configPath || !idRaw || !Number.isInteger(Number(idRaw)) || Number(idRaw) <= 0) {
        process.stderr.write(usage + "\n");
        process.exit(64);
      }
      const cfg = loadConfig(configPath);
      if (!cfg.sync.service_account) {
        process.stdout.write(JSON.stringify({ id: Number(idRaw), action: "approval-policy", skipped: "个人工作区（无 sync.service_account），策略判定不适用" }) + "\n");
        return;
      }
      const client = new MulticaClient(cfg);
      const issue = client.findByTfsId(idRaw);
      if (!issue) throw new TfsFailError(`tfs.id=${idRaw} 在本工作区未同步出 Issue，非桥语境，停手`);
      const meta = (issue.metadata ?? {}) as Record<string, string>;
      const policy = loadPolicy(configPath, cfg.sync.auto_approval_policy);
      const state = loadPolicyState(cfg.multica.workspace_id ?? "default");
      const decision = evaluatePolicy({
        policy,
        state,
        changeKind: meta["analysis.change_kind"],
        verifyRecommendation: meta["analysis.verify_agent.recommendation"],
        scope: parseApprovalScope(meta["analysis.approval_scope"]),
      });
      process.stdout.write(JSON.stringify({
        id: Number(idRaw), issue_id: String(issue.id), action: "approval-policy",
        policy_path: resolvePolicyPath(configPath, cfg.sync.auto_approval_policy),
        policy_enabled: policy?.enabled ?? false,
        kill_switch: state,
        ...decision,
      }, null, 2) + "\n");
    });
}
