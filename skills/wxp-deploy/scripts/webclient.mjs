// 前端运维是有状态的页面事件协议。页面标识、完整行、制品链接只留在当前进程。
const ctrl = 'com.winning.cdp.webmanager.node.client.';
const valid = v => typeof v === 'string' && /^[0-9a-f]{32}$/i.test(v);
const timestamp = s => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(s);
const fields = row => row.content.map(v => typeof v === 'string' ? decodeURIComponent(v) : v);
function check(ok, message) {
  if (!ok) throw new Error(message);
}
function event(source_id, event_name, source_type, m_n, extra = {}) {
  return { source_id, widget_id: 'main', event_name, source_type, el: '2',
    clc: ctrl + 'WebClientDepMainCtrl', m_n, query_param_pageindex: 0, ...extra };
}
function dialog(source, name, type, method, extra) {
  return event(source, name, type, method, { widget_id: 'app_deploy',
    clc: ctrl + 'WebClientAppDeployCtrl', ...extra });
}
function view(id, datasets = [], componets = []) {
  return { id, context: { c: 'ViewPartDiff', visible: true }, componets, datasets };
}
function dataset(result, id, index = 0) {
  const hits = result.contents.flatMap(c => c.pagemeta?.views ?? [])
    .flatMap(v => v.datasets ?? []).filter(d => d.id === id && d.allPage?.pageDatas);
  const page = hits[0]?.allPage;
  const rows = page?.pageDatas.find(p => p.pageIndex === index)?.onePage?.entryRows;
  check(hits.length === 1 && Array.isArray(rows) && rows.every(r => r.id && Array.isArray(r.content)),
    '前端运维数据集缺失或分页异常 ' + id);
  return { data: hits[0], rows, index };
}

// 用当前响应行 ID、原始编码内容和页内下标构造单选，禁止从请求文件获取页面数据。
function select(table, selected) {
  const { data, rows, index } = table;
  check(rows[selected], '前端目标行不存在');
  const entries = rows.map((r, i) => i === selected
    ? { id: r.id, state: 'add', content: r.content, isEdit: false, isEntry: true }
    : { id: r.id, isEntry: false });
  return { id: data.id, widgetId: data.id === 'ds_appinfo' ? 'app_deploy' : 'main',
    randomRowIndex: data.randomRowIndex, reqparas: { query_param_pageindex: index },
    allPage: { ...data.allPage, pageIndex: index, pageDatas: [{ pageIndex: index,
      selected: [selected], focusRowIndex: selected, clickIndex: -1, onePage: { rows: entries } }] } };
}

async function session(base, cookie) {
  const page = base + '/cluster/app/win/webclient';
  const headers = { Cookie: cookie, Referer: page, 'X-Requested-With': 'XMLHttpRequest' };
  async function request(url, options = {}) {
    const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), headers, ...options });
    check(r.ok, '前端运维 HTTP ' + r.status);
    return r;
  }
  const html = await (await request(page)).text();
  const match = html.match(/\$cs_clientSession\s*=\s*(\{[^;]*?\});/);
  check(match, '前端运维会话不可用或页面已变化');
  const { appUniqueId, pageUniqueId, pageId } = JSON.parse(match[1]);
  check(pageId === 'webclient' && /^[\da-f-]{36}$/i.test(appUniqueId) &&
    pageUniqueId === appUniqueId + '_webclient_0', '前端运维页面标识无效');
  return async (action, views, confirm = false) => {
    const xml = JSON.stringify({ id: pageId, reqparas: [action],
      pagemeta: { context: { c: 'PageUIDiff', hasChanged: false }, views } });
    const body = new URLSearchParams({ requestType: 'processEvent', xml, pageUniqueId, appUniqueId, pageId, isAjax: '1' });
    if (confirm) body.set('CONF_interactflag', 'true');
    const response = await request(base + '/cluster/core', { method: 'POST', body });
    const result = await response.json().catch(() => null);
    const interaction = action.m_n === 'deploy_onclick' && !confirm;
    check(result?.success === (interaction ? 'interaction' : 'true') && !result['exp-text'] &&
      !result['exp-stack'] && Array.isArray(result.contents), '前端运维事件未确认 ' + action.m_n);
    return result;
  };
}

