/**
 * workitem set-state --id <n> --state <s> [--complete-with-estimate] [--project <p>]
 * workitem set-estimate --id <n> --estimate <小时> [--project <p>]
 * workitem comment  --id <n> --text-file <f> [--project <p>]
 * workitem create   --type <类型> --title <t> --parent <父id> [--description-file <f>] [--estimate <小时>] [--project <p>]
 * workitem link-commits --id <n> --repo <name|id> --sha <sha,sha,...> [--project <p>]
 * workitem download-attachment --url <附件url> --out <目录> [--name <文件名>]
 *   （gzip 存储自动按 magic 解压；同名覆盖幂等）
 * workitem tags --id <n> [--add <t;t,...>] [--remove <t;t,...>] [--project <p>]
 *   （D1，bot 自动跑方案：tags 整体覆盖字段——先读并集再写；幂等回读）
 * workitem set-assignee --id <n> --to <uniqueName|显示名> [--project <p>]
 *   （D5，认领/回派原语：同值重写幂等——值比对判定，A20 实证服务端不产生新 Rev）
 *
 * TFS 2018：写操作走 raw HTTP PATCH/POST + api-version=4.1（SDK 内部 7.1-preview 不支持）。
 * set-state 幂等：当前已是目标状态 → { changed:false } exit 0。
 *   状态路由（2026-10-30 裁定，tfs-writeback-decoupling-plan）：TFS 工作流不允许跨态直连（HTTP 400），
 *   按工作项类型的有序链逐跳中转——任务/Bug：已建议→活动→已解决；需求：已建议→活动→已分析→已解决。
 *   当前态与目标态都在链上且目标靠后时逐跳补齐（输出带 via:string[]）；
 *   不在链上或目标不靠后 → 直连 PATCH（非法跳态由 TFS 拒绝，如实 UNKNOWN，不猜测绕行）。
 * create：创建前只读核对父项（存在性 + 类型为'需求'/'Bug'），父不存在 → FailError(exit 2)；
 *   POST 非 200 → UnknownError(exit 3)——创建结果未知，调用方须按标题前缀查询认领，不盲目重建。
 * 状态名兼容：英文 → 中文版 TFS 本地化状态名映射（移植自 tfs-mcp）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { marked } from 'marked';
import { TfsClient, UnknownError, FailError } from '../client.js';
import { isTransientTfsError, withTransientRetry } from '../retry.js';
import { resolveRepo } from './repo.js';

/** M3.3：SDK 读统一瞬态重试（重试前重建传输层；缓存的 witApi 随旧连接作废后重取）。 */
export async function getWorkItemR(client: TfsClient, id: number, fields: string[] | null, expand: string | null, project?: string): Promise<any> {
  return withTransientRetry(
    async () => (await client.getWitApi()).getWorkItem(id, fields, null, expand, project || client.config.project),
    { onBeforeRetry: () => client.rebuildTransport(), what: `读取工作项 ${id}` },
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * M3.3 写回读确认（对齐 clients/multica.ts confirmedWrite 语义，F3 写路径 TFS 侧）：
 * 写抛瞬态错 → 回读已生效则按断连恢复返回（不重复写）；未生效重试一次写 → 再回读；
 * 仍无 → UnknownError [write-unconfirmed]（不猜结果，保留现场交人工）。
 * 回读失败 = 结果不可确认：直接 UNKNOWN，禁止因读失败而二次写。
 * 非瞬态错误（HTTP 400 等业务拒绝）不重试不回读，原样抛出。
 * readback 返回 null = 未生效；非 null = 已生效的恢复值。happy path = 恰好一次写、零额外读。
 */
export async function confirmedTfsWrite<T>(
  what: string,
  write: () => Promise<T>,
  readback: () => Promise<T | null>,
): Promise<{ value: T; recovered: boolean }> {
  const readOrUnknown = async (cause: unknown): Promise<T | null> => {
    try {
      return await readback();
    } catch (readErr) {
      throw new UnknownError(
        `${what} 写入结果不可确认 [write-unconfirmed]: 回读失败 ${errorText(readErr)}；原写错误 ${errorText(cause)}` +
        `——不猜测写入结果，交人工核对后重跑`,
      );
    }
  };
  try {
    return { value: await write(), recovered: false };
  } catch (first) {
    if (!isTransientTfsError(first)) throw first;
    const applied = await readOrUnknown(first);
    if (applied !== null) {
      console.error(`[rondo] ${what} 响应丢失但回读确认已生效（断连恢复，不重复写入）`);
      return { value: applied, recovered: true };
    }
    let lastFailure: unknown = first;
    try {
      return { value: await write(), recovered: false };
    } catch (second) {
      if (!isTransientTfsError(second)) throw second;
      // 第二次写也瞬态失败——落回读判定副作用
      lastFailure = second;
    }
    const applied2 = await readOrUnknown(lastFailure);
    if (applied2 !== null) {
      console.error(`[rondo] ${what} 重试后回读确认已生效`);
      return { value: applied2, recovered: true };
    }
    throw new UnknownError(`${what} 写入未确认 [write-unconfirmed]: ${errorText(first)}——不猜测写入结果，交人工核对后重跑`);
  }
}

const STATE_MAP: Record<string, string> = {
  Active: '活动',
  Resolved: '已解决',
  Closed: '已关闭',
  Proposed: '已建议',
  Suggested: '已建议',
  New: '新建',
  Analyzed: '已分析',
  'In Progress': '进行中',
  Done: '已完成',
  Removed: '已移除',
};

function resolveState(state: string): string {
  return STATE_MAP[state] || state;
}

/** 评论文本按 Markdown 转 HTML（TFS History 是富文本字段） */
async function toHtml(text: string): Promise<string> {
  return (await marked.parse(text)) as string;
}

export async function patchWorkItem(client: TfsClient, id: number, document: any[]): Promise<any> {
  const url = `${client.config.serverUrl}/_apis/wit/workitems/${id}?api-version=4.1`;
  const res = await client.rawRequest(url, 'PATCH', JSON.stringify(document), {
    'Content-Type': 'application/json-patch+json',
  });
  if (res.statusCode !== 200) {
    throw new UnknownError(`更新工作项 ${id} 失败: HTTP ${res.statusCode}: ${res.body.slice(0, 500)}`);
  }
  return JSON.parse(res.body);
}

/**
 * 单次 PATCH + 必填日期字段补默认值重试（最多一轮）。
 * 错误体由 patchWorkItem 带进 message（见上），parseRequiredDateFields 据此解析。
 */
async function patchWithDateRetry(client: TfsClient, id: number, document: any[]): Promise<{ updated: any; autoFilled: string[] }> {
  try {
    return { updated: await patchWorkItem(client, id, document), autoFilled: [] };
  } catch (e: any) {
    const missing = parseRequiredDateFields(e.message || '');
    if (missing.length === 0) throw e;
    const retried = [...document];
    for (const f of missing) retried.push({ op: 'add', path: `/fields/${f}`, value: defaultDateForField(f) });
    return { updated: await patchWorkItem(client, id, retried), autoFilled: missing };
  }
}

/** 从 TFS 错误响应解析必填但为空的日期字段，补默认值后重试（移植自 tfs-mcp） */
function parseRequiredDateFields(body: string): string[] {
  const fields: string[] = [];
  const regex = /"fieldReferenceName"\s*:\s*"([^"]+)".*?"fieldStatusFlags"\s*:\s*"[^"]*required[^"]*"/g;
  let m;
  while ((m = regex.exec(body)) !== null) {
    if (/Date/i.test(m[1])) fields.push(m[1]);
  }
  return fields;
}

