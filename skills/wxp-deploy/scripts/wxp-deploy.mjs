import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { download } from './remote.mjs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

// 仅接受登记的测试实例。工单、构建响应和预演文件都不能指定 SSH 主机或部署路径。
const host = 'winning@172.17.1.96';
const options = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
  '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3'];
const origins = ['http://172.16.7.77:18081', 'http://172.16.0.198:2200'];
const targets = {
  'frame-51980': { module: 'winning-dps-df-frame', port: 51980 },
  'dataintegration-6810': { module: 'winning-dps-df-dataintegration', port: 6810 },
  'dataintegration-6820': { module: 'winning-dps-df-dataintegration', port: 6820 },
  'dataintegration-web': { module: 'winning-dps-df-dataintegration-web', web: 'webui-integration' },
};

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function targetFor(name) {
  check(typeof name === 'string' && Object.hasOwn(targets, name), '目标未登记，请核对 96 实例');
  return { ...targets[name], name, environment: '96', keep: 3 };
}

function deploymentId(target, requestId) {
  check(typeof requestId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(requestId), '请提供原评论 ID');
  return target.name + '.' + requestId;
}

async function queryDetail(buildLogId) {
  const key = process.env.WXP_TENANTSESSION;
  check(key && !/[^!-~]|;/.test(key), '请在 Runtime 配置 WXP_TENANTSESSION');
  const url = new URL(process.env.WXP_API_HOST || 'https://wxpcpp.winning.com.cn:2443');
  check(url.protocol === 'https:' && url.href === url.origin + '/', 'WXP_API_HOST 应为受信的 HTTPS 源');
  const response = await fetch(url.origin + '/api/v1/ops/productbuildlog/queryBuildDetailLog', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { Cookie: 'TENANTSESSION=' + key, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ buildLogId }),
  });
  check(response.ok, 'WxP 查询失败 HTTP ' + response.status);
  const data = await response.json().catch(() => null);
  check(data?.success === true && data.code === 20000 && Array.isArray(data.data),
    'WxP 构建明细不可用，请检查认证与权限');
  return data.data;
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
    /^\d{14}\.zip$/.test(name.slice(target.module.length + 1)) &&
    Number.isSafeInteger(size) && size > 0, '制品名称或字节数异常');
  const url = URL.canParse(d.build_pkg_url) && new URL(d.build_pkg_url);
  check(url && origins.includes(url.origin) && !url.username && !url.password &&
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

// 代码及参数经 stdin 传递，SSH 命令行不出现制品 URL。flock 只在变更时获取。
async function ssh(message) {
  const { action, target } = message;
  const write = ['apply', 'rollback'].includes(action);
  const lock = write ? `flock -n -o -E 73 /winning/app/.wxp-${target.name}.lock ` : '';
  const source = readFileSync(new URL('./remote.mjs', import.meta.url), 'utf8');
  const data = Buffer.from(JSON.stringify(message)).toString('base64');
  const script = source + `\nawait main(JSON.parse(Buffer.from('${data}', 'base64').toString()));\n`;
  const child = spawn('ssh', ['-T', ...options,
    host, lock + 'node --input-type=module -'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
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
  throw new Error('无法确认远端结果，请检查 SSH、Node.js 和 flock，写操作只按 ID 续查 ' + message.id);
}

const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));

function scp(dir, upload) {
  execFileSync('scp', [...options, 'artifact.zip', host + ':' + upload + '/artifact.zip'],
    { cwd: dir, windowsHide: true, stdio: 'ignore', timeout: 15 * 60000 });
}

// 显式选择本地中转，不能在 apply 返回不确定时自动换通道重试。
async function relay(message, remote, copy) {
  const { target, id, info, url, before } = message;
  const dir = mkdtempSync(join(tmpdir(), 'wxp-relay-'));
  let upload, result;
  try {
    await download(url, info, dir);
    const prepared = await remote({ action: 'prepare-upload', target, id, info });
    check(/^\/winning\/app\/\.wxp-upload-[a-zA-Z0-9]{6}$/.test(prepared.upload), '远端临时目录创建失败');
    upload = prepared.upload;
    try { await copy(dir, upload); } catch { throw new Error('SCP 传输失败，未切换实例'); }
    result = await remote({ action: 'apply', target, id, info, before, upload });
    return result;
  } finally {
    if (upload) {
      const cleanup = await remote({ action: 'cleanup-upload', target, id, upload }).catch(() => null);
      if (!cleanup?.cleaned && result) result.cleanupWarning = '中转文件待核实';
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function run(args, remote = ssh, query = queryDetail, copy = scp) {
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
  const saved = read(file);
  const input = action === 'apply' ? saved.request : saved;
  check(input?.environment === '96' && Object.keys(input).every(k =>
    ['environment', 'target', 'requestId', 'buildLogId', 'branch', 'commit', 'transfer'].includes(k)), '仅支持 96 环境及登记字段');
  check(input.transfer === undefined || ['direct', 'scp'].includes(input.transfer), '不支持的传输方式');
  const target = targetFor(input.target);
  const id = deploymentId(target, input.requestId);
  const { url, info } = await artifact(input, target, query);
  if (action === 'artifact') return info;
  if (action === 'plan') {
    const before = await remote({ action, target, id, info });
    check(before.status === 'READY', before.error || '服务器预检失败');
    const plan = { id, request: input, info, before };
    writeFileSync(extra, JSON.stringify(plan, null, 2), { flag: 'wx', mode: 0o600 });
    return plan;
  }
  check(saved.id === id && isDeepStrictEqual(saved.info, info) && saved.before?.status === 'READY',
    '预演与当前制品不一致，停止部署');
  const message = { action, target, id, info, url, before: saved.before };
  return input.transfer === 'scp' ? relay(message, remote, copy) : remote(message);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await run(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result.status && result.status !== 'SUCCEEDED') process.exitCode = 2;
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof SyntaxError ? '输入 JSON 无效' : error.message }));
    process.exitCode = 1;
  }
}
