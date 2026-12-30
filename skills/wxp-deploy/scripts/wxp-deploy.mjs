import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 两个 Skill 由同一 Agent 绑定。独立安装目录由 Runtime 指定，不从工单读取可执行路径。
const dir = process.env.DEPLOY_SSH_DIR;
if (dir && !isAbsolute(dir)) throw new Error('DEPLOY_SSH_DIR 必须为已安装 ssh-deploy 的绝对路径');
const common = dir ? pathToFileURL(join(dir, 'scripts', 'ssh-deploy.mjs')) : new URL('../../ssh-deploy/scripts/ssh-deploy.mjs', import.meta.url);
const { main, Unavailable } = await import(common.href);

const base = 'http://172.16.7.77:8089';
const ms = '/cop/msops/';
const host = '172.17.1.96';
const validId = value => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function cookie() {
  let value = process.env.WXP_COOKIE;
  if (!value && process.env.WXP_COOKIE_FILE) {
    check(isAbsolute(process.env.WXP_COOKIE_FILE), 'WXP_COOKIE_FILE 必须是绝对路径');
    try { value = readFileSync(process.env.WXP_COOKIE_FILE, 'utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, ''); }
    catch { throw new Unavailable('无法读取运维会话文件'); }
  }
  if (!value?.trim()) throw new Unavailable('未配置 WxP 运维会话');
  check(!/[^ -~]/.test(value) && value.includes('='), '运维 Cookie 格式无效');
  return value;
}

// Cookie 只发往登记的同源站点。只有只读请求的明确不可用错误允许自动降级。
async function api(path, body) {
  check((process.env.WXP_BASE_URL || base).replace(/\/$/, '') === base, '运维站点不在 96 白名单');
  const key = cookie();
  const write = path === 'deploySelectedPackage';
  const url = base + (path === 'env' ? '/api/v1/cop/portal/getEnvList' : ms + path);
  let response;
  try {
    response = await fetch(url, {
      method: body ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(20000),
      headers: { Cookie: key, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  } catch {
    if (!write) throw new Unavailable('运维平台只读请求不可达');
    throw new Error('部署提交响应未知');
  }
  const login = response.headers.get('location');
  if (!write && (response.status === 401 || (response.status === 302 &&
    [base + '/cluster/action/login/login', '/cluster/action/login/login'].includes(login)))) {
    throw new Unavailable('运维会话过期');
  }
  if (!write && [502, 503, 504].includes(response.status)) throw new Unavailable('运维平台暂不可用');
  check(response.ok, '运维接口 HTTP ' + response.status + '，禁止切换通道');
  const result = await response.json().catch(() => null);
  check(result?.success === true && String(result.code) === '20000' && !result.failed && result.data != null,
    '运维业务响应异常，请检查权限和参数');
  return result.data;
}

async function locate(target) {
  if (!['frame-51980', 'dataintegration-6810'].includes(target.name)) throw new Unavailable('该目标未开放 WxP 部署');
  const envs = await api('env');
  const matches = envs.filter(e => e.code === 'test224' && e.name === 'WiNEX数据平台_DF_应用开发96' && e.type === 'test');
  check(matches.length === 1 && validId(matches[0].id), '无法唯一确定 96 测试环境');
  const envId = matches[0].id;
  // 该站点可能忽略 envId，必须按真实 id_group 反查归属。
  const inventory = await api('getNodeList', { envId });
  check(Array.isArray(inventory) && inventory.length > 0 &&
    inventory.every(row => row && typeof row.nodeip === 'string' && row.nodeip && row.portnumber),
    '节点清单为空或异常');
  const nodes = [];
  for (const row of inventory) {
    if (row.nodeip !== host || String(row.portnumber) !== String(target.port)) continue;
    check(validId(row.id_group), '节点分组缺失');
    const bound = await api('findEnvByGroup?groupId=' + row.id_group);
    check(validId(bound.id), '无法确认节点环境归属');
    if (bound.id === envId) nodes.push(row);
  }
  if (!nodes.length) throw new Unavailable('当前环境未登记该实例');
  const n = nodes[0];
  check(nodes.length === 1 && n.name === target.module && n.code === target.module &&
    validId(n.id) && typeof n.appid === 'string' && n.appid.trim(), '目标节点不唯一或模块不匹配');
  const path = await api('getDeployFullAddr', { nodeId: n.id });
  check(path === '/winning/app/' + target.module + '/1.0.1/' + target.port, '实例目录不匹配');
  check(n.deploytype, '节点部署类型缺失');
  if (n.deploytype !== 'ansidepl') throw new Unavailable('此节点部署类型暂不支持');
  return n;
}

// 不能传默认迭代，也不能直接取第一页最新包。短页后仍可能有数据。
async function selectPackage(n, { info, url }) {
  const init = await api('getMiddeplSelectInit', { nodeId: n.id });
  check(!init.iterationMismatch, '制品迭代与节点不一致');
  const hits = [];
  let total;
  for (let pageIndex = 0; ; pageIndex++) {
    const page = await api('getPackageListEnhanced', { nodeId: n.id, cloudSelect: false, pageIndex, pageSize: 100 });
    // 产品版本分支由工作区配置，模块源码分支始终独立核对成功构建回执。
    check(page.appBranch === info.branch && page.pvBranch === (process.env.WXP_PRODUCT_BRANCH || 'develop_datafactory'),
      '制品分支不一致');
    check(/^\d+$/.test(String(page.total)), '制品总数无效');
    total ??= Number(page.total);
    check(Number.isSafeInteger(total) && total >= 0 && total <= 10000 && total === Number(page.total) &&
      Array.isArray(page.list) && page.list.every(row => row?.rname && row.code),
      '制品分页异常或发生变化');
    hits.push(...page.list.filter(row => row.rname === info.name || row.code === info.name.slice(0, -4)));
    if ((pageIndex + 1) * 100 >= total) break;
  }
  if (!hits.length) throw new Unavailable('本地运维制品列表未找到指定构建');
  const p = hits[0];
  check(hits.length === 1 && validId(p.releaseid) && p.rname === info.name &&
    p.code === info.name.slice(0, -4) && URL.canParse(p.links), '制品缺字段或不唯一');
  const actual = new URL(p.links), build = new URL(url);
  check(!actual.username && !actual.password && !actual.hash && actual.origin === build.origin &&
    actual.pathname === build.pathname, '运维制品地址与构建明细不匹配');
  const head = await fetch(actual, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(20000) });
  check(head.status === 200 && Number(head.headers.get('content-length')) === info.size, '制品大小不符或不可访问');
  return p;
}

async function logs(n) {
  const rows = new Map();
  for (const key of ['getDeployUpgradeLog', 'getOperationLogs']) {
    const page = await api(key, { nodeId: n.id, page: 0, pageSize: 100,
      ...(key === 'getDeployUpgradeLog' && { appid: n.appid }) });
    check(Array.isArray(page.list), '部署日志异常');
    for (const row of page.list) {
      if (row.nodeId !== n.id || row.operetaType !== 'deploy') continue;
      check(validId(row.id), '部署日志标识缺失');
      if (!rows.has(row.id)) rows.set(row.id, row);
    }
  }
  return [...rows.values()];
}

async function plan(artifact) {
  const n = await locate(artifact.target);
  check(Number(n.run_status) === 1 && n.version && validId(n.releaseid), '节点未运行或原版本未知，禁止自动启停');
  const p = await selectPackage(n, artifact);
  check(n.version !== p.code && n.releaseid !== p.releaseid, '节点已登记目标制品，禁止重复部署');
  const iterationId = p.iteration_id || '';
  const pre = await api('getDeployPrecheck', { nodeId: n.id, version: p.code, iterationId, mode: 'update' });
  check(pre.jdkCheckPassed === true && pre.needCheckUpdate === true && pre.deployState === 'UPDATEDEPL' &&
    pre.dbPatch?.total === 0 && !pre.needInstallJdk17, '预检失败或涉及初始部署、JDK、数据库变更');
  if (pre.useAnsibleDeployMS === false || pre.isWxpCloudServer === true) throw new Unavailable('平台未开放 Ansible 更新');
  check(pre.useAnsibleDeployMS === true && pre.isWxpCloudServer === false, 'Ansible 预检字段缺失');
  const history = await logs(n);
  check(n.deploytime, '节点缺少部署时间');
  check(!history.some(r => r.version === p.code && (!r.operatetime || r.operatetime > String(n.deploytime).replace(' ', 'T'))),
    '已有同一制品的未核实部署日志，禁止重发');
  const snapshot = { nodeId: n.id, groupId: n.id_group, version: n.version, releaseid: n.releaseid,
    deploytime: n.deploytime, nextRelease: p.releaseid, iterationId, iterationName: p.iteration_name || '',
    latestDeployId: history[0]?.id ?? null, restart: true };
  // 下载地址永不写入预演、状态或异常输出。仅使用同一条平台制品行的原始值。
  const payload = { nodeId: n.id, releaseid: p.releaseid, sourceUrl: p.links, resourceName: p.rname,
    version: p.code, iterationId, iterationName: snapshot.iterationName, deployState: pre.deployState,
    selectOnCloud: false, isrestart: true, isAnsibleDeploy: true, confDbUpdate: false };
  return { snapshot, baseline: history.map(r => r.id), payload };
}

async function submit(payload) {
  const data = await api('deploySelectedPackage', payload);
  check(data.nodeId === payload.nodeId && data.version === payload.version, '提交响应与请求不一致');
  return { status: 'SUBMITTED' };
}

// 只有新增的明确成功日志、节点新版本、部署时间和运行状态同时匹配才解除阻塞。
async function status(entry, receipt) {
  const n = await locate(entry.target);
  const { before, baseline, info } = entry;
  check(n.id === before.nodeId && n.id_group === before.groupId, '节点归属变化，禁止继续执行');
  const version = info.name.slice(0, -4);
  const added = (await logs(n)).filter(r => !baseline.includes(r.id));
  const records = added.filter(r => r.version === version);
  const switched = n.version === version && n.releaseid === before.nextRelease &&
    n.deploytime > before.deploytime && Number(n.run_status) === 1 &&
    String(n.check_at || '').slice(0, 19) >= String(n.deploytime).replace(' ', 'T');
  const success = receipt?.status === 'SUBMITTED' && switched && added.length === 1 &&
    records.length === 1 && records[0].operatetime > String(before.deploytime).replace(' ', 'T') &&
    /升级结果[:：]成功/.test(records[0].content);
  return { id: entry.id, status: success ? 'SUCCEEDED' : 'UNKNOWN', submitted: receipt?.status === 'SUBMITTED',
    version: n.version, releaseid: n.releaseid, deploytime: n.deploytime, run_status: n.run_status,
    check_at: n.check_at, recordIds: records.map(r => r.id), switched };
}

export const wxp = { plan, submit, status };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(wxp);
