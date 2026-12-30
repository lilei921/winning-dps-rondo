// 两个 CLI 共用的 Agent 入口。按物理实例串行提交，跨 Task 复用持久记录。
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { deploymentId, targetFor, resolveArtifact, sshAction } from './ssh.mjs';
import { binding, registered, required, server, sshSettings, targetOf, layout, artifactOrigins } from './config.mjs';
import { discover } from './discover.mjs';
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
  check(/^[a-zA-Z0-9_-]{1,128}$/.test(name), '部署 ID 无效');
  const target = { name };
  check(deploymentId(target, key) === id, '部署 ID 无效');
  return target;
}

// head 只在提交前移动。即使进程崩溃，未决记录仍会阻断其他评论和另一通道。
function journal(target, root) {
  check(isAbsolute(root), 'DEPLOY_STATE_DIR 必须是持久化绝对路径');
  const dir = join(root, server(), target.name);
  // 旧版用环境数字作目录。检测到旧索引时禁止绕过它在新目录重复部署。
  let folders;
  try { folders = readdirSync(root); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const legacy of folders ?? []) {
    if (/^\d+$/.test(legacy)) check(read(join(root, legacy, target.name, 'head'), true) === undefined,
      '检测到旧版部署索引，请先用原版本核清未决记录并迁移至服务器目录');
  }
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
  if (entry === undefined) {
    targetFor(parseId(id).name);
    return { ...await ssh(['status', id]), channel: 'ssh' };
  }
  check(entry.binding === binding(parseId(id)), '部署环境已变化，请使用原配置续查');
  check(entry?.id === id && ['wxp', 'ssh'].includes(entry.channel), '部署记录异常');
  if (entry.channel === 'ssh') return state.finish(entry, await ssh(['status', id]));
  check(wxp, '此请求属于 WxP，请使用统一入口续查');
  const completed = state.final(id);
  if (completed) return completed;
  return state.finish(entry, await wxp.status(entry, state.receipt(id)));
}

// 应用整包使用独立的来源、大小和版本。不能复用模块 ZIP 的字节数或下载地址。
async function selectedArtifact(request, target, fact, rows, identity) {
  if (fact.packageSource === 'build_pkg_Name') {
    const artifact = await resolveArtifact(request, async () => rows, target);
    check(artifact.info.name === fact.packageName, '制品与成功明细不一致');
    return artifact;
  }
  check(fact.applicationPackage, '本次构建没有可核实的同期组合应用包，禁止代选旧包');
  check(!request.transfer && fact.branch?.trim() && /^[a-f0-9]{40}$/i.test(fact.commit),
    '前端运维需要分支和完整 Commit，不支持 SSH 传输选项');
  const matches = rows.filter(r => r.sub_app_name === identity.module && r.app_name === identity.app);
  const row = matches[0];
  check(matches.length === 1 && row.product_version_buildlog_id === fact.buildLogId &&
    row.commit_branch === fact.branch && row.commit_id === fact.commit && String(row.build_status) === '1',
    '组合应用包对应的构建明细不唯一或不匹配');
  const source = row.app_pkg_url;
  const url = URL.canParse(source) && new URL(source);
  check(url && artifactOrigins().includes(url.origin) && !url.username && !url.password && !url.hash &&
    url.pathname.startsWith('/release/') && url.pathname.endsWith('/' + fact.applicationPackage), '应用包来源不符');
  const res = await fetch(url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(20000) });
  const size = Number(res.headers.get('content-length'));
  check(res.status === 200 && Number.isSafeInteger(size) && size > 0, '前端应用包不可访问或缺少字节数');
  // 只记录所选组合包的大小。模块的哈希、大小和下载地址都不适用于组合包。
  return { id: deploymentId(target, request.requestId), target, url: url.href, info: {
    name: fact.applicationPackage, size, packageSource: fact.packageSource, modulePackage: fact.modulePackage,
    module: identity.module, buildLogId: fact.buildLogId, buildId: row.build_id ?? null,
    branch: fact.branch, commit: fact.commit,
  } };
}

