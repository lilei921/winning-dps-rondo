// 默认仅预览。复盘与发布均需人工直接提及，公开发布还需完整生成指令。
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { ReplayError, check, identity, location, ordered, render, snapshot, summary } from './public-replay.mjs';
import { REVIEWER, WEB, publish } from './publish.mjs';

export function taskEnv(source) {
  const env = { ...source };
  if (!env.MULTICA_TASK_ENV_FILE) return env;
  const record = JSON.parse(readFileSync(env.MULTICA_TASK_ENV_FILE, 'utf8').replace(/^\uFEFF/, ''));
  const src = record.env;
  check(record.active === true && identity(src?.MULTICA_TASK_ID), 'Task 环境已经失效');
  for (const key of ['MULTICA_TASK_ID', 'MULTICA_WORKSPACE_ID', 'MULTICA_AGENT_ID', 'MULTICA_SERVER_URL']) {
    check(!env[key] || !src[key] || env[key] === src[key], 'Task 身份与运行环境冲突');
  }
  for (const key of ['MULTICA_TASK_ID', 'MULTICA_TOKEN', 'MULTICA_TASK_SLOT', 'MULTICA_TASK_CONFIG_ROOT']) {
    if (!env[key] && src[key] != null) env[key] = String(src[key]);
  }
  return env;
}

export class Client {
  constructor(env, workspace = env.MULTICA_WORKSPACE_ID) {
    this.env = env;
    this.workspace = identity(workspace);
  }

  cli(...args) {
    const cmd = ['--workspace-id', this.workspace];
    if (this.env.MULTICA_SERVER_URL) cmd.push('--server-url', this.env.MULTICA_SERVER_URL);
    const result = spawnSync(this.env.MULTICA_CLI_PATH || 'multica', [...cmd, ...args, '--output', 'json'],
      { env: this.env, encoding: 'utf8', timeout: 90_000, maxBuffer: 128 * 1024 * 1024, windowsHide: true });
    check(!result.error && result.status === 0, `Multica ${args[0]} ${args[1]} 请求失败`);
    return JSON.parse(result.stdout);
  }

  runs(issue) {
    const rows = this.cli('issue', 'runs', issue);
    check(Array.isArray(rows), 'Run 列表无效');
    const seen = new Set();
    for (const run of rows) {
      check(run.workspace_id === this.workspace && run.issue_id === issue && !seen.has(identity(run.id)),
        'Run 归属异常或重复');
      seen.add(run.id);
    }
    return rows;
  }

  messages(run) {
    const rows = ordered(this.cli('issue', 'run-messages', run.id), run);
    // 仅从第一个缺口补读一次，残余缺口由投影层报告。
    const gap = rows.findIndex((row, i) => row.seq !== i + 1);
    if (gap < 0) return rows;
    const extra = this.cli('issue', 'run-messages', run.id, '--since', String(gap));
    check(Array.isArray(extra), '补读消息格式无效');
    return rows.concat(extra);
  }
}

function authorize(client, issue, runs, publishing) {
  const agent = identity(client.env.MULTICA_AGENT_ID);
  const task = identity(client.env.MULTICA_TASK_ID);
  const actor = client.cli('agent', 'get', agent);
  check(actor.id === agent && actor.workspace_id === client.workspace && actor.name === REVIEWER,
    '当前执行者不是本工作区的 Rondo Reviewer');
  const current = runs.find(r => r.id === task);
  check(current?.agent_id === agent && current.status === 'running' && current.kind === 'comment' &&
    current.attribution?.source === 'direct_human', '仅允许运行中的人工评论触发任务');
  const parent = identity(current.trigger_comment_id);
  const thread = client.cli('issue', 'comment', 'list', issue, '--thread', parent, '--full');
  const matches = thread.filter(c => c.id === parent);
  const comment = matches[0];
  check(matches.length === 1 && comment.issue_id === issue && comment.author_type === 'member' && !comment.source_task_id,
    '触发评论不属于当前 Issue 的人工成员');
  const mention = `[@${REVIEWER}](mention://agent/${agent})`;
  const content = comment.content.trim();
  check(content.includes(mention), '请由成员直接提及 Rondo Reviewer');
  if (publishing) {
    const command = /^(?:重新)?生成(?:当前(?:任务|Issue)的?)?(?:执行)?回放(?:记录)?[。！!]?$/;
    check(content.startsWith(mention) && command.test(content.slice(mention.length).trim()), '公开发布仅接受标准生成指令');
  }
  return parent;
}

