// 在内存中投影平台事件，只允许固定标签、枚举、匿名编号、计数和相对时间。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export class ReplayError extends Error {}

export function check(ok, message) {
  if (!ok) throw new ReplayError(message);
}

export function identity(value) {
  check(typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value), '平台身份标识无效');
  return value;
}

export function location(workspace, issue) {
  const alias = id => createHash('sha256').update(identity(id)).digest('hex').slice(0, 20);
  return `projects/replay/${alias(workspace)}/${alias(issue)}`;
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const terminal = new Set(['completed', 'failed', 'cancelled', 'canceled']);
const states = new Set([...terminal, 'queued', 'running', 'dispatched', 'waiting_local_directory']);
const categories = {
  读取: ['read', 'read_file', 'view_image'],
  检索: ['grep', 'glob', 'search', 'list_dir', 'websearch', 'webfetch'],
  编写: ['write', 'edit', 'multiedit', 'apply_patch', 'write_file'],
  执行: ['bash', 'shell', 'powershell', 'exec', 'exec_command', 'shell_command', 'write_stdin'],
  委派: ['agent', 'task', 'spawn_agent', 'wait_agent', 'send_message'],
  规划: ['todowrite', 'update_plan', 'exitplanmode'],
};

function category(tool, input) {
  const key = typeof tool === 'string' ? tool.toLowerCase() : '';
  const command = input?.command || input?.cmd;
  if (categories.执行.includes(key) && typeof command === 'string') {
    const line = command.trimStart().toLowerCase();
    if (/^git\s+(status|diff|log|show|branch)\b/.test(line)) return '版本检查';
    if (/^git\s+(add|commit|push|pull|fetch|merge|checkout|switch)\b/.test(line)) return '版本操作';
    if (/^(pytest|python -m (pytest|unittest)|node --test|(npm|pnpm|mvn|gradle) test)\b/.test(line)) return '测试';
    if (/^((npm|pnpm) run build|mvn (compile|package)|gradle build)\b/.test(line)) return '构建';
  }
  for (const [label, tools] of Object.entries(categories)) if (tools.includes(key)) return label;
  return key.startsWith('mcp__') ? '外部工具' : '其他工具';
}

export function ordered(messages, run) {
  check(Array.isArray(messages), '消息列表格式异常');
  const rows = new Map();
  for (const msg of messages) {
    check(msg?.issue_id === run.issue_id && msg.task_id === run.id, '消息与 Run 身份不符');
    check(Number.isSafeInteger(msg.seq) && msg.seq > 0, '消息序号无效');
    check(!rows.has(msg.seq) || isDeepStrictEqual(rows.get(msg.seq), msg), '同序号消息内容冲突');
    rows.set(msg.seq, msg);
  }
  return [...rows.values()].sort((a, b) => a.seq - b.seq);
}

function projectRun(run, rows, start) {
  const events = [], gaps = {}, calls = new Map(), results = new Set();
  const gap = (key, n = 1) => { gaps[key] = (gaps[key] ?? 0) + n; };
  const status = states.has(run.status) ? run.status : 'unknown';
  if (!terminal.has(status)) gap('运行未结束或状态未知');
  if (!rows.length) gap('消息为空');
  let last = 0, truncated = 0, count = 0;
  for (const msg of rows) {
    const { seq, type, call_id: id } = msg;
    if (seq > last + 1) gap('序号缺失', seq - last - 1);
    last = seq;
    if (type === 'thinking') continue;
    const when = timestamp(msg.created_at);
    const event = { seq, offset_ms: when === null || start === null ? null : when - start };
    if (event.offset_ms === null) gap('时间缺失');
    if (type === 'text') {
      event.action = '文本消息';
    } else if (type === 'tool_use') {
      count++;
      event.action = '调用';
      event.category = category(msg.tool, msg.input);
      if (typeof id !== 'string' || !id || calls.has(id)) gap('调用标识缺失或重复');
      else calls.set(id, event);
    } else if (type === 'tool_result') {
      event.action = '返回';
      event.truncated = msg.output_truncated === true;
      if (event.truncated) {
        truncated++;
        gap('结果截断');
      }
      const call = calls.get(id);
      if (!call || results.has(id)) gap('结果无法配对');
      else {
        results.add(id);
        event.call_seq = call.seq;
        event.category = call.category;
      }
      if (msg.is_error === true) event.error = true;
    } else {
      gap('未支持事件');
      continue;
    }
    events.push(event);
  }
  if (calls.size > results.size) gap('缺少结果', calls.size - results.size);
  if (rows.length && !events.length) gap('无可回放事件');
  return { status, calls: count, paired: results.size, truncated, gaps, events };
}

function number(map, key) {
  if (!key) return null;
  if (!map.has(key)) map.set(key, map.size + 1);
  return map.get(key);
}

export function snapshot(runs, readMessages, review = false) {
  check(runs.length, '没有可回放的业务 Run');
  const agents = new Map(), runtimes = new Map(), sessions = new Map();
  const sorted = runs.map(run => ({ run, start: timestamp(run.started_at || run.created_at) }));
  sorted.sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || a.run.id.localeCompare(b.run.id));
  const origin = sorted.find(item => item.start !== null)?.start;
  const records = [], gaps = {};
  let total = 0, paired = 0;
  for (const { run, start } of sorted) {
    const record = projectRun(run, ordered(readMessages(run), run), start);
    if (review) record.start_offset_ms = start === null ? null : start - origin;
    const end = timestamp(run.completed_at);
    const duration = start !== null && end !== null && end >= start ? end - start : null;
    if (duration === null && terminal.has(record.status)) record.gaps['执行区间缺失'] = 1;
    Object.assign(record, {
      run: records.length + 1, agent: number(agents, run.agent_id), runtime: number(runtimes, run.runtime_id),
      duration_ms: duration, session: number(sessions, run.result?.session_id),
    });
    if (!record.agent || !record.runtime) record.gaps['执行身份缺失'] = 1;
    for (const [kind, count] of Object.entries(record.gaps)) gaps[kind] = (gaps[kind] ?? 0) + count;
    total += record.calls;
    paired += record.paired;
    records.push(record);
  }
  check(records.some(record => record.events.length), '全部 Run 无可公开事件，保留已有版本');
  return {
    schema: 'public-platform-v1', source: 'platform', coverage: Object.keys(gaps).length ? 'partial' : 'complete',
    gaps, run_count: records.length, agent_count: agents.size, runtime_count: runtimes.size,
    session_count: sessions.size, tool_calls: total, paired, runs: records,
  };
}