function defaultDateForField(fieldPath: string): string {
  const now = new Date();
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (fieldPath.includes('StartDate')) return fmt(now);
  const endOfWeek = new Date(now);
  endOfWeek.setDate(now.getDate() + (7 - now.getDay()));
  return fmt(endOfWeek);
}

/** 各工作项类型的有序状态链（2026-10-30 裁定）：跨态直连 TFS 工作流拒绝（HTTP 400），沿链逐跳中转。 */
const STATE_CHAINS: Record<string, string[]> = {
  '需求': ['已建议', '活动', '已分析', '已解决'],
  Bug: ['已建议', '活动', '已解决'],
  '任务': ['已建议', '活动', '已解决'],
};

export async function cmdWorkItemSetState(opts: { id: number; state: string; project?: string; completeWithEstimate?: boolean }): Promise<unknown> {
  const client = new TfsClient();
  const current = await getWorkItemR(client, opts.id, null, 'All', opts.project);
  const previousState = current.fields?.['System.State'] ?? null;
  const wiType: string | null = current.fields?.['System.WorkItemType'] ?? null;
  const target = resolveState(opts.state);

  // 用户裁定（2026-10-20，历史方案 tfs-state-writeback-plan（未随仓保存） §4.3）：已解决 ⇒
  // CompletedWork=OriginalEstimate、RemainingWork=0，同一 PATCH 落库（取代"CompletedWork 不写"旧结论）。
  // 幂等：状态已是目标态仍核对工时字段，不齐则补（CW 派生自当前 OE；OE 缺失 → 只写 RW=0 并标注 estimateMissing）。
  let doc: any[];
  if (previousState === target || previousState === opts.state) {
    if (!opts.completeWithEstimate) {
      return { id: opts.id, state: previousState, changed: false };
    }
    doc = [];
  } else {
    doc = [{ op: 'add', path: '/fields/System.State', value: target }];
  }

  let estimateMissing = false;
  if (opts.completeWithEstimate) {
    const oe = current.fields?.['Microsoft.VSTS.Scheduling.OriginalEstimate'];
    const rw = current.fields?.['Microsoft.VSTS.Scheduling.RemainingWork'];
    const cw = current.fields?.['Microsoft.VSTS.Scheduling.CompletedWork'];
    if (typeof oe === 'number') {
      if (cw !== oe) doc.push({ op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.CompletedWork', value: oe });
    } else {
      estimateMissing = true;
    }
    if (rw !== 0) doc.push({ op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.RemainingWork', value: 0 });
  }
  if (doc.length === 0) {
    return { id: opts.id, state: previousState, changed: false, ...(opts.completeWithEstimate ? { estimateMissing } : {}) };
  }

  // 状态路由（2026-10-30 裁定，tfs-writeback-decoupling-plan）：当前态与目标态都在类型有序链上
  // 且目标靠后时，逐跳补齐中间态（TFS 工作流拒绝跨态直连，HTTP 400）；
  // 不在链上或目标不靠后 → 直连 PATCH，非法跳态由 TFS 拒绝后如实 UNKNOWN，不猜测绕行。
  const via: string[] = [];
  const chain = (wiType && STATE_CHAINS[wiType]) || null;
  if (chain && previousState !== target && previousState !== opts.state) {
    const from = chain.indexOf(previousState as string);
    const to = chain.indexOf(target);
    if (from !== -1 && to !== -1 && from < to) {
      for (const hop of chain.slice(from + 1, to)) {
        await patchWithDateRetry(client, opts.id, [{ op: 'add', path: '/fields/System.State', value: hop }]);
        via.push(hop);
      }
    }
  }

  // M3.3：仅最终 PATCH 包回读确认；逐跳中转的 hop PATCH 不包——hop 瞬态失败后命令整体
  // 幂等（重跑按当前态重新算链续走），盲目重试 hop 反而可能逆向跳态被 TFS 400 拒绝。
  const { value: finalResult, recovered } = await confirmedTfsWrite(
    `工作项 ${opts.id} 状态 → ${target}`,
    () => patchWithDateRetry(client, opts.id, doc),
    async () => {
      const wi = await getWorkItemR(client, opts.id, null, null, opts.project);
      const st = wi?.fields?.['System.State'];
      return st === target || st === opts.state ? { updated: wi, autoFilled: [] as string[] } : null;
    },
  );
  const { updated, autoFilled } = finalResult;
  return {
    id: opts.id,
    previousState,
    state: updated.fields?.['System.State'] ?? target,
    changed: true,
    ...(via.length > 0 ? { via } : {}),
    ...(autoFilled.length > 0 ? { autoFilledFields: autoFilled } : {}),
    ...(opts.completeWithEstimate ? { estimateMissing } : {}),
    ...(recovered ? { recovered: true } : {}),
  };
}

/**
 * workitem set-estimate --id <n> --estimate <小时>：补写 OriginalEstimate（幂等：同值 → changed:false）。
 * 动机（2026-11-18，MULT-19/20）：TFS 过程模板要求任务置"已解决"时 OriginalEstimate 非空
 * （HTTP 400 TF401320 Required/InvalidEmpty），而无估算创建的管理任务（D3-B：OpenSpec 不强制估算）
 * 走到解决态必撞该规则；tfs-writeback 在置态前经本命令幂等回填（OpenSpec 尾注优先、缺省默认占位）。
 * 本命令只写字段事实，不做来源/默认值判定（策略在上游 tfs-writeback）。
 */
export async function cmdWorkItemSetEstimate(opts: { id: number; estimate: number; project?: string }): Promise<unknown> {
  const client = new TfsClient();
  const current = await getWorkItemR(client, opts.id, null, 'All', opts.project);
  const previous = current.fields?.['Microsoft.VSTS.Scheduling.OriginalEstimate'] ?? null;
  if (previous === opts.estimate) {
    return { id: opts.id, originalEstimate: previous, changed: false };
  }
  const { value: finalResult, recovered } = await confirmedTfsWrite(
    `工作项 ${opts.id} OriginalEstimate → ${opts.estimate}h`,
    async () => patchWithDateRetry(client, opts.id, [{ op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.OriginalEstimate', value: opts.estimate }]),
    async () => {
      const wi = await getWorkItemR(client, opts.id, null, null, opts.project);
      const oe = wi?.fields?.['Microsoft.VSTS.Scheduling.OriginalEstimate'];
      return oe === opts.estimate ? { updated: wi, autoFilled: [] as string[] } : null;
    },
  );
  const { updated, autoFilled } = finalResult;
  return {
    id: opts.id,
    previousOriginalEstimate: previous,
    originalEstimate: updated.fields?.['Microsoft.VSTS.Scheduling.OriginalEstimate'] ?? opts.estimate,
    changed: true,
    ...(autoFilled.length > 0 ? { autoFilledFields: autoFilled } : {}),
    ...(recovered ? { recovered: true } : {}),
  };
}

/**
 * workitem link-commits：把 commit 以 Artifact Link（vstfs:///Git/Commit/<projectId>%2F<repoId>%2F<sha>）
 * 挂到工作项（tfs-writeback-decoupling-plan §commit↔任务关联）。
 * 幂等：已存在同 sha（或互为前缀，兼容 7 位短 sha）的 Commit 链接 → skipped；
 * 单项失败不中断，failed 非空 → FailError(exit 2)，结果 JSON 原样上 stdout（是否阻断由调用方裁定）。
 * 链接按 仓库 GUID + SHA 寻址，与分支无关（源分支删除、squash 合并均不影响）。
 */
export async function cmdWorkItemLinkCommits(opts: { id: number; repo: string; shas: string[]; project?: string }): Promise<unknown> {
  const client = new TfsClient();
  const repo = await resolveRepo(client, opts.repo, opts.project);
  if (!repo) {
    throw new FailError(JSON.stringify({ id: opts.id, repo: opts.repo, linked: [], skipped: [], failed: opts.shas.map((sha) => ({ sha, error: 'repo_not_found' })) }));
  }
  const projectId: string | undefined = repo.project?.id;
  if (!projectId) throw new UnknownError(`仓库 ${opts.repo} 缺少 project.id，无法构造 commit 链接`);

  const wi = await getWorkItemR(client, opts.id, null, 'All', opts.project);
  if (!wi?.id) throw new FailError(JSON.stringify({ id: opts.id, repo: repo.name, linked: [], skipped: [], failed: opts.shas.map((sha) => ({ sha, error: 'workitem_not_found' })) }));

  const commitShasOf = (w: any): string[] => {
    const out: string[] = [];
    for (const rel of w?.relations ?? []) {
      if (rel?.rel === 'ArtifactLink' && typeof rel.url === 'string' && rel.url.includes('/Git/Commit/')) {
        const sha = String(rel.url.split('%2F').pop() ?? '').toLowerCase();
        if (sha) out.push(sha);
      }
    }
    return out;
  };
  const existing: string[] = commitShasOf(wi);
  const alreadyLinked = (sha: string): boolean => existing.some((e) => e.startsWith(sha) || sha.startsWith(e));

  const linked: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ sha: string; error: string }> = [];
  for (const shaRaw of opts.shas) {
    const sha = String(shaRaw).trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(sha)) {
      failed.push({ sha: shaRaw, error: '非法 sha（须为 7-40 位十六进制）' });
      continue;
    }
    if (alreadyLinked(sha)) {
      skipped.push(sha);
      continue;
    }
    const url = `vstfs:///Git/Commit/${projectId}%2F${repo.id}%2F${sha}`;
    // 实测（2026-10-30，TFS 2018）：Commit 类 ArtifactLink 必须带 artifactType 属性，
    // 仅 { name } 服务端直接 500（响应体仅 "Internal Server Error"）；PR 链接不受此限。
    const linkDoc = [
      { op: 'add', path: '/relations/-', value: { rel: 'ArtifactLink', url, attributes: { artifactType: 'Commit', name: 'Fixed in Commit' } } },
    ];
    try {
      // M3.3：单 sha 回读确认——瞬态失败逐 sha 重取 relations 重判，防断连重复链接
      await confirmedTfsWrite(
        `工作项 ${opts.id} 关联 commit ${sha}`,
        async () => { await patchWorkItem(client, opts.id, linkDoc); return true; },
        async () => {
          const shas = commitShasOf(await getWorkItemR(client, opts.id, null, 'All', opts.project));
          return shas.some((e) => e.startsWith(sha) || sha.startsWith(e)) ? true : null;
        },
      );
      linked.push(sha);
      existing.push(sha);
    } catch (exc) {
      failed.push({ sha, error: exc instanceof Error ? exc.message : String(exc) });
    }
  }

  const result = { id: opts.id, repo: repo.name, linked, skipped, failed };
  if (failed.length > 0) throw new FailError(JSON.stringify(result));
  return result;
}

export async function cmdWorkItemComment(opts: { id: number; textFile: string; project?: string }): Promise<unknown> {
  return cmdWorkItemCommentText({ id: opts.id, text: fs.readFileSync(opts.textFile, 'utf-8'), project: opts.project });
}

/** 评论原语（进程内调用形态）：内容直接给文本，不落地临时文件。 */
export async function cmdWorkItemCommentText(opts: { id: number; text: string; project?: string }): Promise<unknown> {
  const client = new TfsClient();
  const text = opts.text;
  const html = await toHtml(text);
  // M3.3：History 是累积富文本字段——回读判定 = 现有内容包含本次 HTML（防断连重复评论）
  const { recovered } = await confirmedTfsWrite(
    `工作项 ${opts.id} 评论`,
    async () => { await patchWorkItem(client, opts.id, [{ op: 'add', path: '/fields/System.History', value: html }]); return true; },
    async () => {
      const wi = await getWorkItemR(client, opts.id, ['System.History'], null, opts.project);
      const history = String(wi?.fields?.['System.History'] ?? '');
      return history.includes(html) ? true : null;
    },
  );
  return { id: opts.id, commentAdded: true, ...(recovered ? { recovered: true } : {}) };
}

/**
 * D1（共享工作区bot自动跑方案 §10-D1）：tags 工具纯函数。
 * TFS System.Tags 是整体覆盖字段（A19 实证）：add 必须先读现有标并集后写，
 * 否则连续/并发打标互相覆盖。`;`/`,` 是非法标记字符（服务端校验），可作安全分隔符。
 */
export function splitTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[;,]/)) {
    const t = part.trim();
    if (!t) continue;
    const key = t.toLowerCase(); // A16：整标精确匹配但大小写不敏感——去重按小写归一
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export interface TagChange {
  next: string[];
  changed: boolean;
  added: string[];
  removed: string[];
}

/**
 * updates API（A18② 实证路径，api-version=3.0）：工作项修订历史逐条增量。
 * ⚠️ 实证修正（2026-11-27，269563 演练）：getWorkItem 的 System.History 字段只含**最近一次修订**
 * 的评论 HTML，不是累积全量——凡"读历史评论"的需求（认领仲裁、待批查重、守卫判定）一律走
 * 本 API 的 fields.System.History.newValue 逐条增量，不得读累积态字段。
 */
export interface WorkItemUpdate {
  rev: number;
  author: string;
  at: string;
  /** fields.System.History.newValue（当次评论 HTML 增量，无评论的修订缺失） */
  historyNew?: string;
  tagsOld?: string;
  tagsNew?: string;
}

/** 解析 updates API 响应体。字段缺失容忍为 undefined；revisedDate 的 9999 哨兵剔除（A18②）。 */
export function parseUpdates(body: string): WorkItemUpdate[] {
  const raw = JSON.parse(body) as { value?: unknown };
  if (!Array.isArray(raw.value)) throw new UnknownError("updates API 返回缺少 value 数组");
  const out: WorkItemUpdate[] = [];
  for (const u of raw.value as Array<Record<string, unknown>>) {
    const fields = (u.fields ?? {}) as Record<string, Record<string, unknown> | undefined>;
    const changed = fields["System.ChangedDate"]?.newValue;
    const at = typeof changed === "string" ? changed : typeof u.revisedDate === "string" && !String(u.revisedDate).startsWith("9999") ? String(u.revisedDate) : "";
    out.push({
      rev: Number(u.rev ?? u.id ?? 0),
      author: String((u.revisedBy as Record<string, unknown> | undefined)?.name ?? ""),
      at,
      ...(typeof fields["System.History"]?.newValue === "string" ? { historyNew: fields["System.History"].newValue as string } : {}),
      ...(typeof fields["System.Tags"]?.oldValue === "string" || typeof fields["System.Tags"]?.newValue === "string"
        ? { tagsOld: String(fields["System.Tags"]?.oldValue ?? ""), tagsNew: String(fields["System.Tags"]?.newValue ?? "") }
        : {}),
    });
  }
  return out;
}

/** updates API 读取（rawRequest GET 内置瞬态重试；非 200 → UnknownError）。 */
export async function getWorkItemUpdates(client: TfsClient, id: number): Promise<WorkItemUpdate[]> {
  const url = `${client.config.serverUrl}/_apis/wit/workitems/${id}/updates?api-version=3.0`;
  const res = await client.rawRequest(url, 'GET');
  if (res.statusCode !== 200) {
    throw new UnknownError(`updates API 读取工作项 ${id} 失败: HTTP ${res.statusCode}: ${res.body.slice(0, 300)}`);
  }
  return parseUpdates(res.body);
}

/** 计算 tags 目标态：并集 add、减去 remove（大小写不敏感匹配），去重保序。 */
export function planTagChange(current: string[], add: string[], remove: string[]): TagChange {
  const removeKeys = new Set(remove.map((t) => t.toLowerCase()));
  const kept = current.filter((t) => !removeKeys.has(t.toLowerCase()));
  const removed = current.filter((t) => removeKeys.has(t.toLowerCase()));
  const keptKeys = new Set(kept.map((t) => t.toLowerCase()));
  const added: string[] = [];
  for (const t of add) {
    if (keptKeys.has(t.toLowerCase())) continue;
    keptKeys.add(t.toLowerCase());
    added.push(t);
  }
  const next = [...kept, ...added];
  return { next, changed: added.length > 0 || removed.length > 0, added, removed };
}

/**
 * workitem tags：先读现有 tags → planTagChange 算目标态 → 有变化才 PATCH 整体覆盖。
 * 幂等：目标态与现态一致 → changed:false 零写入。
 * 回读确认按"所有 add 在位 ∧ 所有 remove 不在位"判定（大小写不敏感）。
 */
export async function cmdWorkItemTags(opts: { id: number; add: string[]; remove: string[]; project?: string }): Promise<unknown> {
  const client = new TfsClient();
  const current = await getWorkItemR(client, opts.id, ['System.Tags'], null, opts.project);
  // 不存在项在读阶段确定性 fail-fast（FailError = 业务拒绝，不进 UNKNOWN 语义）；
  // 否则 null 会被当成"空 tags"继续走 PATCH，404 被包成 UnknownError（写未确认），语义错误。
  if (!current?.id) throw new FailError(`工作项 ${opts.id} 不存在`);
  const currentTags = splitTags(current?.fields?.['System.Tags']);
  const plan = planTagChange(currentTags, opts.add, opts.remove);
  if (!plan.changed) {
    return { id: opts.id, tags: currentTags, changed: false };
  }
  const wantPresent = new Set(plan.next.map((t) => t.toLowerCase()));
  const wantAbsent = new Set(plan.removed.map((t) => t.toLowerCase()));
  const readbackOk = async (): Promise<true | null> => {
    const wi = await getWorkItemR(client, opts.id, ['System.Tags'], null, opts.project);
    const now = splitTags(wi?.fields?.['System.Tags']).map((t) => t.toLowerCase());
    const nowSet = new Set(now);
    for (const t of wantPresent) if (!nowSet.has(t)) return null;
    for (const t of wantAbsent) if (nowSet.has(t)) return null;
    return true;
  };
  const { recovered } = await confirmedTfsWrite(
    `工作项 ${opts.id} tags ${plan.added.map((t) => `+${t}`).concat(plan.removed.map((t) => `-${t}`)).join(' ')}`,
    async () => { await patchWorkItem(client, opts.id, [{ op: 'add', path: '/fields/System.Tags', value: plan.next.join('; ') }]); return true; },
    readbackOk,
  );
  const wi = await getWorkItemR(client, opts.id, ['System.Tags'], null, opts.project);
  return {
    id: opts.id,
    tags: splitTags(wi?.fields?.['System.Tags']),
    changed: true,
    added: plan.added,
    removed: plan.removed,
    ...(recovered ? { recovered: true } : {}),
  };
}

/**
 * D5（方案 §10-D5）：AssignedTo 匹配纯函数。
 * TFS 2018 字段形态 = "显示名 <WINNING\\账号>"；写入接受 unique name 与显示名两种形态（A20）。
 * 目标匹配其一即视为同人：整串等值 / 尖括号内 unique name 等值 / 尖括号外显示名等值（大小写不敏感）。
 */
export function assigneeMatches(current: string | null | undefined, target: string): boolean {
  if (!current || !target) return false;
  const norm = (s: string) => s.trim().toLowerCase();
  const cur = norm(current);
  const tgt = norm(target);
  if (cur === tgt) return true;
  const m = current.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (!m) return false;
  return norm(m[1]) === tgt || norm(m[2]) === tgt;
}

/**
 * workitem set-assignee：认领（→ service account）与回派（→ metadata tfs.assignee 记载的人类 owner）原语。
 * 幂等：当前经办人已匹配目标 → changed:false 零写入（A20：同值重写服务端不产生新 Rev，值比对即可判定）。
 */
export async function cmdWorkItemSetAssignee(opts: { id: number; to: string; project?: string }): Promise<unknown> {
  const client = new TfsClient();
  const current = await getWorkItemR(client, opts.id, ['System.AssignedTo'], null, opts.project);
  const previous: string | null = current?.fields?.['System.AssignedTo'] ?? null;
  if (assigneeMatches(previous, opts.to)) {
    return { id: opts.id, assignedTo: previous, changed: false };
  }
  const { recovered } = await confirmedTfsWrite(
    `工作项 ${opts.id} 改派 → ${opts.to}`,
    async () => { await patchWorkItem(client, opts.id, [{ op: 'add', path: '/fields/System.AssignedTo', value: opts.to }]); return true; },
    async () => {
      const wi = await getWorkItemR(client, opts.id, ['System.AssignedTo'], null, opts.project);
      return assigneeMatches(wi?.fields?.['System.AssignedTo'], opts.to) ? true : null;
    },
  );
  const wi = await getWorkItemR(client, opts.id, ['System.AssignedTo'], null, opts.project);
  return {
    id: opts.id,
    previousAssignedTo: previous,
    assignedTo: wi?.fields?.['System.AssignedTo'] ?? opts.to,
    changed: true,
    ...(recovered ? { recovered: true } : {}),
  };
}

/** 附件 URL 的 project 作用域段 → 集合级形态（`<collection>/<project-guid>/_apis/wit/attachments…`
 *  → `<collection>/_apis/wit/attachments…`）。非该形态返回 null。 */
function collectionScopedAttachmentUrl(url: string): string | null {
  const m = url.match(
    /^(https?:\/\/[^/]+(?:\/tfs\/[^/]+)?)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/_apis\/wit\/attachments(?:[/?].*)?)$/i,
  );
  return m ? `${m[1]}${m[2]}` : null;
}

/**
 * workitem download-attachment：下载附件到本地（--out 目录 + --name 文件名，缺省取 URL 末段）。
 * TFS 2018 附件按 gzip 存储但不声明 Content-Encoding：按 1f 8b magic 判定并解压（decompressed 回报）。
 * 文件名清洗：非法字符与控制字符替换为 '_'；同名覆盖幂等。
 */
export async function cmdWorkItemDownloadAttachment(opts: { url: string; out: string; name?: string }): Promise<unknown> {
  const client = new TfsClient();
  let res = await client.rawRequestBuffer(opts.url);
  // 2026-12-09 实证（TFS 272706/272707，MULT-42）：富文本内嵌图片的 URL 带 project GUID 段，
  // 复制工作项时原样保留，可能指向错误/已迁移项目 → 该形态 404，而同一 FileNameGUID
  // 在集合级端点（去掉 project 段）可正常下载。404 时降级重试一次集合级形态。
  if (res.statusCode === 404) {
    const collectionUrl = collectionScopedAttachmentUrl(opts.url);
    if (collectionUrl) {
      const retry = await client.rawRequestBuffer(collectionUrl);
      if (retry.statusCode === 200) res = retry;
    }
  }
  if (res.statusCode === 404) throw new FailError(`附件不存在或无权限: ${opts.url}`);
  if (res.statusCode !== 200) throw new UnknownError(`下载附件失败: HTTP ${res.statusCode}: ${opts.url}`);
  let buf = res.body;
  let decompressed = false;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = zlib.gunzipSync(buf);
    decompressed = true;
  }
  const rawName = opts.name || String(opts.url.split('/').pop());
  const name = rawName
    .replace(/[\\/<>:"|?*]/g, '_')
    .split('')
    .map((c) => (c.charCodeAt(0) < 32 ? '_' : c))
    .join('')
    .trim() || 'attachment';
  fs.mkdirSync(opts.out, { recursive: true });
  const filePath = path.join(opts.out, name);
  fs.writeFileSync(filePath, buf);
  return { path: filePath, name, size: buf.length, decompressed };
}

/**
 * workitem create：在 --parent 下创建子工作项（Hierarchy-Reverse 父子链接）。
 * 用于 delivery-flow materialize-tfs-tasks（历史方案 tfs-task-materialization-plan（未随仓保存） §4.1）。
 */
export async function cmdWorkItemCreate(opts: {
  type: string;
  title: string;
  parent: number;
  descriptionFile?: string;
  estimate?: number;
  project?: string;
}): Promise<unknown> {
  const client = new TfsClient();
  const project = opts.project || client.config.project;
  if (!project) throw new FailError('创建需要团队项目上下文（--project 或 TFS_PROJECT）');

  // 创建前只读核对父项：存在性 + 类型（本流程父项为需求/Bug）
  const parentWi = await getWorkItemR(client, opts.parent, null, 'All', project);
  if (!parentWi?.id) {
    throw new FailError(JSON.stringify({ created: false, reason: `父工作项 ${opts.parent} 不存在或不可读` }));
  }
  const parentType = parentWi.fields?.['System.WorkItemType'] ?? null;
  if (parentType && parentType !== '需求' && parentType !== 'Bug') {
    throw new FailError(
      JSON.stringify({ created: false, reason: `父工作项 ${opts.parent} 类型为 ${parentType}，不是'需求'/'Bug'，不在本流程父项范围内` }),
    );
  }

  const doc: any[] = [{ op: 'add', path: '/fields/System.Title', value: opts.title }];
  if (opts.descriptionFile) {
    const html = await toHtml(fs.readFileSync(opts.descriptionFile, 'utf-8'));
    doc.push({ op: 'add', path: '/fields/System.Description', value: html });
  }
  // 预估工时（历史方案 tfs-state-writeback-plan（未随仓保存） §4.7）：OriginalEstimate 与 RemainingWork 同写 N；
  // CompletedWork 创建时不写——在任务置"已解决"时由 set-state --complete-with-estimate 确定性落库 CW=OE（§4.3 裁定）。
  if (opts.estimate !== undefined) {
    doc.push({ op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.OriginalEstimate', value: opts.estimate });
    doc.push({ op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.RemainingWork', value: opts.estimate });
  }
  doc.push({
    op: 'add',
    path: '/relations/-',
    value: {
      rel: 'System.LinkTypes.Hierarchy-Reverse',
      url: `${client.config.serverUrl}/_apis/wit/workitems/${opts.parent}`,
    },
  });

  const url = `${client.config.serverUrl}/${encodeURIComponent(project)}/_apis/wit/workitems/$${encodeURIComponent(opts.type)}?api-version=4.1`;
  // M3.3：create 绝不自动重试（无法安全判重——认领是 writeback 既有职责）；
  // 瞬态失败仅补 [network] 分类与重跑提示，如实 UNKNOWN。
  const post = async (document: any[]) => {
    try {
      return await client.rawRequest(url, 'POST', JSON.stringify(document), { 'Content-Type': 'application/json-patch+json' });
    } catch (e) {
      if (!isTransientTfsError(e)) throw e;
      throw new UnknownError(`创建工作项失败（结果未知，勿盲目重建；认领是 writeback 既有职责，排查后重跑）: ${(e as Error).message} [network]`);
    }
  };

  let res = await post(doc);
  // 本实例任务类型有必填排期日期字段（实测：完成日期 FinishDate Required, InvalidEmpty）——
  // 与 set-state 同模式：解析必填日期字段补默认值重试一次（TFS 强制字段，非可选管理字段）。
  let autoFilled: string[] = [];
  if (res.statusCode === 400) {
    autoFilled = parseRequiredDateFields(res.body);
    if (autoFilled.length > 0) {
      for (const f of autoFilled) doc.push({ op: 'add', path: `/fields/${f}`, value: defaultDateForField(f) });
      res = await post(doc);
    }
  }
  if (res.statusCode !== 200) {
    throw new UnknownError(`创建工作项失败（结果未知，勿盲目重建）: HTTP ${res.statusCode}: ${res.body.slice(0, 500)}`);
  }
  const created = JSON.parse(res.body);
  return {
    id: created.id,
    type: opts.type,
    title: opts.title,
    parent: opts.parent,
    url: client.workItemWebUrl(created.id, project),
    ...(opts.estimate !== undefined ? { estimate: opts.estimate } : {}),
    ...(autoFilled.length > 0 ? { autoFilledFields: autoFilled } : {}),
  };
}

/**
 * D15（方案 §10-D15-次选）：文本字段整值写入原语。
 * 字段必须已存在于该工作项（缺失 → FailError field_not_found，Bug 无需求分析字段即走此路，
 * 由调用方回退评论）；内容按 UTF-8 原样写入（HTML 不转义）。
 * 幂等：现值等值 → changed:false。P4 实证该端点**无 ETag/条件写**（伪 If-Match 仍 200），
 * 故写入后立即回读；不一致 → UnknownError（[write-mismatch]，不自动重试，由上层决定重算）。
 */
export async function cmdWorkItemSetField(opts: {
  id: number;
  field: string;
  textFile: string;
  dryRun?: boolean;
  project?: string;
}): Promise<unknown> {
  const client = new TfsClient();
  const content = fs.readFileSync(opts.textFile, 'utf-8');
  const current = await getWorkItemR(client, opts.id, [opts.field], null, opts.project);
  if (!current?.id) throw new FailError(`工作项 ${opts.id} 不存在`);
  if (!current.fields || !(opts.field in current.fields)) {
    throw new FailError(JSON.stringify({ id: opts.id, field: opts.field, changed: false, reason: 'field_not_found' }));
  }
  const previous = current.fields[opts.field];
  if (typeof previous !== 'string') {
    throw new FailError(JSON.stringify({ id: opts.id, field: opts.field, changed: false, reason: 'field_not_text' }));
  }
  if (previous === content) {
    return { id: opts.id, field: opts.field, changed: false, chars: content.length };
  }
  if (opts.dryRun) {
    return {
      id: opts.id,
      field: opts.field,
      dryRun: true,
      changed: false,
      wouldChange: true,
      previousChars: previous.length,
      nextChars: content.length,
    };
  }
  const { recovered } = await confirmedTfsWrite(
    `工作项 ${opts.id} 字段 ${opts.field}`,
    async () => { await patchWorkItem(client, opts.id, [{ op: 'add', path: `/fields/${opts.field}`, value: content }]); return true; },
    async () => {
      const wi = await getWorkItemR(client, opts.id, [opts.field], null, opts.project);
      return wi?.fields?.[opts.field] === content ? true : null;
    },
  );
  const wi = await getWorkItemR(client, opts.id, [opts.field], null, opts.project);
  const now = wi?.fields?.[opts.field];
  if (now !== content) {
    throw new UnknownError(
      `[write-mismatch] 工作项 ${opts.id} 字段 ${opts.field} 写入后回读不一致（人工并发编辑或服务端改写）——不重试，交人工核对`,
    );
  }
  return {
    id: opts.id,
    field: opts.field,
    changed: true,
    previousChars: previous.length,
    chars: content.length,
    ...(recovered ? { recovered: true } : {}),
  };
}