// 实时节点与显式 SSH 登记合并去重。只允许从已核对的同一模块选择目标。
async function resolve(input, wxp, mode, artifactOnly) {
  const { identity, fact, candidates, rows } = await discover(input, mode);
  const { module, versionId } = identity;
  const scope = { server: server(), group: required('WXP_GROUP_NAME') };
  const sshTargets = registered().filter(t => t.module === module);
  const web = identity.appType === 'WINNING_WEB';
  check(!sshTargets.some(t => t.web) || web, '已登记站点的应用类型不是 WINNING_WEB，请核对构建清单');
  if (web && mode === 'ssh') check(!input.packageName || input.packageName === fact?.packageName,
    'SSH 只接收明确的模块 ZIP，不能将应用包替换为模块包');
  // 单独核对包不需要运维会话，也不要求 WxP 节点已在 SSH 清单登记。
  if (artifactOnly) {
    check(fact, '请指定完整包名或成功构建历史 ID');
    const target = { name: 'artifact', module };
    const artifact = await selectedArtifact({ target: target.name, requestId: 'artifact',
      buildLogId: fact.buildLogId, branch: fact.branch, commit: fact.commit }, target, fact, rows, identity);
    return { summary: { identity, scope }, target, artifact };
  }
  let inventory, fallback;
  if (mode !== 'ssh') {
    try {
      inventory = await wxp.inventory(module, versionId, sshTargets, identity);
      Object.assign(scope, { groupId: inventory.groupId, envId: inventory.envId });
    } catch (e) {
      if (web || mode !== 'auto' || !(e instanceof Unavailable) || !sshTargets.length) throw e;
      fallback = e.message;
    }
  }
  const options = new Map();
  if (web) {
    const sites = sshTargets.filter(t => t.web);
    check(sites.length === 1, '请在 DEPLOY_SSH_TARGETS 登记唯一前端站点，供健康检查使用');
    options.set(sites[0].name, sites[0]);
  } else if (mode !== 'wxp') for (const t of sshTargets) options.set(t.name, t);
  for (const node of inventory?.nodes ?? []) {
    const t = targetOf(module, { port: node.portnumber });
    options.set(t.name, t);
  }
  const targets = [...options.values()].map(t => {
    const channels = [];
    if (inventory?.web && t.web) channels.push('wxp');
    if (inventory?.nodes.some(n => Number(n.portnumber) === t.port && n.deploytype === 'ansidepl')) channels.push('wxp');
    if (mode !== 'wxp' && sshTargets.some(s => s.name === t.name)) channels.push('ssh');
    const path = layout(t).home + '/' + (t.web || 'boot');
    return { ...t, path, channels };
  });
  const target = input.target ? options.get(input.target) : options.size === 1 ? options.values().next().value : undefined;
  if ((input.target && !target) || !targets.length) throw new Error('目标未登记或不属于该应用、服务器及通道');
  const summary = { identity, scope, targets, fact, candidates, fallback };
  if (inventory?.web) {
    summary.webclient = inventory.web.node;
    if (fact && !fact.applicationPackage) summary.blocked = '本次构建没有可核实的同期应用包，禁止代选旧包';
    else if (fact && fact.applicationPackage.slice(0, -4) <= inventory.web.node.version)
      summary.blocked = '前端已是该版本或目标较旧，禁止重复或降版';
  }
  if (!target || !fact || summary.blocked) return { summary, target };
  const { buildLogId, branch, commit } = fact;
  const request = { target: target.name, requestId: input.requestId ?? 'resolve', buildLogId, branch, commit, mode,
    ...(input.transfer && { transfer: input.transfer }) };
  const artifact = await selectedArtifact(request, target, fact, rows, identity);
  return { summary, target, request, artifact: { ...artifact, identity, inventory } };
}