export async function openWeb({ base, cookie, groupId, groupName, ip, identity, root }) {
  const post = await session(base, cookie);
  const source = 'ref_webclient_list';
  const group = { c: 'ReferenceInputDiff', id: source, value: groupId, compType: 'reference',
    values: [{ text: groupName, value: groupId }] };
  const result = await post(event(source, 'onvaluechange', 'input', 'refDatabaseListValueChanged',
    { newValue: groupId, oldValue: '' }), [view('main', [], [group])]);
  const table = dataset(result, 'ds_midnode');
  const matches = table.rows.map(fields).map((row, i) => ({ row, i })).filter(({ row }) =>
    row[1] === groupId && row[11] === ip && (row[6] === identity.app || row[13] === identity.appId));
  check(matches.length === 1, '前端运维未唯一匹配该分组、应用和主机');
  const { row, i } = matches[0];
  check(row.length === 37 && valid(row[0]) && row[2] === identity.productId && row[3] === identity.versionId &&
    row[4] === identity.productBranch && row[6] === identity.app && row[13] === identity.appId &&
    row[10] === root + '/' + identity.app + '-html/' && row[36] === 'true' && row[27] === 'true' &&
    valid(row[12]) && row[14]?.startsWith(identity.app + '-') && timestamp(row[15]),
    '前端节点产品、版本、主机角色、更新权限或工作目录异常');
  const node = { nodeId: row[0], groupId, version: row[14], releaseid: row[12], deploytime: row[15],
    workDir: row[10], iteration: row[28] };
  const main = view('main', [select(table, i)]);
  await post(event('ds_midnode', 'onAfterRowSelect', 'dataset', 'ds_midnode_onAfterRowSelect'), [main]);

  async function history() {
    await post({ clc: ctrl + 'WebClientDepScriptCtrl', m_n: 'upgradehistory_web_module_onclick',
      id: node.nodeId, query_param_pageindex: 0 }, [main]);
    const data = await post(event('deployHistory', 'beforeShow', 'widget', 'history_beforeShow',
      { widget_id: 'deployHistory', el: '0', clc: ctrl + 'WebclientDeployHistoryCtrl' }),
      [main, view('deployHistory')]);
    return dataset(data, 'ds_deploy_history').rows.map(entry => {
      const h = fields(entry);
      check(valid(h[0]) && h[1] === groupId && h[3] === ip && h[4] === identity.appId &&
        h[6] === node.nodeId && timestamp(h[13]), '前端升级历史与节点不一致');
      return { id: h[0], version: h[9], previous: h[10], time: h[13] };
    });
  }

  async function packages(code) {
    await post(event('toolbar_toolbaritem_first_depl', 'onclick', 'contextmenu_menuitem',
      'toolbar_toolbaritem_first_depl_onclick', { parent_source_id: 'depl' }), [main]);
    const views = [main, view('app_deploy')];
    const load = page => post(dialog('ds_appinfo', 'onDataLoad', 'dataset', 'ds_appinfo_onDataLoad',
      { query_param_pageindex: page }), views);
    const first = await load(0);
    await post(dialog('app_deploy', 'beforeShow', 'widget', 'branch_beforeShow', { el: '0' }), views);
    const seen = new Set();
    for (let index = 0; index < 100; index++) {
      const page = dataset(index ? await load(index) : first, 'ds_appinfo', index);
      const list = page.rows.map(fields);
      for (const r of list) {
        check(valid(r[0]) && !seen.has(r[0]) && r[1] === identity.appId, '前端应用包归属或分页异常');
        seen.add(r[0]);
      }
      const hits = list.map((r, i) => ({ r, i })).filter(({ r }) => r[2] === code);
      if (hits.length) {
        const { r, i } = hits[0];
        check(hits.length === 1 && r[8] === identity.productBranch && r[9] === 'false' &&
          (!r[7] || r[7] === '。' || r[7] === '*'), '前端包重名、分支错误、非本地包或租户不符');
        return { release: r[0], url: r[4], selection: [main, view('app_deploy', [select(page, i)])] };
      }
      const count = page.data.allPage.pageCount;
      check(Number.isInteger(count), '前端制品页数异常');
      if (index + 1 >= count) break;
    }
    throw new Error('前端运维未找到精确应用包，请核对单个制品同步，禁止代选其他版本');
  }
  return { node, history, packages, post };
}

