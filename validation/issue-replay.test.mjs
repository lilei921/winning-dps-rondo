// 平台请求由 Fixture 模拟。Git 发布只允许访问测试专用的本地裸仓库。
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, execute, main, taskEnv } from '../skills/issue-replay/scripts/issue-replay.mjs';
import { location, render, ReplayError, snapshot } from '../skills/issue-replay/scripts/public-replay.mjs';
import { publish } from '../skills/issue-replay/scripts/publish.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const uid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const [ws, issue, agent, task, parent, run] = [1, 2, 3, 4, 5, 6].map(uid);
const secret = 'private-patient-张某-13800138000-token';
const mention = `[@Rondo Reviewer](mention://agent/${agent})`;
const command = mention + ' 生成当前任务的执行回放';
const review = mention + ' 复盘本次任务的执行过程，给出改进建议';
const files = ['issue-replay.json', 'replay.md', 'timeline.md'];
const message = (seq, type, extra = {}) => ({
  issue_id: issue, task_id: run, seq, type, created_at: '2026-07-10T09:00:01Z', ...extra,
});

class Fixture extends Client {
  constructor() {
    super({ MULTICA_AGENT_ID: agent, MULTICA_TASK_ID: task, MULTICA_TOKEN: secret,
      MULTICA_SERVER_URL: 'https://internal.invalid', MULTICA_WORKSPACE_ID: ws });
    this.current = { id: task, issue_id: issue, workspace_id: ws, agent_id: agent, status: 'running',
      kind: 'comment', trigger_comment_id: parent, attribution: { source: 'direct_human' } };
    this.run = { id: run, issue_id: issue, workspace_id: ws, agent_id: uid(8), runtime_id: uid(9),
      status: 'completed', started_at: '2026-07-10T09:00:00Z', completed_at: '2026-07-10T09:00:03Z',
      work_dir: secret, result: { session_id: secret, output: secret } };
    this.comment = { id: parent, issue_id: issue, content: command, author_type: 'member' };
    this.rows = [
      message(1, 'thinking', { content: secret }),
      message(2, 'tool_use', { call_id: secret, tool: secret, input: { password: secret } }),
      message(3, 'tool_result', { call_id: secret, output: secret, output_truncated: false }),
      message(4, 'text', { content: `Bearer ${secret} https://10.1.2.3/${secret}` }),
    ];
    this.posts = [];
  }

  cli(...args) {
    switch (args.slice(0, 2).join(' ')) {
      case 'agent get': return { id: agent, workspace_id: ws, name: 'Rondo Reviewer', env: secret };
      case 'issue get': return { id: issue, workspace_id: ws, title: secret };
      case 'issue runs': return [this.current, { ...this.current, id: uid(7), status: 'completed' }, this.run];
      case 'issue run-messages':
        assert.equal(args[2], run);
        return this.rows;
      case 'issue comment':
        if (args[2] === 'list') return [this.comment];
        assert.equal(args[2], 'add');
        if (this.failReply) throw new Error(secret);
        this.posts.push(args);
        return { issue_id: issue, parent_id: parent };
      default: assert.fail('非预期平台调用');
    }
  }
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'replay test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function localGit(t) {
  const repo = temporary(t);
  const url = pathToFileURL(repo).href;
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '--bare', '--initial-branch=main');
  const target = 'https://github.com/lilei921/winning-dps-rondo.git';
  t.mock.method(childProcess, 'spawnSync', (bin, args, options) => {
    assert.equal(bin, 'git');
    assert.ok(!Object.keys(options.env).some(key => /^MULTICA_/i.test(key)));
    const result = spawnSync(bin, args.map(x => x === target ? url : x),
      { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } });
    if (args.includes('get-url') && result.stdout.trim() === url) result.stdout = target;
    return result;
  });
  return git;
}

function assertPrivate(text) {
  for (const val of [secret, issue, ws, agent, run, '10.1.2.3', 'thinking', 'Bearer', 'password']) {
    assert.ok(!text.includes(val));
  }
}