export async function deploy(args, {
  wxp, ssh = sshAction, root = process.env.DEPLOY_STATE_DIR ?? join(homedir(), '.winning-deploy'),
} = {}) {
  const [action, file, extra] = args;
  const counts = { resolve: 2, artifact: 2, plan: 3, apply: 2, status: 2, rollback: 3 };
  check(Object.hasOwn(counts, action) && args.length === counts[action],
    '用法 resolve request.json | artifact request.json | plan request.json plan.json | apply plan.json | status <部署ID> | rollback <部署ID> <新评论ID>');
  if (action === 'status' || action === 'rollback') {
    const target = parseId(file);
    const state = journal(target, root);
    if (action === 'status') return status(file, state, ssh, wxp);
    const id = deploymentId(target, extra);
    const previous = state.ready(id);
    check(state.record(file)?.channel !== 'wxp', 'WxP 回滚未验证，禁止改走 SSH');
    const current = state.current(previous);
    check(current === null || current === file, '已有后续操作，拒绝跨版本回滚');
    targetFor(target.name);
    const record = state.record(file);
    check(!record || record.binding === binding(target), '回滚环境已变化');
    const prior = await ssh(['status', file]);
    check(prior.id === file && prior.status === 'SUCCEEDED' && prior.action === 'apply', '原 SSH 部署不可回滚');
    const entry = { id, previous, channel: 'ssh', original: file, binding: binding(target) };
    state.reserve(entry);
    try { return state.finish(entry, await ssh(args)); }
    catch { return { id, channel: 'ssh', status: 'UNKNOWN', error: '回滚结果未确认，仅按回滚 ID 续查' }; }
  }

  const saved = read(file);
  const input = action === 'apply' ? saved?.request : saved;
  const mode = input?.mode ?? (wxp ? process.env.DEPLOY_MODE || 'auto' : 'ssh');
  check(['auto', 'wxp', 'ssh'].includes(mode) && (wxp || mode === 'ssh'), '不支持的部署方式');
  if (action === 'apply') {
    check(saved.binding === binding({ name: input?.target }) && saved.mode === mode, '配置已变化，请重新预演');
  }
  const { summary, target, request, artifact } = await resolve(input, wxp, mode, action === 'artifact');
  const { scope, identity } = summary;
  if (action === 'resolve') return { ...summary, target: target?.name,
    ready: !!artifact && !summary.blocked && summary.targets.some(t => t.name === target.name && t.channels.length > 0) };
  check(target && artifact, summary.blocked || '制品或目标不唯一，请先执行 resolve 核对候选');
  if (action === 'artifact') return artifact.info;
  const id = deploymentId(target, input.requestId);
  const state = journal(target, root);
  const previous = state.ready(id);
  if (action === 'apply') {
    check(saved.id === id && saved.previous === previous && ['wxp', 'ssh'].includes(saved.channel),
      '计划无效或实例已变化，请重新预演');
  }

  const current = state.current(previous);
  if (current) {
    const prior = state.record(current);
    check(prior?.id === current, '当前版本记录异常');
    check(!prior.info || (prior.info.buildLogId !== artifact.info.buildLogId && prior.info.name !== artifact.info.name),
      '该制品已在当前实例部署成功，禁止更换评论或通道重复部署');
  }
  let fallback = summary.fallback, before;
  if (mode !== 'ssh' && !fallback) {
    try { before = await wxp.plan(artifact); }
    catch (error) {
      if (identity.appType === 'WINNING_WEB' || mode !== 'auto' || !(error instanceof Unavailable)) throw error;
      fallback = error.message;
    }
  }
  const channel = mode === 'ssh' || fallback ? 'ssh' : 'wxp';
  if (action === 'apply') {
    check(saved.channel === channel && saved.fallback === fallback &&
      isDeepStrictEqual(saved.info, artifact.info), '通道或制品已变化，请重新预演');
  }
  if (channel === 'ssh') {
    const registeredTarget = targetFor(target.name);
    check(registeredTarget.module === target.module && registeredTarget.port === target.port &&
      registeredTarget.web === target.web, '该实例未登记 SSH 通道');
    sshSettings(target);
  }
  const plan = channel === 'wxp'
    ? { id, request, info: artifact.info, before: before.snapshot }
    : await ssh(['plan', request, null], artifact);
  check(isDeepStrictEqual(artifact.info, plan.info), '构建明细发生变化');
  // 预演绑定解析结果。apply 从原应用和锁定的包名重新查询，不能改选其他包或实例。
  Object.assign(plan, { previous, mode, channel, scope, target, identity, binding: binding(target),
    request: { ...request, app: identity.app, module: identity.module, packageName: artifact.info.name },
    ...(fallback && { fallback }) });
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