// 预演不触发 deploy_onclick。只有持久登记后的 apply 才允许处理一次确定交互。
export async function planWeb({ inventory, identity, url, info }) {
  const web = inventory.web;
  check(info.packageSource === 'app_pkg_version', '前端运维只接受已核实的组合应用包');
  const code = info.name.slice(0, -4);
  check(web.node.version !== code && code > web.node.version, '前端已是该版本或目标较旧，禁止重复或降版');
  const records = await web.history();
  check(records.length && records[0].version === web.node.version, '前端当前版本和历史不一致');
  const pkg = await web.packages(code);
  const actual = URL.canParse(pkg.url) && new URL(pkg.url), expected = new URL(url);
  check(actual && !actual.username && !actual.password && !actual.hash && actual.origin === expected.origin &&
    actual.pathname === expected.pathname && pkg.release !== web.node.releaseid, '前端应用包地址或版本不一致');
  const snapshot = { ...web.node, kind: 'webclient', nextRelease: pkg.release, nextVersion: code,
    size: info.size, latestDeployId: records[0].id, productBranch: identity.productBranch, modulePackage: info.modulePackage };
  return { snapshot, baseline: records.map(r => r.id), payload: { web, selection: pkg.selection } };
}

export async function submitWeb({ web, selection }) {
  const action = dialog('deploy', 'onclick', 'button', 'deploy_onclick');
  const prompt = await web.post(action, selection);
  const q = prompt.contents[0];
  check(prompt.contents.length === 1 && q.id === 'CONF_' && q.type === 'OKCANCEL_DIALOG' &&
    q.msg === '确认批量部署吗?' && q.okText === '确定' && q.cancelText === '取消', '前端确认交互已变化，禁止继续');
  await web.post(action, selection, true);
  return { status: 'SUBMITTED' };
}

export async function statusWeb(web, entry, receipt, site) {
  const { before, baseline } = entry;
  const node = web.node;
  check(node.nodeId === before.nodeId && node.groupId === before.groupId, '前端节点归属变化');
  const added = (await web.history()).filter(r => !baseline.includes(r.id));
  const switched = receipt?.status === 'SUBMITTED' && added.length === 1 &&
    added[0].previous === before.version && added[0].version === before.nextVersion &&
    node.version === before.nextVersion && node.releaseid === before.nextRelease &&
    node.deploytime > before.deploytime && added[0].time >= node.deploytime;
  let healthy = false;
  if (switched) {
    // 只请求配置的站点同路径资源，禁止带平台 Cookie 或跟随跳转。
    const get = path => fetch(path, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    const res = await get(site + 'index.html');
    const html = res.ok ? await res.text() : '';
    const assets = [...html.matchAll(/(?:src|href)=["']([^"']+\.(?:js|css)(?:\?[^"']*)?)["']/g)]
      .map(m => new URL(m[1], site)).filter(u => u.href.startsWith(site));
    const js = assets.find(u => u.pathname.endsWith('.js'));
    const css = assets.find(u => u.pathname.endsWith('.css'));
    healthy = res.status === 200 && !!js;
    for (const asset of [js, css].filter(Boolean)) {
      const file = await get(asset);
      healthy = healthy && file.status === 200 && !/text\/html/i.test(file.headers.get('content-type') || '') &&
        (await file.arrayBuffer()).byteLength > 0;
    }
  }
  return { status: healthy ? 'SUCCEEDED' : 'UNKNOWN', ...node, switched, healthy, recordIds: added.map(r => r.id) };
}
