/**
 * clients/multica.ts — multica CLI 统一客户端。
 *
 * 收敛自原各脚本的 Clients 类变体（全仓唯一消费点，plan §4.3）；
 * 命令特化的调用形态用 run() 透传，不在本层展开。
 *
 * M3.2（rll5-replay-remediation-plan）：写命令统一加"回读确认"——写调用抛错
 * （rc≠0 或响应不可解析）时先回读判定副作用是否已生效，生效则按断连恢复返回，
 * 未生效重试一次写、再回读，仍无 → UnknownError 带 [write-unconfirmed]（不猜结果，
 * 保留现场交人工）。happy path = 恰好一次写、零额外读。
 */

import { UnknownError } from "../cli/errors.js";
import { readFileSync } from "node:fs";
import { logLine } from "../cli/output.js";
import { isTransientNetworkText, runJson, runJsonStdin, type RunJsonOptions } from "./spawn.js";
import { multicaPrefix } from "./multica-environment.js";
import { assertMetadataBudgetForClient } from "./metadata-budget.js";
import type { RuntimeConfig } from "./config.js";

export interface IssueRecord {
  id: string;
  identifier?: string;
  status?: string;
  project_id?: string;
  parent_issue_id?: string | null;
  assignee_id?: string | null;
  /** Owner 类型（squad/agent/member；activateWithOwner 启动原语选择依据）。 */
  assignee_type?: string | null;
  /** 创建时间（approve-local 时序闸兜底锚）。 */
  created_at?: string;
  metadata?: Record<string, string>;
}

export interface CommentRecord {
  id?: string;
  content?: string;
  /** --full 形态返回的作者与时间（approve-local owner 核验/时序判定用；缺省形态可能不含）。 */
  author_id?: string;
  author_type?: string;
  created_at?: string;
  /** 回复线程父评论（缺省/空 = 顶层评论；不同 CLI 版本字段名兼容两者）。 */
  parent_comment_id?: string | null;
  parent_id?: string | null;
}

/** Issue Run 执行记录（issue runs --output json 的最小消费面）。 */
export interface IssueRunRecord {
  id?: string;
  issue_id?: string;
  workspace_id?: string;
  status?: string;
  agent_id?: string;
  runtime_id?: string;
  /** Requirement 交接预期 Run 的匹配字段（交付 Squad Run）。 */
  squad_id?: string;
  kind?: string;
  is_leader_task?: boolean;
  trigger_comment_id?: string;
  dispatched_at?: string;
  started_at?: string;
  completed_at?: string;
  created_at?: string;
  attempt?: number;
  max_attempts?: number;
  /** 原始字段仅供存在性投影；Run Health 不透出正文或工具内容。 */
  error?: unknown;
  result?: unknown;
  usage?: unknown;
  trigger_summary?: string;
}

/** Runtime 列表条目（runtime list --output json 的只读消费面）。 */
export interface RuntimeRecord {
  id?: string;
  name?: string;
  daemon_id?: string;
  provider?: string;
  status?: string;
}

/** 工作区状态表条目（issue-status list；unsupported 终态校验用）。 */
export interface IssueStatusRecord {
  key?: string;
  category?: string;
  name?: string;
}

/** Issue 时间线条目（issue timeline --output json 的最小消费面：approve-local 时序闸取 status_changed 锚点）。 */
export interface TimelineRecord {
  action?: string;
  actor_id?: string;
  actor_type?: string;
  created_at?: string;
  details?: { from?: string; to?: string };
}

/** 评论写入可选项：`--parent` = 回复到指定评论线程（comment-triggered Run 必需）。 */
export interface CommentWriteOptions {
  parent?: string;
}

function parentArgs(opts?: CommentWriteOptions): string[] {
  const parent = opts?.parent?.trim();
  return parent ? ["--parent", parent] : [];
}