export function execute(client, issue, { review = false, publish: publishing = false, out } = {}) {
  identity(issue);
  if (publishing || review) {
    check(out === undefined && !(publishing && review), '复盘、发布与本地输出不能混用');
    check(client.env.MULTICA_TOKEN && client.env.MULTICA_SERVER_URL, '缺少平台 Task 认证环境');
  }
  const detail = client.cli('issue', 'get', issue);
  check(detail.workspace_id === client.workspace && detail.id === issue, 'Issue 不属于当前工作区');
  const rows = client.runs(issue);
  const parent = publishing || review ? authorize(client, issue, rows, publishing) : null;
  const agent = client.env.MULTICA_AGENT_ID;
  const business = r => !agent || r.agent_id !== agent;
  const versions = list => new Map(list.filter(business).map(r => [r.id, [r.status, r.completed_at]]));
  const data = snapshot(rows.filter(business), run => client.messages(run), review);
  if (review) return { ...data, published: false };

  const folder = location(client.workspace, issue);
  const { runs, ...stats } = data;
  const report = { ...stats, published: false, folder };
  if (!publishing) {
    if (out !== undefined) {
      mkdirSync(dirname(out), { recursive: true });
      mkdirSync(out);
      for (const [name, text] of Object.entries(render(data))) writeFileSync(join(out, name), text, { flag: 'wx' });
    }
    return report;
  }

  const { sha, changed } = publish(folder, render(data), () => {
    const latest = client.runs(issue);
    check(authorize(client, issue, latest, true) === parent, '触发评论变化，停止发布');
    check(isDeepStrictEqual(versions(latest), versions(rows)), '采集期间任务状态已变化，请重试');
  });
  const link = `${WEB}/blob/${sha}/${folder}`;
  const receipt = `脱敏回放已核验。${summary(data)}\n\n` +
    `[回放](${link}/replay.md) · [时间线](${link}/timeline.md) · ` +
    `[记录](${link}/issue-replay.json) · [提交](${WEB}/commit/${sha})`;
  Object.assign(report, { published: true, changed, commit: sha, replay_url: link + '/replay.md', replied: false });
  try {
    const comment = client.cli('issue', 'comment', 'add', issue, '--parent', parent,
      '--idempotency-key', `replay-${parent}-${sha}`, '--content', receipt);
    report.replied = comment.issue_id === issue && comment.parent_id === parent;
  } catch {
    // 远端提交已确认，评论失败单独以退出码 3 报告。
  }
  return report;
}

const usage = 'node issue-replay.mjs <Issue-UUID> [--workspace-id <Workspace-UUID>] [--review | --publish | --out <新目录>]';

export function main(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      'workspace-id': { type: 'string' }, review: { type: 'boolean' }, publish: { type: 'boolean' },
      out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
  } catch {
    console.error(usage);
    return 2;
  }
  const { positionals, values } = parsed;
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (positionals.length !== 1 || [values.review, values.publish, values.out].filter(v => v !== undefined).length > 1) {
    console.error(usage);
    return 2;
  }
  try {
    const managed = values.publish || values.review;
    check(!managed || values['workspace-id'] === undefined, '复盘或发布时不能指定工作区');
    const client = new Client(managed ? taskEnv(process.env) : process.env, values['workspace-id']);
    const result = execute(client, positionals[0], values);
    console.log(JSON.stringify(result));
    if (result.published && !result.replied) return 3;
    return result.coverage === 'partial' ? 2 : 0;
  } catch (error) {
    console.error(error instanceof ReplayError ? error.message : '运行环境、平台数据或读写操作异常，请核查后重试');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
