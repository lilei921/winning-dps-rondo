/**
 * pr create --repo <name|id> --source <branch> --target <branch> --title <t>
 *           [--description-file <f>] [--work-items <id,id>] [--project <p>]
 * pr get    --id <n> --repo <name|id> [--project <p>]
 * pr list   --repo <name|id> [--status active|completed|abandoned] [--source-branch <b>] [--top <n>] [--project <p>]
 *
 * 纪律：已存在同 source→target 的 active PR 时如实返回 { created:false, existing }，不擅自复用（判定权交调用方）。
 * status 原样透传（小写），终态判定是 pr-status-sync 的职责。
 */

import * as fs from 'node:fs';
import { TfsClient, FailError, UnknownError } from '../client.js';
import { isTransientTfsError, withTransientRetry } from '../retry.js';
import { confirmedTfsWrite, getWorkItemR } from './workitem.js';

function normalizeRef(branch: string): string {
  return branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
}

function shortRef(ref?: string): string | null {
  return ref ? ref.replace(/^refs\/heads\//, '') : null;
}

// SDK 反序列化在 TFS 2018 下常给出数字枚举，映射回契约文本（小写）
const PR_STATUS: Record<string, string> = { '1': 'active', '2': 'abandoned', '3': 'completed' };
const MERGE_STATUS: Record<string, string> = { '1': 'queued', '2': 'conflicts', '3': 'succeeded', '4': 'rejected', '5': 'failure' };

function prShape(client: TfsClient, pr: any, repoName: string, project?: string): Record<string, unknown> {
  const webUrl =
    pr._links?.web?.href ||
    `${client.config.serverUrl}/${encodeURIComponent(project || '')}/_git/${encodeURIComponent(repoName)}/pullrequest/${pr.pullRequestId}?_a=overview`;
  const statusRaw = String(pr.status ?? '');
  const mergeRaw = pr.mergeStatus != null ? String(pr.mergeStatus) : null;
  return {
    id: pr.pullRequestId,
    title: pr.title,
    status: PR_STATUS[statusRaw] || statusRaw.toLowerCase(),
    mergeStatus: mergeRaw != null ? MERGE_STATUS[mergeRaw] || mergeRaw.toLowerCase() : null,
    mergeCommitId: pr.lastMergeCommit?.commitId || null,
    sourceCommitId: pr.lastMergeSourceCommit?.commitId || null,
    sourceBranch: shortRef(pr.sourceRefName),
    targetBranch: shortRef(pr.targetRefName),
    createdBy: pr.createdBy?.displayName || null,
    creationDate: pr.creationDate || null,
    url: webUrl,
  };
}

async function resolveRepo(client: TfsClient, nameOrId: string, project?: string): Promise<any> {
  const proj = project || client.config.project;
  try {
    return await withTransientRetry(
      async () => (await client.getGitApi()).getRepository(nameOrId, proj),
      { onBeforeRetry: () => client.rebuildTransport(), what: `读取仓库 ${nameOrId}` },
    );
  } catch {
    const repos: any[] = await withTransientRetry(
      async () => (await client.getGitApi()).getRepositories(proj),
      { onBeforeRetry: () => client.rebuildTransport(), what: '列出仓库' },
    );
    const repo = repos.find((r) => String(r.name).toLowerCase() === nameOrId.toLowerCase());
    if (!repo) throw new FailError(JSON.stringify({ found: false, repo: nameOrId, reason: 'repo_not_found' }));
    return repo;
  }
}

/** 按 source→target 查 active PR（创建前查重与瞬态认领共用；M3.3 读路径瞬态重试）。 */
async function findActivePrs(client: TfsClient, repoId: string, sourceRef: string, targetRef: string, proj?: string): Promise<any[]> {
  const existing: any[] = await withTransientRetry(
    async () => (await client.getGitApi()).getPullRequests(
      repoId,
      { status: 1 /* active */, sourceRefName: sourceRef, targetRefName: targetRef },
      proj,
    ),
    { onBeforeRetry: () => client.rebuildTransport(), what: '查询 active PR' },
  );
  return Array.isArray(existing) ? existing : [];
}

export interface PrCreateIdentity {
  repoId: string;
  sourceRef: string;
  targetRef: string;
  title: string;
}

export interface PrReadbackCandidate {
  pullRequestId?: number;
  id?: number;
  sourceRefName?: string;
  targetRefName?: string;
  sourceBranch?: string;
  targetBranch?: string;
  title?: string;
  url?: string;
}

export type PrCreateReadback<T = PrReadbackCandidate> =
  | { status: 'matched'; pr: T }
  | { status: 'absent' }
  | { status: 'conflict'; reason: string };

function candidateRef(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? normalizeRef(raw.trim()) : null;
}

/**
 * DL-02 PR 创建回读身份判定（纯函数）：repo 作用域由查询保证，本地再按
 * source + target + title 精确匹配；同 source→target 但 title 不符/多个匹配 = 冲突。
 */
export function classifyPrCreateReadback<T extends PrReadbackCandidate>(
  identity: PrCreateIdentity,
  candidates: T[] | null | undefined,
): PrCreateReadback<T> {
  const list = Array.isArray(candidates) ? candidates : [];
  const sourceRef = normalizeRef(identity.sourceRef);
  const targetRef = normalizeRef(identity.targetRef);
  const sameRefs = list.filter((pr) =>
    candidateRef(pr.sourceRefName ?? pr.sourceBranch) === sourceRef &&
    candidateRef(pr.targetRefName ?? pr.targetBranch) === targetRef);
  if (sameRefs.length === 0) return { status: 'absent' };
  const titleMatches = sameRefs.filter((pr) => pr.title === identity.title);
  if (titleMatches.length === 0) {
    const ids = sameRefs.map((pr) => `#${String(pr.pullRequestId ?? pr.id ?? '?')}(${JSON.stringify(pr.title ?? '')})`).join(', ');
    return {
      status: 'conflict',
      reason: `repo ${identity.repoId} 同 source→target 的 active PR 存在但 title 不匹配（期望 ${JSON.stringify(identity.title)}，实际 ${ids}）`,
    };
  }
  if (titleMatches.length > 1) {
    const ids = titleMatches.map((pr) => `#${String(pr.pullRequestId ?? pr.id ?? '?')}`).join(', ');
    return {
      status: 'conflict',
      reason: `repo ${identity.repoId} 存在多个同 source→target+title 的 active PR（${ids}），无法唯一认领`,
    };
  }
  return { status: 'matched', pr: titleMatches[0] };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * DL-02 PR 创建统一恢复：响应瞬态丢失 → 按身份回读；已生效复用，确认无 PR 才重试一次，
 * 冲突/回读失败/重试后仍不确定 → [write-unconfirmed] UNKNOWN（不盲目创建）。
 * create/readback/rebuild 注入便于本地测试；happy path 恰好一次写、零回读。
 */
export async function confirmPrCreate(deps: {
  identity: PrCreateIdentity;
  create: () => Promise<any>;
  readback: () => Promise<PrReadbackCandidate[] | null | undefined>;
  rebuild: () => void;
  log?: (message: string) => void;
}): Promise<{ pr: any; recovered: boolean }> {
  const log = deps.log ?? ((message: string) => console.error(message));
  const readbackOutcome = async (stage: string, writeErr: unknown): Promise<PrCreateReadback<any>> => {
    let active: PrReadbackCandidate[] | null | undefined;
    try {
      active = await deps.readback();
    } catch (readErr) {
      throw new UnknownError(
        `创建 PR 结果不可确认 [write-unconfirmed]: ${stage}回读 active PR 失败 ${errorText(readErr)}；` +
        `原写错误 ${errorText(writeErr)}——交人工核对，禁止盲目重建`,
      );
    }
    const outcome = classifyPrCreateReadback<any>(deps.identity, active);
    if (outcome.status === 'conflict') {
      throw new UnknownError(
        `创建 PR 结果不可确认 [write-unconfirmed]: ${outcome.reason}；原写错误 ${errorText(writeErr)}——交人工核对，禁止盲目重建`,
      );
    }
    return outcome;
  };

  try {
    return { pr: await deps.create(), recovered: false };
  } catch (first) {
    if (!isTransientTfsError(first)) throw first;
    deps.rebuild();
    const firstRead = await readbackOutcome('首次', first);
    if (firstRead.status === 'matched') {
      log(`[rondo] 创建 PR 响应丢失，但回读认领已落库 PR #${firstRead.pr.pullRequestId}（断连恢复，不重复创建）`);
      return { pr: firstRead.pr, recovered: true };
    }
    try {
      return { pr: await deps.create(), recovered: false };
    } catch (second) {
      if (!isTransientTfsError(second)) throw second;
      deps.rebuild();
      const secondRead = await readbackOutcome('重试后', second);
      if (secondRead.status === 'matched') {
        log(`[rondo] 创建 PR 重试后回读认领已落库 PR #${secondRead.pr.pullRequestId}（不重复创建）`);
        return { pr: secondRead.pr, recovered: true };
      }
      throw new UnknownError(
        `创建 PR 重试后仍不可确认 [write-unconfirmed]: 回读无同 repo/source/target/title 的 active PR；` +
        `首次错误 ${errorText(first)}；重试错误 ${errorText(second)}——交人工核对`,
      );
    }
  }
}

/** PR 工作项 ArtifactLink 回读比较（编码/大小写差异容忍）。 */
export function samePrArtifactUrl(actual: string, expected: string): boolean {
  const canonical = (value: string): string => {
    try { return decodeURIComponent(value).toLowerCase(); }
    catch { return value.toLowerCase(); }
  };
  return canonical(actual) === canonical(expected);
}

export async function cmdPrCreate(opts: {
  repo: string;
  source: string;
  target: string;
  title: string;
  descriptionFile?: string;
  workItems?: number[];
  project?: string;
}): Promise<unknown> {
  const client = new TfsClient();
  const proj = opts.project || client.config.project;
  const repo = await resolveRepo(client, opts.repo, proj);

  // 重复创建检查：同 repo/source/target/title 已有 active PR → 如实返回 existing；身份不符 → UNKNOWN
  const sourceRef = normalizeRef(opts.source);
  const targetRef = normalizeRef(opts.target);
  const identity: PrCreateIdentity = { repoId: String(repo.id), sourceRef, targetRef, title: opts.title };
  const preExisting = classifyPrCreateReadback(identity, await findActivePrs(client, repo.id, sourceRef, targetRef, proj));
  if (preExisting.status === 'matched') {
    return { created: false, existing: prShape(client, preExisting.pr, repo.name, proj) };
  }
  if (preExisting.status === 'conflict') {
    throw new UnknownError(`创建 PR 前查重冲突 [pr-identity-conflict]: ${preExisting.reason}——不擅自复用或重建，交人工核对`);
  }

  const description = opts.descriptionFile ? fs.readFileSync(opts.descriptionFile, 'utf-8') : '';
  const createOnce = async (): Promise<any> =>
    (await client.getGitApi()).createPullRequest(
      { sourceRefName: sourceRef, targetRefName: targetRef, title: opts.title, description },
      repo.id,
      proj
    );
  // DL-02：POST 不自动重试；瞬态失败按 repo+source+target+title 回读——
  // 已生效 → 复用（不重建）；确认无 PR → 允许一次有界重试；不可确认/冲突 → UNKNOWN 人工核对。
  const { pr, recovered } = await confirmPrCreate({
    identity,
    create: createOnce,
    readback: () => findActivePrs(client, repo.id, sourceRef, targetRef, proj),
    rebuild: () => client.rebuildTransport(),
  });

  // 关联工作项：实测（2026-10-14）本实例 PR 侧 workitems 端点 404（tfs-mcp 未验证、吞错未暴露），
  // 改走工作项侧 ArtifactLink：PATCH workitem 加 vstfs:///Git/PullRequestId/{projGuid}%2F{repoGuid}%2F{prId}
  const linked: number[] = [];
  const linkFailures: number[] = [];
  if (opts.workItems && opts.workItems.length > 0) {
    const projObj = await withTransientRetry(
      async () => (await client.getCoreApi()).getProject(proj),
      { onBeforeRetry: () => client.rebuildTransport(), what: `读取项目 ${proj}` },
    );
    const artifactUrl = `vstfs:///Git/PullRequestId/${projObj.id}%2F${repo.id}%2F${pr.pullRequestId}`;
    for (const wid of opts.workItems) {
      const url = `${client.config.serverUrl}/_apis/wit/workitems/${wid}?api-version=4.1`;
      try {
        // DL-02：工作项关系写失败后回读 relations；已生效恢复，未生效有界重试一次，仍不可确认 UNKNOWN。
        const { recovered: linkRecovered } = await confirmedTfsWrite(
          `PR #${pr.pullRequestId} 关联工作项 ${wid}`,
          async () => {
            const res = await client.rawRequest(
              url,
              'PATCH',
              JSON.stringify([
                { op: 'add', path: '/relations/-', value: { rel: 'ArtifactLink', url: artifactUrl, attributes: { name: 'Pull Request' } } },
              ]),
              { 'Content-Type': 'application/json-patch+json' }
            );
            if (res.statusCode >= 200 && res.statusCode < 300) return true;
            throw new FailError(`PR #${pr.pullRequestId} 关联工作项 ${wid} 失败: HTTP ${res.statusCode}: ${res.body.slice(0, 300)}`);
          },
          async () => {
            const wi = await getWorkItemR(client, wid, null, 'All', proj);
            const relations = Array.isArray(wi?.relations) ? wi.relations : [];
            return relations.some((rel: any) =>
              rel?.rel === 'ArtifactLink' && typeof rel?.url === 'string' && samePrArtifactUrl(rel.url, artifactUrl)) ? true : null;
          },
        );
        linked.push(wid);
        if (linkRecovered) {
          console.error(`[rondo] PR #${pr.pullRequestId} 关联工作项 ${wid} 响应丢失但回读确认已生效（不重复写入）`);
        }
      } catch (exc) {
        if (exc instanceof UnknownError && exc.message.includes('[write-unconfirmed]')) throw exc;
        linkFailures.push(wid);
      }
    }
  }

  const out = prShape(client, pr, repo.name, proj);
  out.workItems = linked;
  if (linkFailures.length > 0) out.workItemLinkFailures = linkFailures;
  return { created: true, pr: out, ...(recovered ? { recovered: true } : {}) };
}

export async function cmdPrGet(opts: { id: number; repo: string; project?: string }): Promise<unknown> {
  const client = new TfsClient();
  const proj = opts.project || client.config.project;
  const repo = await resolveRepo(client, opts.repo, proj);

  const pr = await withTransientRetry(
    async () => (await client.getGitApi()).getPullRequest(repo.id, opts.id, proj),
    { onBeforeRetry: () => client.rebuildTransport(), what: `读取 PR #${opts.id}` },
  );
  if (!pr) throw new FailError(JSON.stringify({ found: false, pr: opts.id }));
  return prShape(client, pr, repo.name, proj);
}

export async function cmdPrList(opts: {
  repo: string;
  status?: string;
  sourceBranch?: string;
  top?: number;
  project?: string;
}): Promise<unknown> {
  const client = new TfsClient();
  const proj = opts.project || client.config.project;
  const repo = await resolveRepo(client, opts.repo, proj);

  const statusMap: Record<string, number> = { active: 1, completed: 3, abandoned: 2 };
  const criteria: any = {};
  if (opts.status) {
    const code = statusMap[opts.status.toLowerCase()];
    if (!code) throw new FailError(`不支持的 status 过滤值: ${opts.status}（支持 active|completed|abandoned）`);
    criteria.status = code;
  }
  if (opts.sourceBranch) criteria.sourceRefName = normalizeRef(opts.sourceBranch);

  const prs: any[] = await withTransientRetry(
    async () => (await client.getGitApi()).getPullRequests(repo.id, criteria, proj, undefined, undefined, opts.top || 20),
    { onBeforeRetry: () => client.rebuildTransport(), what: '列出 PR' },
  );
  return (prs || []).map((pr) => prShape(client, pr, repo.name, proj));
}