/** 仅响应不确定时执行回读恢复；权限/参数/业务拒绝不应自动重试。 */
function uncertainWriteResponse(error: unknown): boolean {
  if (!(error instanceof UnknownError)) return false;
  return isTransientNetworkText(error.message) ||
    error.message.includes("输出不是合法 JSON（rc=0") ||
    error.message.includes("输出不是合法 JSON:") ||
    error.message.includes("无法识别评论 ID");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class MulticaClient {
  private cfg: RuntimeConfig;
  /** 每进程每 Issue 的 metadata 预算快照（D3：setMetadata 通用兜底）。 */
  private metadataBudgetSnapshots = new Map<string, Record<string, unknown>>();
  constructor(cfg: RuntimeConfig) {
    this.cfg = cfg;
  }

  ws(): string[] {
    return this.cfg.workspace_id ? ["--workspace-id", this.cfg.workspace_id] : [];
  }

  /** 透传 multica 子命令（自动追加 --workspace-id 与 --output json）。 */
  run(args: string[], what: string, opts?: RunJsonOptions): unknown {
    return runJson([...multicaPrefix(this.cfg), ...args], what, undefined, opts);
  }

  /** stdin 形态透传（多行正文如 --description-stdin / --content-stdin）。
   *  注意：multica CLI 0.10.0 的 --description 原样保留字面文本（不反转义 \n），
   *  多行内容必须走 stdin/-file，否则换行会以字面 \n 落库。 */
  runStdin(args: string[], what: string, stdin: string): unknown {
    return runJsonStdin([...multicaPrefix(this.cfg), ...args], what, stdin);
  }

  getIssue(issueKey: string, opts?: RunJsonOptions): IssueRecord {
    const out = runJson(
      [...multicaPrefix(this.cfg), "issue", "get", issueKey, ...this.ws(), "--output", "json"],
      `读取 Issue ${issueKey}`,
      undefined,
      { transient: true, ...opts },
    ) as IssueRecord;
    if (!out?.id) throw new UnknownError(`读取 Issue ${issueKey} 返回缺少 id`);
    return out;
  }

  /** metadata 全量读取（transient 读；M3.2 回读确认的判定依据）。 */
  listMetadata(issueId: string): Record<string, string> {
    const out = runJson(
      [...multicaPrefix(this.cfg), "issue", "metadata", "list", issueId, ...this.ws(), "--output", "json"],
      `读取 metadata(issue=${issueId})`,
      undefined,
      { transient: true },
    );
    return (out ?? {}) as Record<string, string>;
  }

  /** 评论全量读取（transient 读；--full 返回内容全文，供内容匹配认领）。 */
  listComments(issueRef: string): CommentRecord[] {
    const out = runJson(
      [...multicaPrefix(this.cfg), "issue", "comment", "list", issueRef, "--full", ...this.ws(), "--output", "json"],
      `读取 Issue ${issueRef} 评论列表`,
      undefined,
      { transient: true },
    );
    if (!Array.isArray(out)) throw new UnknownError("评论列表不是有效数组，不能安全认领写入结果");
    return out as CommentRecord[];
  }

  /** 时间线全量读取（transient 读；approve-local 时序闸：取最近一次 status_changed→目标态的时间锚）。 */
  listTimeline(issueRef: string): TimelineRecord[] {
    const out = runJson(
      [...multicaPrefix(this.cfg), "issue", "timeline", issueRef, ...this.ws(), "--output", "json"],
      `读取 Issue ${issueRef} 时间线`,
      undefined,
      { transient: true },
    );
    if (!Array.isArray(out)) throw new UnknownError("时间线不是有效数组，时序判定不可信");
    return out as TimelineRecord[];
  }

  /** 在飞 Run（`issue runs --active`：queued/dispatched/running/waiting_local_directory）。
   *  收口交接用其证据化判定"交接 Run 是否真的还在跑"，替代仅凭 Assignee 的猜测。 */
  listActiveIssueRuns(issueId: string): IssueRunRecord[] {
    const out = runJson(
      [...multicaPrefix(this.cfg), "issue", "runs", issueId, "--active", ...this.ws(), "--output", "json"],
      `读取 Issue ${issueId} 在飞 Run`,
      undefined,
      { transient: true },
    );
    if (!Array.isArray(out)) throw new UnknownError("Issue 在飞 Run 列表不是有效数组");
    return out as IssueRunRecord[];
  }

  /** 全量 Issue Run 列表（triage 预期 Run 核验/新增 Run 对比；transient 读）。 */
  listIssueRuns(issueId: string): IssueRunRecord[] {
    const out = runJson(
      [...multicaPrefix(this.cfg), "issue", "runs", issueId, ...this.ws(), "--output", "json"],
      `读取 Issue ${issueId} Run 列表`,
      undefined,
      { transient: true },
    );
    if (!Array.isArray(out)) throw new UnknownError("Issue Run 列表不是有效数组");
    return out as IssueRunRecord[];
  }

  /** 工作区状态表（issue-status list；unsupported 的 category 终态校验，fail-closed 消费）。 */
  listIssueStatuses(): IssueStatusRecord[] {
    const out = runJson(
      [...multicaPrefix(this.cfg), "issue-status", "list", ...this.ws(), "--output", "json"],
      "读取工作区状态表",
      undefined,
      { transient: true },
    );
    if (!Array.isArray(out)) throw new UnknownError("工作区状态表不是有效数组");
    return out as IssueStatusRecord[];
  }

  /** 工作区 Agent 列表（transient 读；按名称解析唯一 Agent ID，如收口交接的 Delivery Lead）。 */
  listAgents(): Array<{ id?: string; name?: string }> {
    const out = runJson(
      [...multicaPrefix(this.cfg), "agent", "list", ...this.ws(), "--output", "json"],
      "读取 Agent 列表",
      undefined,
      { transient: true },
    );
    if (!Array.isArray(out)) throw new UnknownError("Agent 列表不是有效数组");
    return out as Array<{ id?: string; name?: string }>;
  }

  /** Runtime 列表（transient 读；Run Health 仅按 id 做 best-effort join）。 */
  listRuntimes(): RuntimeRecord[] {
    const out = runJson(
      [...multicaPrefix(this.cfg), "runtime", "list", ...this.ws(), "--output", "json"],
      "读取 Runtime 列表",
      undefined,
      { transient: true },
    );
    if (!Array.isArray(out)) throw new UnknownError("Runtime 列表不是有效数组");
    return out as RuntimeRecord[];
  }

  /** 回读失败=写入结果不可确认：直接 UNKNOWN，禁止因读失败而二次盲写。 */
  private readbackApplied(what: string, cause: unknown, isApplied: () => boolean): boolean {
    try {
      return isApplied();
    } catch (readErr) {
      throw new UnknownError(
        `${what} 写入结果不可确认 [write-unconfirmed]: 回读失败 ${errorText(readErr)}；原写错误 ${errorText(cause)}` +
        `——不猜测写入结果，交人工核对后重跑`,
      );
    }
  }

  /** 回读确认写（M3.2）：写抛错 → 回读已生效则恢复；未生效重试一次写 → 再回读；仍无 → UNKNOWN。 */
  private confirmedWrite(what: string, write: () => void, isApplied: () => boolean): void {
    try {
      write();
      return;
    } catch (first) {
      if (!uncertainWriteResponse(first)) throw first;
      if (this.readbackApplied(what, first, isApplied)) {
        logLine(`[rondo] ${what} 响应丢失但回读确认已生效（断连恢复，不重复写入）`);
        return;
      }
      try { write(); } catch { /* 第二次写失败不直接抛——先回读判定副作用是否已落库 */ }
      if (this.readbackApplied(what, first, isApplied)) {
        logLine(`[rondo] ${what} 重试后回读确认已生效`);
        return;
      }
      throw new UnknownError(`${what} 写入未确认 [write-unconfirmed]: ${(first as Error).message}——不猜测写入结果，交人工核对后重跑`);
    }
  }

  /** 仅认领写入前不存在的同内容评论，不能误认历史评论。 */
  private findNewCommentByContent(issueId: string, content: string, before: Set<string>): string | null {
    const hits = this.listComments(issueId).filter((c) =>
      typeof c.content === "string" && c.content === content &&
      typeof c.id === "string" && !before.has(c.id));
    if (hits.length > 1) throw new UnknownError("发现多个新增的同内容评论，无法唯一认领 [write-unconfirmed]");
    return hits.length === 1 ? hits[0].id as string : null;
  }

  private addCommentConfirmed(what: string, write: () => string, content: string, issueId: string): string {
    // 评论创建不具备幂等写语义：先记录基线，响应丢失时只认领新增评论，绝不盲目重发。
    const before = new Set(this.listComments(issueId).map((c) => c.id).filter((id): id is string => typeof id === "string"));
    try {
      return write();
    } catch (first) {
      if (!uncertainWriteResponse(first)) throw first;
      let found: string | null;
      try {
        found = this.findNewCommentByContent(issueId, content, before);
      } catch (readErr) {
        throw new UnknownError(
          `${what} 评论写入结果不可确认 [write-unconfirmed]: 回读失败 ${errorText(readErr)}；原写错误 ${errorText(first)}` +
          `——不得自动重发评论，先核对服务端状态`,
        );
      }
      if (found) {
        logLine(`[rondo] ${what} 响应丢失但回读认领新评论 ${found}（断连恢复，不重复评论）`);
        return found;
      }
      throw new UnknownError(`${what} 写入未确认 [write-unconfirmed]: ${(first as Error).message}——不得自动重发评论，先核对服务端状态`);
    }
  }

  private writeMetadataRaw(issueId: string, key: string, value: string): void {
    runJson(
      [...multicaPrefix(this.cfg), "issue", "metadata", "set", issueId,
       "--key", key, "--value", value, "--type", "string", ...this.ws(), "--output", "json"],
      `写入 metadata(issue=${issueId}, key=${key})`,
    );
  }

  setMetadata(issueId: string, key: string, value: string): void {
    // D3 通用兜底：按 Issue 缓存一次 metadata 总量，超安全线即停（UnknownError，
    // 各命令按既有 UNKNOWN 路径安全退出；批量写入命令另有 exit 2 的显式预检）。
    // 读失败不阻断写——平台 8KB 仍是最后防线，不因预检读抖动误伤正常流程。
    this.assertBudget(issueId, { [key]: value });
    this.confirmedWrite(
      `写入 metadata(issue=${issueId}, key=${key})`,
      () => this.writeMetadataRaw(issueId, key, value),
      () => this.listMetadata(issueId)[key] === value,
    );
    const snapshot = this.metadataBudgetSnapshots.get(issueId);
    if (snapshot) snapshot[key] = value;
  }

  private assertBudget(issueId: string, writes: Record<string, string>): void {
    let snapshot = this.metadataBudgetSnapshots.get(issueId);
    if (!snapshot) {
      try {
        snapshot = this.listMetadata(issueId);
      } catch {
        return; // 预算预检读失败不阻断写
      }
      this.metadataBudgetSnapshots.set(issueId, snapshot);
    }
    assertMetadataBudgetForClient(snapshot, writes, `写入 metadata(issue=${issueId})`);
  }

  deleteMetadata(issueId: string, key: string): void {
    this.confirmedWrite(
      `删除 metadata(issue=${issueId}, key=${key})`,
      () => {
        runJson(
          [...multicaPrefix(this.cfg), "issue", "metadata", "delete", issueId, "--key", key, ...this.ws(), "--output", "json"],
          `删除 metadata(issue=${issueId}, key=${key})`,
        );
      },
      () => !(key in this.listMetadata(issueId)),
    );
    const snapshot = this.metadataBudgetSnapshots.get(issueId);
    if (snapshot) delete snapshot[key];
  }

  /** 文件形态评论写入（--content-file；保持既有 CLI 形状）。 */
  addComment(issueId: string, textFile: string, opts?: CommentWriteOptions): string {
    const content = readFileSync(textFile, "utf8");
    return this.addCommentConfirmed(
      `写入 Issue 评论(issue=${issueId})`,
      () => {
        const out = runJson(
          [...multicaPrefix(this.cfg), "issue", "comment", "add", issueId,
           ...parentArgs(opts), "--content-file", textFile, "--allow-external-file", ...this.ws(), "--output", "json"],
          `写入 Issue 评论(issue=${issueId})`,
        ) as Record<string, unknown>;
        const id = (out.id ?? (out.comment as Record<string, unknown> | undefined)?.id) as string | undefined;
        if (!id) throw new UnknownError(`评论写入返回无法识别评论 ID: ${JSON.stringify(out).slice(0, 300)}`);
        return id;
      },
      content,
      issueId,
    );
  }

  /** stdin 形态评论写入（--content-stdin；M3.2，供结构化评论调用方免落临时文件）。 */
  addCommentContent(issueId: string, content: string, opts?: CommentWriteOptions): string {
    return this.addCommentConfirmed(
      `写入 Issue 评论(issue=${issueId})`,
      () => {
        const out = runJsonStdin(
          [...multicaPrefix(this.cfg), "issue", "comment", "add", issueId, ...parentArgs(opts), "--content-stdin", ...this.ws(), "--output", "json"],
          `写入 Issue 评论(issue=${issueId})`,
          content,
        ) as Record<string, unknown>;
        const id = (out.id ?? (out.comment as Record<string, unknown> | undefined)?.id) as string | undefined;
        if (!id) throw new UnknownError(`评论写入返回无法识别评论 ID: ${JSON.stringify(out).slice(0, 300)}`);
        return id;
      },
      content,
      issueId,
    );
  }

  private writeStatusRaw(issueId: string, status: string, noStart: boolean): void {
    runJson(
      [...multicaPrefix(this.cfg), "issue", "status", issueId, status, ...(noStart ? ["--no-start"] : []), ...this.ws(), "--output", "json"],
      `Issue ${issueId} → ${status}`,
    );
  }

  setStatus(issueId: string, status: string): void {
    // --no-start：状态写入是流转事实，不触发 Run（02：状态与 Run 生命周期分离）
    this.confirmedWrite(
      `Issue ${issueId} → ${status}`,
      () => this.writeStatusRaw(issueId, status, true),
      () => this.getIssue(issueId).status === status,
    );
  }

  /** 显式 --no-start 状态写（route-decision 流转事实；M3.2 委托共享回读确认）。 */
  setStatusNoStart(issueId: string, status: string): void {
    this.confirmedWrite(
      `Issue ${issueId} → ${status}（--no-start）`,
      () => this.writeStatusRaw(issueId, status, true),
      () => this.getIssue(issueId).status === status,
    );
  }

  /** 带启动信号的状态写：失败后不能仅凭 Issue 状态判断 Run 已启动，也不能重发信号。 */
  setStatusWithStart(issueId: string, status: string, what: string): void {
    try {
      this.writeStatusRaw(issueId, status, false);
    } catch (error) {
      if (!uncertainWriteResponse(error)) throw error;
      throw new UnknownError(`${what} 状态写入响应不确定，Run 启动结果无法确认 [run-start-unconfirmed]: ${(error as Error).message}；禁止自动重发，须核对 Run`);
    }
  }

  /** Issue assignee 落账写（--no-start，不触发 Run；M3.2 回读确认）。
   *  收口交接复用：项目 Run 由交接评论唤醒，指派只落归属事实（2026-12-04 MULT-31 实证）。 */
  assignNoStart(issueId: string, agentId: string, what = `Sub-Issue ${issueId} assignee（--no-start）`): void {
    this.confirmedWrite(
      what,
      () => {
        runJson(
          [...multicaPrefix(this.cfg), "issue", "assign", issueId, "--to-id", agentId, "--no-start", ...this.ws(), "--output", "json"],
          what,
        );
      },
      () => this.getIssue(issueId).assignee_id === agentId,
    );
  }

  /** 带启动信号的指派（收口交接：指派即启动一个普通 Issue Run，该 Run 挂载项目资源）。
   *  响应不确定时 Run 启动结果无法确认——不自动重发，交人工核对 Run。 */
  assignWithStart(issueId: string, agentId: string, what: string): void {
    try {
      runJson(
        [...multicaPrefix(this.cfg), "issue", "assign", issueId, "--to-id", agentId, ...this.ws(), "--output", "json"],
        what,
      );
    } catch (error) {
      if (!uncertainWriteResponse(error)) throw error;
      throw new UnknownError(`${what} 指派响应不确定，Run 启动结果无法确认 [run-start-unconfirmed]: ${(error as Error).message}；禁止自动重发，须核对 Run`);
    }
    // 指派结果回读：Assignee 未落到实处时不能宣称已交接
    if (this.getIssue(issueId).assignee_id !== agentId) {
      throw new UnknownError(`${what} 指派后回读 Assignee 不符（Run 可能已启动但归属未确认 [run-start-unconfirmed]）`);
    }
  }

  /** triage 单次 Issue Update 交接：同时设 status + assignee，不带 --no-start。
   *  响应不确定时只回读判定，不二次盲写：到位 = 生效；未到位/部分 = UNKNOWN。 */
  updateIssueHandoff(issueId: string, status: string, assigneeId: string, what: string): void {
    try {
      runJson(
        [...multicaPrefix(this.cfg), "issue", "update", issueId,
         "--status", status, "--assignee-id", assigneeId, ...this.ws(), "--output", "json"],
        what,
      );
    } catch (error) {
      if (!uncertainWriteResponse(error)) throw error;
      let after: IssueRecord;
      try {
        after = this.getIssue(issueId);
      } catch {
        throw new UnknownError(`${what} 写入响应不确定且回读失败 [write-unconfirmed]，禁止二次盲写：${(error as Error).message}`);
      }
      if (after.status === status && after.assignee_id === assigneeId) {
        logLine(`[rondo] ${what} 响应丢失但回读确认已生效（断连恢复，不重复写入）`);
        return;
      }
      throw new UnknownError(
        `${what} 写入响应不确定且回读未到位 [write-unconfirmed]: status=${String(after.status ?? "")} ` +
        `assignee=${String(after.assignee_id ?? "")}——禁止二次盲写，交人工核对：${(error as Error).message}`,
      );
    }
  }

  /** triage 状态-only 交接（--no-start）：响应不确定只回读判定，不自动重试盲写。 */
  setStatusNoStartStrict(issueId: string, status: string, what: string): void {
    try {
      this.writeStatusRaw(issueId, status, true);
    } catch (error) {
      if (!uncertainWriteResponse(error)) throw error;
      let after: IssueRecord;
      try {
        after = this.getIssue(issueId);
      } catch {
        throw new UnknownError(`${what} 写入响应不确定且回读失败 [write-unconfirmed]，禁止二次盲写：${(error as Error).message}`);
      }
      if (after.status === status) {
        logLine(`[rondo] ${what} 响应丢失但回读确认已生效（断连恢复，不重复写入）`);
        return;
      }
      throw new UnknownError(
        `${what} 写入响应不确定且回读未到位 [write-unconfirmed]: status=${String(after.status ?? "")}——禁止二次盲写，交人工核对：${(error as Error).message}`,
      );
    }
  }
}