const reasons = gaps => Object.entries(gaps).map(([key, n]) => `${key} ${n}`).join('、');

export function summary(data) {
  return `${data.run_count} 个 Run，${data.agent_count} 个 Agent，${data.runtime_count} 个 Runtime，` +
    `${data.session_count} 个已知会话，${data.tool_calls} 次工具调用，${data.paired} 次配对。` +
    `平台覆盖 ${data.coverage}（${reasons(data.gaps) || '未发现缺口'}）。`;
}

export function render(data) {
  const index = ['# Issue 执行回放', '', summary(data), '',
    '[事件时间线](timeline.md) · [结构化记录](issue-replay.json)', '',
    '仅展示匿名编号和操作类型。覆盖仅核对平台可见事件，不代表原生日志完整或业务成功。', '',
    '| Run | Agent | Runtime | 会话 | 状态 | 耗时 ms | 调用 | 已配对 | 缺口 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  const timeline = ['# 执行时间线', '', '耗时相对各 Run 开始时刻。消息正文和工具内容已省略。', ''];
  for (const r of data.runs) {
    const cells = [`[${r.run}](timeline.md#run-${r.run})`, r.agent, r.runtime, r.session, r.status,
      r.duration_ms, r.calls, r.paired, reasons(r.gaps) || '无'];
    index.push(`| ${cells.map(v => v ?? '—').join(' | ')} |`);
    timeline.push(`## Run ${r.run}`, '', '| 序号 | 相对时间 ms | 事件 | 工具类别 | 关联调用 | 标记 |',
      '| --- | --- | --- | --- | --- | --- |');
    for (const e of r.events) {
      const flags = [e.truncated && '截断', e.error && '错误'].filter(Boolean).join(' ');
      timeline.push(`| ${e.seq} | ${e.offset_ms ?? '—'} | ${e.action} | ${e.category ?? ''} | ${e.call_seq ?? ''} | ${flags} |`);
    }
    timeline.push('');
  }
  return { 'replay.md': index.join('\n') + '\n', 'timeline.md': timeline.join('\n') + '\n',
    'issue-replay.json': JSON.stringify(data, null, 2) + '\n' };
}