test('受管角色、Skill 与独立触发配置', () => {
  const config = JSON.parse(readFileSync(join(root, 'workspace-config/provisioning.json')));
  const agents = config.agents.filter(a => a.name === 'Rondo Reviewer');
  assert.equal(agents.length, 1);
  const [a] = agents;
  assert.equal(a.dir, 'rondo-reviewer');
  assert.equal(a.previous_name, 'Issue Replay Agent');
  assert.ok(!config.agents.some(other => other.name === a.previous_name));
  assert.deepEqual(a.skills, ['issue-replay']);
  assert.equal(a.tfs_env, false);
  assert.equal(config.managed_skills.filter(s => s === 'issue-replay').length, 1);
  assert.ok(!config.squad.members.some(m => m.name === a.name));
  assert.ok(!config.autopilots.some(ap => ap.agent === a.name));
  for (const name of ['description.md', 'instructions.md', 'README.md']) {
    assert.ok(existsSync(join(root, 'agents', a.dir, name)));
  }
  assert.match(readFileSync(join(root, 'skills/issue-replay/SKILL.md'), 'utf8'), /^name: issue-replay$/m);
});

test('只读复盘保留错误和缺口，不发评论、不调用 Git、不授权发布', t => {
  t.mock.method(childProcess, 'spawnSync', () => assert.fail('复盘不应执行 Git'));
  const c = new Fixture();
  c.comment.content = review;
  Object.assign(c.rows[2], { is_error: true, output_truncated: true });
  const data = execute(c, issue, { review: true });
  assert.throws(() => execute(c, issue, { publish: true }), /标准生成指令/);
  assert.equal(data.published, false);
  assert.equal(c.posts.length, 0);
  assert.equal(data.coverage, 'partial');
  assert.equal(data.run_count, 1);
  const [r] = data.runs;
  assert.equal(r.start_offset_ms, 0);
  assert.equal(r.duration_ms, 3000);
  assert.equal(r.events[1].call_seq, 2);
  assert.equal(r.events[1].error, true);
  assertPrivate(JSON.stringify(data));
});

test('拒绝复盘模式混用、缺少 Task 凭据、错误提及和委派', () => {
  const c = new Fixture();
  c.messages = () => assert.fail('未授权不得读取消息');
  for (const options of [{ publish: true }, { out: 'preview' }]) {
    assert.throws(() => execute(c, issue, { review: true, ...options }), ReplayError);
  }
  for (const content of ['@Rondo Reviewer 复盘', review.replace(agent, uid(91))]) {
    c.comment.content = content;
    assert.throws(() => execute(c, issue, { review: true }), ReplayError);
  }
  c.comment.content = review;
  c.current.attribution.source = 'delegation';
  assert.throws(() => execute(c, issue, { review: true }), ReplayError);
  c.env.MULTICA_TOKEN = '';
  c.cli = () => assert.fail('缺凭据不得调用平台');
  assert.throws(() => execute(c, issue, { review: true }), ReplayError);
});

test('预览脱敏、只写新目录', t => {
  const c = new Fixture();
  const out = join(temporary(t), '子目录', 'preview');
  const data = execute(c, issue, { out });
  assert.equal(data.published, false);
  assert.equal(data.coverage, 'complete');
  assert.equal(data.run_count, 1);
  assert.equal(data.paired, 1);
  assert.equal(c.posts.length, 0);
  assert.deepEqual(readdirSync(out).sort(), files);
  const raw = JSON.stringify(data) + files.map(name => readFileSync(join(out, name), 'utf8')).join('');
  assertPrivate(raw);
  assert.match(raw, /其他工具/);
  assert.match(raw, /"call_seq": 2/);
  assert.throws(() => execute(c, issue, { out }), { code: 'EEXIST' });
});

