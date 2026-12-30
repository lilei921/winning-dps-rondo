import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openWeb, planWeb, statusWeb, submitWeb } from './webclient.mjs';

// 两个 Skill 由同一 Agent 绑定。独立安装目录由 Runtime 指定，不从工单读取可执行路径。
const dir = process.env.DEPLOY_SSH_DIR;
if (dir && !isAbsolute(dir)) throw new Error('DEPLOY_SSH_DIR 必须为已安装 ssh-deploy 的绝对路径');
const scripts = dir ? pathToFileURL(join(dir, 'scripts') + '/') : new URL('../../ssh-deploy/scripts/', import.meta.url);
const { main, Unavailable } = await import(new URL('ssh-deploy.mjs', scripts));
const { required, origin, server, layout, port } = await import(new URL('config.mjs', scripts));

const ms = '/cop/msops/';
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
  const base = origin('WXP_BASE_URL');
  const key = cookie();
  const write = path === 'deploySelectedPackage';
  const url = base + ms + path;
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

// 分组 ID 与环境 ID 可能不同。按真实分组请求，再核对每个候选节点的归属。
async function inventory(module, versionId, sshTargets = [], identity) {
  const groupName = required('WXP_GROUP_NAME'), ip = server();
  const tree = await api('getGroupTree', { alignOriginal: true });
  check(Array.isArray(tree), '分组树异常');
  const groups = [];
  function visit(rows) {
    for (const row of rows) {
      if (row.name === groupName) groups.push(row);
      if (Array.isArray(row.children)) visit(row.children);
    }
  }
  visit(tree);
  const g = groups[0];
  check(groups.length === 1 && validId(g.id) && g.env_type === 'test', '分组缺失、重名或非测试环境');
  const env = await api('findEnvByGroup?groupId=' + g.id);
  check(validId(env.id) && env.type === 'test', '无法确认分组所属测试环境');
  // 分组可共用，前端与微服务使用独立的实例清单和提交协议。
  if (identity?.appType === 'WINNING_WEB') {
    const web = await openWeb({ base: origin('WXP_BASE_URL'), cookie: cookie(), groupId: g.id, groupName,
      ip, identity, root: required('DEPLOY_APP_ROOT') });
    return { web, nodes: [], groupId: g.id, envId: env.id };
  }
  const rows = await api('getNodeList', { id_group: g.id, appDeployType: 'main' });
  check(Array.isArray(rows) && rows.every(r => r && r.id_group === g.id && r.nodeip && r.portnumber),
    '节点清单异常或分组不匹配');
  const nodes = rows.filter(n => n.nodeip === ip && (n.name === module || n.code === module));
  // 同一端口被平台登记给另一应用时，不能以“节点缺失”为由切换 SSH。
  for (const t of sshTargets.filter(t => t.port)) {
    check(!rows.some(n => n.nodeip === ip && port(n.portnumber) === t.port && n.code !== module),
      'SSH 登记端口与平台应用冲突');
  }
  for (const n of nodes) {
    check(n.name === module && n.code === module && validId(n.id) && n.product_version_id === versionId &&
      typeof n.appid === 'string' && n.appid.trim(), '节点应用或产品版本不匹配');
    check(rows.filter(r => r.nodeip === ip && port(r.portnumber) === port(n.portnumber)).length === 1,
      '实例端口不唯一');
  }
  return { nodes, groupId: g.id, envId: env.id };
}

async function locate(target, versionId, found) {
  const { nodes } = found ?? await inventory(target.module, versionId);
  const n = nodes.find(row => port(row.portnumber) === target.port);
  if (!n) throw new Unavailable('当前分组未登记该实例');
  const path = await api('getDeployFullAddr', { nodeId: n.id });
  check(path === layout(target).home, '实例目录不匹配');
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
    check(page.appBranch === info.branch && page.pvBranch === required('WXP_PRODUCT_BRANCH'),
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
  if (artifact.identity.appType === 'WINNING_WEB') return planWeb(artifact);
  const n = await locate(artifact.target, artifact.identity.versionId, artifact.inventory);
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
  if (payload.web) return submitWeb(payload);
  const data = await api('deploySelectedPackage', payload);
  check(data.nodeId === payload.nodeId && data.version === payload.version, '提交响应与请求不一致');
  return { status: 'SUBMITTED' };
}

// 只有新增的明确成功日志、节点新版本、部署时间和运行状态同时匹配才解除阻塞。
async function status(entry, receipt) {
  if (entry.before.kind === 'webclient') {
    const { web } = await inventory(entry.target.module, entry.identity.versionId, [], entry.identity);
    const site = 'http://' + server() + ':' + layout(entry.target).webPort + '/' + entry.target.web + '/';
    return statusWeb(web, entry, receipt, site);
  }
  const n = await locate(entry.target, entry.identity.versionId);
  check(entry.scope.groupId === n.id_group, '分组已变化');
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

export const wxp = { inventory, plan, submit, status };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(wxp);
