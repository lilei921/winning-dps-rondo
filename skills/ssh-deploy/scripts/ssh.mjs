import { createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { required, origin, registered, artifactOrigins, binding, sshSettings, layout } from './config.mjs';

function connection(target, scp = false) {
  const { user, ip, sshPort } = sshSettings(target);
  const options = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3'];
  if (sshPort) options.push(scp ? '-P' : '-p', String(sshPort));
  return { host: user + '@' + ip, options };
}

// 两个 Skill 独立分发。只读 Runtime 配置，不接受请求中的密钥或文件路径。
function tenantSession() {
  let key = process.env.WXP_TENANTSESSION;
  const file = process.env.WXP_TENANTSESSION_FILE;
  if (!key && file) {
    check(isAbsolute(file), 'WXP_TENANTSESSION_FILE 必须是绝对路径');
    try {
      key = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
    } catch {
      throw new Error('无法读取 WXP_TENANTSESSION_FILE，请检查 Runtime 权限');
    }
  }
  check(key && !/[^!-~]|;/.test(key), '请配置有效的 WXP_TENANTSESSION 或 WXP_TENANTSESSION_FILE');
  return key;
}

function check(ok, message) {
  if (!ok) throw new Error(message);
}

export function targetFor(name) {
  const target = registered().find(t => t.name === name);
  check(target, 'SSH 目标未登记，请核对 DEPLOY_SSH_TARGETS');
  const short = target.module.replace(/^winning-dps-df-/, '');
  const jar = '^(winning-dps-df-)?' + short + '(-server)?(-[0-9][a-zA-Z0-9._-]*)?[.]jar$';
  return { ...target, jar: target.web ? undefined : jar, environment: required('WXP_GROUP_NAME'), keep: 3 };
}

export function deploymentId(target, requestId) {
  check(typeof requestId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(requestId), '请提供原评论 ID');
  return target.name + '.' + requestId;
}

export async function buildQuery(path, body) {
  const key = tenantSession();
  const response = await fetch(origin('WXP_API_HOST') + '/api/v1/' + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { Cookie: 'TENANTSESSION=' + key, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  check(response.ok, 'WxP 查询失败 HTTP ' + response.status);
  const data = await response.json().catch(() => null);
  check(data?.success === true && data.code === 20000 && Array.isArray(data.data),
    'WxP 构建查询不可用，请检查认证与权限');
  return data;
}

export async function queryDetail(buildLogId) {
  return (await buildQuery('ops/productbuildlog/queryBuildDetailLog', { buildLogId })).data;
}

// 两个 Skill 独立分发。部署只读指定历史，不依赖构建脚本或评论中的下载地址。
async function artifact(input, target, query) {
  const { buildLogId, branch, commit } = input;
  check(typeof buildLogId === 'string' && /^[a-f0-9]{32}$/i.test(buildLogId) &&
    typeof branch === 'string' && branch.trim() && typeof commit === 'string' && /^[a-f0-9]{40}$/i.test(commit),
    '需要明确的构建历史 ID、分支和完整 Commit');
  const rows = await query(buildLogId);
  const matches = rows.filter(d => d.sub_app_name === target.module);
  check(matches.length === 1, '目标模块缺失或明细不唯一');
  const d = matches[0];
  check(d.product_version_buildlog_id === buildLogId && d.commit_branch === branch && d.commit_id === commit,
    '历史 ID、分支或 Commit 不匹配');
  check(String(d.build_status) === '1', '仅允许成功明细，跳过或复用时请指定原始成功历史');
  const name = d.build_pkg_Name;
  const size = Number(d.build_pkg_size);
  check(typeof name === 'string' && name.startsWith(target.module + '-') &&
    /^\d{12}(?:\d{2})?\.zip$/.test(name.slice(target.module.length + 1)) &&
    Number.isSafeInteger(size) && size > 0, '制品名称或字节数异常');
  const url = URL.canParse(d.build_pkg_url) && new URL(d.build_pkg_url);
  check(url && !/[\\"]/.test(url.href) && artifactOrigins().includes(url.origin) && !url.username && !url.password &&
    url.pathname.startsWith('/release/') && url.pathname.endsWith('/' + name), '制品地址缺失或不在登记范围');
  const checksums = {};
  for (const [algo, keys, length] of [
    ['sha256', ['build_pkg_sha256', 'sha256Sum', 'sha256'], 64],
    ['md5', ['build_pkg_md5', 'md5'], 32],
  ]) {
    for (const key of keys) {
      const value = d[key];
      if (value == null || value === '' || value === 'null') continue;
      check(typeof value === 'string' && /^[a-f0-9]+$/i.test(value) && value.length === length &&
        (!checksums[algo] || checksums[algo] === value.toLowerCase()), '校验值无效或冲突');
      checksums[algo] = value.toLowerCase();
    }
  }
  return { url: url.href, info: { buildLogId, buildId: d.build_id ?? null, module: target.module, branch, commit, name, size, checksums } };
}

// 参数仅经 SSH stdin 传递。使用单引号字面量，禁止 eval 或把 URL 放进命令行。
export function remoteScript(message) {
  const { action, target, id, info, before, original, upload, url, current, prior } = message;
  const config = sshSettings(target);
  const fields = {
    root: config.root, home: config.home, log_root: config.logRoot, server: config.ip, web_port: config.webPort,
    action, id, original, upload, url, target: target.name, module: target.module, port: target.port,
    web: target.web, jar_pattern: target.jar, keep: target.keep, size: info?.size,
    sha: info?.checksums.sha256, md5: info?.checksums.md5, parts: message.parts, limit: message.limit,
    expected: JSON.stringify(before ?? null), current_json: JSON.stringify(current ?? null),
    previous: current?.id, old_hash: current?.fingerprint, rollback_hash: prior?.before?.fingerprint,
    artifact: JSON.stringify(info ?? prior?.previousArtifact ?? null),
    old_artifact: JSON.stringify(current?.artifact ?? null),
  };
  const source = readFileSync(new URL('./remote.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const assignments = Object.entries(fields).map(([key, value]) =>
    key + "='" + String(value ?? '').replaceAll("'", "'\\''") + "'").join('\n');
  return source + '\n' + assignments + '\nmain </dev/null\n';
}

// JSON 解析留在本地。远端持锁后再逐字节复核 current.json，防止两次 SSH 之间发生变更。
export async function orchestrate(message, send = ssh) {
  const { action, target, id, original } = message;
  if (!['plan', 'apply', 'rollback'].includes(action)) return send(message);
  const metadata = await send({ action: 'metadata', target, id, original });
  check(metadata.status !== 'BLOCKED', metadata.error);
  const { current, prior } = metadata;
  if (current !== null) {
    check(typeof current?.id === 'string' && current.id.startsWith(target.name + '.') &&
      /^[\w-]+\.[\w-]+$/.test(current.id) && /^[0-9a-f]{64}$/.test(current.fingerprint), '当前部署记录异常');
  }
  if (action === 'rollback') {
    check(current?.id === original, '已有新版本或当前文件已变化，拒绝回滚');
    check(prior?.status === 'SUCCEEDED' && prior.action === 'apply' && prior.id === original &&
      prior.target === target.name && /^[0-9a-f]{64}$/.test(prior.before?.fingerprint), '指定备份不可用');
  }
  return send({ ...message, current, prior });
}

function setting(name, fallback, max) {
  const n = Number(process.env[name] || fallback);
  check(Number.isInteger(n) && n >= 1 && n <= max, name + ' 超出允许范围 1..' + max);
  return n;
}

// 即使 OpenSSH 配置了 SendEnv，也不把本地 WxP 会话传给远端。
function transportEnv() {
  const env = { ...process.env };
  delete env.WXP_TENANTSESSION;
  delete env.WXP_TENANTSESSION_FILE;
  delete env.WXP_COOKIE;
  delete env.WXP_COOKIE_FILE;
  delete env.WXP_AUTHORIZATION;
  return env;
}

async function ssh(message) {
  const { action, target } = message;
  const write = ['apply', 'rollback'].includes(action);
  const { host, options } = connection(target);
  const lock = write ? `flock -n -o -E 73 ${layout(target).root}/.wxp-${target.name}.lock ` : '';
  const script = remoteScript(message);
  const child = spawn('ssh', ['-T', ...options,
    host, lock + 'bash -s'], { env: transportEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.resume(); // 远端异常栈可能含临时下载地址，不原样写日志。
  child.stdin.on('error', () => {});
  const exit = new Promise((resolve, reject) => {
    child.on('error', () => reject(new Error('无法启动 SSH 客户端')));
    child.on('close', resolve);
  });
  child.stdin.end(script);
  const code = await exit;
  check(code !== 73, '实例正在部署或回滚，未执行本次请求');
  try {
    if (code === 0) return JSON.parse(stdout);
  } catch { /* SSH 断开时可能只收到部分输出。 */ }
  throw new Error('无法确认远端结果，请检查 SSH、Bash 和 flock，写操作只按 ID 续查 ' + message.id);
}

const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));

function scp(dir, upload, limit, target) {
  const { host, options } = connection(target, true);
  execFileSync('scp', [...options, 'artifact.zip', host + ':' + upload + '/artifact.zip'],
    { cwd: dir, env: transportEnv(), windowsHide: true, stdio: 'ignore', timeout: limit * 1000 });
}

async function download(url, info, dir, limit) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(limit * 1000) });
  check(response.status === 200 && response.body, '制品下载失败');
  const body = response.body;
  const hashes = Object.keys(info.checksums).map(name => [name, createHash(name)]);
  let size = 0;
  await pipeline(body, async function* (source) {
    for await (const chunk of source) {
      size += chunk.length;
      check(size <= info.size, '下载内容大于预期');
      for (const [, hash] of hashes) hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream(join(dir, 'artifact.zip'), { flags: 'wx', mode: 0o600 }));
  check(size === info.size, '下载字节数不符');
  for (const [name, hash] of hashes) check(hash.digest('hex') === info.checksums[name], name + ' 校验失败');
}

// 显式选择本地中转，不能在 apply 返回不确定时自动换通道重试。
async function relay(message, remote, copy) {
  const { target, id, info, url, before } = message;
  const dir = mkdtempSync(join(tmpdir(), 'wxp-relay-'));
  let upload, result;
  try {
    await download(url, info, dir, message.limit);
    const prepared = await remote({ action: 'prepare-upload', target, id, info });
    check(typeof prepared.upload === 'string' && prepared.upload.startsWith(layout(target).root + '/') &&
      /^\.wxp-upload-[a-zA-Z0-9]{6}$/.test(prepared.upload.slice(layout(target).root.length + 1)), '远端临时目录创建失败');
    upload = prepared.upload;
    try { await copy(dir, upload, message.limit, target); } catch { throw new Error('SCP 传输失败，未切换实例'); }
    result = await remote({ action: 'apply', target, id, info, before, upload, parts: 1, limit: message.limit });
    return result;
  } finally {
    const warnings = [];
    if (upload) {
      const cleanup = await remote({ action: 'cleanup-upload', target, id, upload }).catch(() => null);
      if (!cleanup?.cleaned) warnings.push('远端中转文件待核实');
    }
    try { rmSync(dir, { recursive: true, force: true }); }
    catch { warnings.push('本地中转文件待核实'); }
    if (result && warnings.length) result.cleanupWarning = [result.cleanupWarning, ...warnings].filter(Boolean).join('，');
  }
}

// 两个通道都必须从原始成功构建解析目标，制品 URL 仅保留在内存。
export async function resolveArtifact(input, query = queryDetail, selected) {
  check(input && (input.environment === undefined || input.environment === required('WXP_GROUP_NAME')) && Object.keys(input).every(k =>
    ['environment', 'target', 'requestId', 'buildLogId', 'branch', 'commit', 'transfer', 'mode'].includes(k)), '仅支持配置的分组及登记字段');
  check(input.transfer === undefined || ['direct', 'scp'].includes(input.transfer), '不支持的传输方式');
  check(input.mode === undefined || ['auto', 'wxp', 'ssh'].includes(input.mode), '不支持的部署方式');
  const target = selected ?? targetFor(input.target);
  check(target.name === input.target, '目标与查询结果不一致');
  const id = deploymentId(target, input.requestId);
  return { target, id, ...await artifact(input, target, query) };
}

// 统一入口已经核对构建，只复用本次进程内的结果，不读取计划中的下载地址。
export function sshAction(args, resolved) {
  return run(args, orchestrate, queryDetail, scp, resolved);
}

// SSH 适配器。测试可注入隔离的远端与构建响应。
export async function run(args, remote = orchestrate, query = queryDetail, copy = scp, resolved) {
  const [action, file, extra] = args;
  const count = { artifact: 2, plan: 3, apply: 2, status: 2, rollback: 3 };
  check(Object.hasOwn(count, action) && args.length === count[action],
    '用法 artifact request.json | plan request.json plan.json | apply plan.json | status <部署ID> | rollback <部署ID> <新评论ID>');
  if (action === 'status' || action === 'rollback') {
    const [name, key] = file.split('.');
    const target = targetFor(name);
    check(deploymentId(target, key) === file, '部署 ID 无效');
    const id = action === 'rollback' ? deploymentId(target, extra) : file;
    return remote({ action, target, id, original: file });
  }
  const saved = typeof file === 'string' ? read(file) : file;
  const input = action === 'apply' ? saved.request : saved;
  const { id, url, info } = resolved ?? await resolveArtifact(input, query);
  const target = targetFor(input.target);
  check(!resolved || target.module === resolved.target.module, 'SSH 登记与模块不匹配');
  if (action === 'artifact') return info;
  const limit = setting('WXP_DOWNLOAD_TIMEOUT_SECONDS', 7200, 86400);
  const parts = input.transfer === 'scp' ? 1 : setting('WXP_DOWNLOAD_PARTS', 4, 16);
  if (action === 'plan') {
    const before = await remote({ action, target, id, info, limit, parts });
    check(before.status === 'READY', before.error || '服务器预检失败');
    const plan = { id, request: input, info, before, parts, limit, binding: binding(target) };
    if (extra !== null) writeFileSync(extra, JSON.stringify(plan, null, 2), { flag: 'wx', mode: 0o600 });
    return plan;
  }
  check(saved.binding === binding(target) && saved.parts === parts && saved.limit === limit, '下载配置与预演不一致，请重新预演');
  check(saved.id === id && isDeepStrictEqual(saved.info, info) && saved.before?.status === 'READY',
    '预演与当前制品不一致，停止部署');
  const message = { action, target, id, info, url, parts, limit, before: saved.before };
  return input.transfer === 'scp' ? relay(message, remote, copy) : remote(message);
}