test('运行中、缺号、结果截断与配对异常', () => {
  const c = new Fixture();
  c.run.status = 'running';
  Object.assign(c.rows[2], { seq: 5, output_truncated: true });
  c.rows.pop();
  assert.deepEqual(execute(c, issue).gaps, { 序号缺失: 2, 结果截断: 1, 运行未结束或状态未知: 1 });
  c.run.status = 'cancelled';
  c.rows.pop();
  assert.deepEqual(execute(c, issue).gaps, { 缺少结果: 1 });
  c.rows.push(message(3, 'tool_result', { call_id: 'other' }), message(4, 'unknown'));
  assert.deepEqual(execute(c, issue).gaps, { 结果无法配对: 1, 未支持事件: 1, 缺少结果: 1 });
});

test('跨 Runtime 对齐及并发调用按 ID 配对', () => {
  const c = new Fixture();
  const second = { ...c.run, id: uid(70), agent_id: uid(71), runtime_id: uid(72), status: 'cancelled',
    started_at: '2026-07-10T17:00:01+08:00', result: null };
  const read = r => r === c.run ? c.rows : [
    message(1, 'tool_use', { tool: 'Bash', call_id: 'a', input: { command: 'git diff ' + secret } }),
    message(2, 'tool_use', { tool: 'exec_command', call_id: 'b', input: { cmd: 'pytest ' + secret } }),
    message(3, 'tool_result', { call_id: 'b', output: secret, is_error: true }),
    message(4, 'tool_result', { call_id: 'a', output: secret }),
  ].reverse().map(m => ({ ...m, task_id: r.id }));
  const data = snapshot([second, c.run], read);
  assert.deepEqual([data.agent_count, data.runtime_count, data.paired], [2, 2, 3]);
  assert.ok(!('start_offset_ms' in data.runs[0]));
  const analysis = snapshot([second, c.run], read, true);
  assert.deepEqual(analysis.runs.map(r => r.start_offset_ms), [0, 1000]);
  assert.ok(!JSON.stringify(analysis).includes('2026-07-10'));
  const events = data.runs[1].events;
  assert.deepEqual(events.map(e => e.category), ['版本检查', '测试', '测试', '版本检查']);
  assert.deepEqual(events.slice(2).map(e => e.call_seq), [2, 1]);
  assertPrivate(JSON.stringify(render(data)));
});

test('从首个缺号补读一次并去重', () => {
  const c = new Fixture();
  const calls = [];
  c.cli = (...args) => {
    calls.push(args);
    return calls.length === 1 ? c.rows.slice(1) : c.rows;
  };
  const data = snapshot([c.run], r => c.messages(r));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['issue', 'run-messages', run, '--since', '0']);
  assert.equal(data.coverage, 'complete');
  assert.equal(data.tool_calls, 1);
});

test('空事件、消息归属错误、序号冲突与工作区不符时停止', () => {
  const c = new Fixture();
  for (const rows of [[], [message(1, 'thinking')], [message(1, 'text'), message(1, 'tool_use')],
    [message(0, 'text')], [message(1, 'text', { task_id: uid(999) })]]) {
    c.rows = rows;
    assert.throws(() => execute(c, issue), ReplayError);
  }
  c.run.workspace_id = uid(99);
  assert.throws(() => execute(c, issue), /Run 归属/);
});

test('拒绝否定、引用、纯文本提及、错误身份及非人工触发', () => {
  const changes = [{ content: command + '，不要推送' }, { content: command.replace(agent, uid(92)) },
    { content: '@Rondo Reviewer 生成回放' }, { content: command.replace('Rondo Reviewer', 'Issue Replay Agent') },
    { content: '请分析：' + command }, { author_type: 'agent' }, { id: uid(83) }, { source_task_id: task }];
  const triggers = [{ kind: 'direct' }, { status: 'completed' }, { agent_id: uid(93) }, { attribution: { source: 'delegation' } }];
  for (const [key, patches] of [['comment', changes], ['current', triggers]]) {
    for (const patch of patches) {
      const c = new Fixture();
      Object.assign(c[key], patch);
      c.messages = () => assert.fail('未授权不得采集');
      assert.throws(() => execute(c, issue, { publish: true }), ReplayError);
      assert.equal(c.posts.length, 0);
    }
  }
});

