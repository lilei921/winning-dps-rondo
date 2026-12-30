// 两个 CLI 共用的 Agent 入口。按物理实例串行提交，跨 Task 复用持久记录。
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { deploymentId, targetFor, resolveArtifact, run } from './ssh.mjs';
import { pathToFileURL } from 'node:url';

function check(ok, message) {
  if (!ok) throw new Error(message);
}
function read(path, optional = false) {
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw new Error('部署文件缺失、无权访问或内容损坏，禁止重新提交');
  }
}
function create(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
}
function parseId(id) {
  const [name, key] = id.split('.');
  const target = targetFor(name);
  check(deploymentId(target, key) === id, '部署 ID 无效');
  return target;
}

// head 只在提交前移动。即使进程崩溃，未决记录仍会阻断其他评论和另一通道。
function journal(target, root) {
  check(isAbsolute(root), 'DEPLOY_STATE_DIR 必须是持久化绝对路径');
  const dir = join(root, '96', target.name);
  const path = name => join(dir, name);
  const record = id => read(path(id + '.json'), true);
  const final = id => read(path(id + '.final'), true);
  function ready(id) {
    const head = read(path('head'), true);
    if (head !== undefined) {
      check(typeof head === 'string' && parseId(head).name === target.name && record(head)?.id === head,
        '实例部署索引异常，请核查');
      const result = final(head);
      check(result?.id === head && ['SUCCEEDED', 'FAILED_RESTORED', 'FAILED'].includes(result.status),
        '实例存在未决操作，只能续查 ' + head);
    }
    check(record(id) === undefined, '已有记录，只能按部署 ID 查询 ' + id);
    return head ?? null;
  }
  // 已确认失败且未切换或已恢复时，沿用此前的成功版本。
  function current(head) {
    if (!head) return null;
    const result = final(head);
    return result.status === 'SUCCEEDED' ? head : result.current;
  }
  function reserve(entry) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { mkdirSync(path('guard')); }
    catch { throw new Error('实例正在登记或锁异常，禁止提交'); }
    try {
      check(ready(entry.id) === entry.previous, '实例已有新操作，请重新预演');
      create(path(entry.id + '.json'), entry);
      create(path('next'), entry.id);
      renameSync(path('next'), path('head'));
    } finally { rmdirSync(path('guard')); }
  }
  function finish(entry, result) {
    const { id, channel } = entry;
    // 报错、异步受理、恢复失败及记录不完整均不解除阻塞。
    const complete = channel === 'ssh' ? ['SUCCEEDED', 'FAILED_RESTORED', 'FAILED'] : ['SUCCEEDED'];
    if (complete.includes(result.status) && !result.recordWarning && result.id === id) {
      const currentId = result.status === 'SUCCEEDED' ? id : current(entry.previous);
      try { create(path(id + '.final'), { ...result, id, channel, current: currentId }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    return { ...result, id, channel, ...(entry.fallback && { fallback: entry.fallback }) };
  }
  return { ready, reserve, finish, record, final, current,
    receipt: id => read(path(id + '.receipt'), true),
    saveReceipt: (id, result) => create(path(id + '.receipt'), result) };
}

async function status(id, state, ssh, wxp) {
  const entry = state.record(id);
  // 历史 SSH 记录早于本地索引，只允许按原 ID 只读查询。
  if (entry === undefined) return { ...await ssh(['status', id]), channel: 'ssh' };
  check(entry?.id === id && ['wxp', 'ssh'].includes(entry.channel), '部署记录异常');
  if (entry.channel === 'ssh') return state.finish(entry, await ssh(['status', id]));
  check(wxp, '此请求属于 WxP，请使用统一入口续查');
  const completed = state.final(id);
  if (completed) return completed;
  return state.finish(entry, await wxp.status({ ...entry, target: parseId(id) }, state.receipt(id)));
}

export async function deploy(args, {
  wxp, ssh = (args, resolved) => run(args, undefined, undefined, undefined, resolved), query, root = process.env.DEPLOY_STATE_DIR ?? join(homedir(), '.winning-deploy'),
} = {}) {
  const [action, file, extra] = args;
  const counts = { artifact: 2, plan: 3, apply: 2, status: 2, rollback: 3 };
  check(Object.hasOwn(counts, action) && args.length === counts[action],
    '用法 artifact request.json | plan request.json plan.json | apply plan.json | status <部署ID> | rollback <部署ID> <新评论ID>');
  if (action === 'status' || action === 'rollback') {
    const target = parseId(file);
    const state = journal(target, root);
    if (action === 'status') return status(file, state, ssh, wxp);
    const id = deploymentId(target, extra);
    const previous = state.ready(id);
    check(state.record(file)?.channel !== 'wxp', 'WxP 回滚未验证，禁止改走 SSH');
    const current = state.current(previous);
    check(current === null || current === file, '已有后续操作，拒绝跨版本回滚');
    const prior = await ssh(['status', file]);
    check(prior.id === file && prior.status === 'SUCCEEDED' && prior.action === 'apply', '原 SSH 部署不可回滚');
    const entry = { id, previous, channel: 'ssh', original: file };
    state.reserve(entry);
    try { return state.finish(entry, await ssh(args)); }
    catch { return { id, channel: 'ssh', status: 'UNKNOWN', error: '回滚结果未确认，仅按回滚 ID 续查' }; }
  }

  const saved = read(file);
  const request = action === 'apply' ? saved?.request : saved;
  const target = targetFor(request?.target);
  const id = deploymentId(target, request.requestId);
  const state = journal(target, root);
  const mode = request.mode ?? (wxp ? 'auto' : 'ssh');
  check(wxp || mode === 'ssh', 'SSH 入口不能执行其他模式');
  if (action === 'artifact') return (await resolveArtifact(request, query)).info;
  const previous = state.ready(id);
  if (action === 'apply') {
    check(saved.id === id && saved.previous === previous && saved.mode === mode &&
      ['wxp', 'ssh'].includes(saved.channel), '计划无效或实例已变化，请重新预演');
  }

  // 只在提交前的只读探测阶段捕获明确的不可用原因，写请求永不进入降级分支。
  const artifact = await resolveArtifact(request, query);
  const current = state.current(previous);
  if (current) {
    const prior = state.record(current);
    check(prior?.id === current, '当前版本记录异常');
    check(!prior.info || (prior.info.buildLogId !== artifact.info.buildLogId && prior.info.name !== artifact.info.name),
      '该制品已在当前实例部署成功，禁止更换评论或通道重复部署');
  }
  let fallback, before;
  if (mode !== 'ssh') {
    try { before = await wxp.plan(artifact); }
    catch (error) {
      if (mode !== 'auto' || !(error instanceof Unavailable)) throw error;
      fallback = error.message;
    }
  }
  const channel = mode === 'ssh' || fallback ? 'ssh' : 'wxp';
  if (action === 'apply') {
    check(saved.channel === channel && saved.fallback === fallback &&
      isDeepStrictEqual(saved.info, artifact.info), '通道或制品已变化，请重新预演');
  }
  const plan = channel === 'wxp'
    ? { id, request, info: artifact.info, before: before.snapshot }
    : await ssh(['plan', request, null], artifact);
  check(isDeepStrictEqual(artifact.info, plan.info), '构建明细发生变化');
  Object.assign(plan, { previous, mode, channel, ...(fallback && { fallback }) });
  if (action === 'plan') {
    create(extra, plan);
    return plan;
  }
  check(isDeepStrictEqual(plan, saved), '预演与最新实例、制品或配置不一致');
  const entry = { ...plan, submittedAt: new Date().toISOString(),
    ...(channel === 'wxp' && { baseline: before.baseline }) };
  state.reserve(entry);
  try {
    if (channel === 'ssh') return state.finish(entry, await ssh(['apply', plan], artifact));
    const result = await wxp.submit(before.payload);
    state.saveReceipt(id, result);
    return state.finish(entry, result);
  } catch {
    return { id, channel, status: 'UNKNOWN', error: '执行结果未确认，仅按原 ID 查询，禁止重试或切换通道' };
  }
}

export class Unavailable extends Error {}

export async function main(wxp) {
  try {
    const result = await deploy(process.argv.slice(2), { wxp });
    console.log(JSON.stringify(result, null, 2));
    if (result.recordWarning || (result.status && result.status !== 'SUCCEEDED')) process.exitCode = 2;
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof SyntaxError ? '输入 JSON 无效' : error.message }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