test('首次发布、远端回读、复用相同提交及回执失败', t => {
  const git = localGit(t);
  const c = new Fixture();
  const send = () => execute(c, issue, { publish: true });
  const first = send();
  assert.ok(first.changed && first.replied);
  assert.equal(git('branch', '--format=%(refname)'), 'refs/heads/replay');
  assert.equal(git('rev-parse', 'replay'), first.commit);
  assert.equal(git('log', '-1', '--format=%an', 'replay'), 'Rondo Reviewer');
  assert.equal(git('rev-list', '--count', 'replay'), '1');
  const paths = files.map(name => first.folder + '/' + name);
  assert.deepEqual(git('ls-tree', '-r', '--name-only', 'replay').split(/\r?\n/), paths);
  for (const path of paths) assertPrivate(git('show', 'replay:' + path));
  assertPrivate(git('log', 'replay', '--format=fuller'));
  const [post] = c.posts;
  assert.equal(post[post.indexOf('--parent') + 1], parent);
  assert.ok(post.at(-1).includes(first.commit) && !post.join().includes(secret));
  const repeat = send();
  assert.equal(repeat.changed, false);
  assert.equal(repeat.commit, first.commit);
  assert.equal(post.at(-3), c.posts.at(-1).at(-3));
  c.failReply = true;
  c.rows[2].output_truncated = true;
  const updated = send();
  assert.ok(updated.published && !updated.replied);
  assert.equal(updated.coverage, 'partial');
  assert.equal(git('rev-list', '--count', 'replay'), '2');
});

test('限制发布范围并在写入前复核授权', t => {
  const git = localGit(t);
  const c = new Fixture();
  const data = render(snapshot([c.run], () => c.rows));
  const folder = location(ws, issue);
  for (const path of ['../main', folder + '/../another']) {
    assert.throws(() => publish(path, data, () => {}), /路径/);
  }
  assert.throws(() => publish(folder, { ...data, extra: secret }, () => {}), /清单/);
  c.messages = () => { c.comment.content = review; return c.rows; };
  assert.throws(() => execute(c, issue, { publish: true }), /标准生成指令/);
  assert.equal(git('branch', '--list'), '');
  assert.equal(c.posts.length, 0);
});

test('并发推进不能覆盖其他 Issue', t => {
  const git = localGit(t);
  const c = new Fixture();
  const data = render(snapshot([c.run], () => c.rows));
  const other = location(ws, uid(89));
  const initial = publish(other, data, () => {});
  const original = git('rev-parse', initial.sha + ':' + other);
  const advance = () => publish(location(ws, uid(90)), data, () => {});
  assert.throws(() => publish(location(ws, issue), data, advance), /远程版本已变化/);
  assert.equal(git('rev-parse', 'replay:' + other), original);
  assert.ok(!git('ls-tree', '-r', '--name-only', 'replay').includes(location(ws, issue)));
  assert.equal(git('rev-list', '--count', 'replay'), '2');
});

test('活动 Task 环境兼容 BOM，拒绝身份冲突', t => {
  const path = join(temporary(t), 'task.json');
  writeFileSync(path, '\uFEFF' + JSON.stringify({ active: true, env: { MULTICA_TASK_ID: task, MULTICA_TOKEN: secret } }));
  const source = { MULTICA_TASK_ENV_FILE: path };
  assert.equal(taskEnv(source).MULTICA_TASK_ID, task);
  assert.throws(() => taskEnv({ ...source, MULTICA_TASK_ID: uid(52) }), /冲突/);
});

test('CLI 拒绝模式混用、跨工作区和未知参数，错误不回显输入', t => {
  const errors = t.mock.method(console, 'error', () => {});
  assert.equal(main([issue, '--review', '--publish']), 2);
  assert.equal(main([issue, '--publish', '--out', 'test']), 2);
  assert.equal(main([issue, '--review', '--workspace-id', ws]), 1);
  assert.equal(main([issue, '--' + secret]), 2);
  assert.equal(main([secret, '--workspace-id', ws]), 1);
  assertPrivate(JSON.stringify(errors.mock.calls.map(call => call.arguments)));
});
