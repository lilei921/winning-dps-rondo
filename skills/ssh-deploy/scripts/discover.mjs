import { check, required, registered } from './config.mjs';
import { buildQuery, queryDetail } from './ssh.mjs';

const product = 'pub/product/';
const build = 'ops/productbuild/';
const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/i.test(id);
const list = async (path, body) => (await buildQuery(path, body)).data;
function one(rows, label) {
  check(rows.length === 1, label + '匹配 ' + rows.length + ' 项，请明确唯一范围');
  return rows[0];
}

// 集成应用的模块 ZIP 和前端运维应用包可能有不同时间戳。
// 构建平台偶尔返回上次发布的 app_pkg_version，不能据此交付本次 Commit。
function webRelease(row, app) {
  if (typeof row.app_pkg_version !== 'string' || !row.app_pkg_url) return;
  const code = row.app_pkg_version.trim().replace(/\.zip$/, '');
  if (!code.startsWith(app + '-')) return;
  const stamp = code.slice(app.length + 1);
  const time = s => /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(s) ? s.replace(/\D/g, '') : '';
  const start = time(row.create_time), end = time(row.finish_time);
  if (/^\d{14}$/.test(stamp) && start && end && start <= stamp && stamp <= end) return code + '.zip';
}

// 按响应中的页数继续查询。无分页元数据时按页长判断，重复页和超限都不能当作查无数据。
async function* pages(path, scope, size, maxPages, idKey) {
  const seen = new Set();
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = await buildQuery(path, { ...scope, paginationInfo: { pageSize: size, pageIndex } });
    const count = Number(page.paginationInfo?.pageCount);
    for (const row of page.data) {
      check(row[idKey] && !seen.has(row[idKey]), '清单分页重复或标识缺失');
      seen.add(row[idKey]);
      yield row;
    }
    if (Number.isInteger(count) && count > 0 ? pageIndex + 1 >= count : page.data.length < size) return;
    check(page.data.length, '清单分页不完整');
  }
  throw new Error('检索范围超限，请指定构建历史 ID 或应用');
}

async function modules(scope, app) {
  const result = [];
  const body = { ...scope, product_app_id_array: [app.id_app], selectBranchSubApps: {},
    cleanCommitCache: false, soid: '-1', searchModuleKeywords: '' };
  for await (const row of pages(build + 'querySubAppListByProductAppId', body, 120, 20, 'product_sub_app_mapping_id')) {
    check(row.product_app_id === app.id_app && row.product_version_id === scope.product_version_id &&
      String(row.product_iteration_id) === scope.iteraterId && row.product_sub_app_name, '模块归属与产品应用不一致');
    result.push(row.product_sub_app_name);
  }
  return result;
}

// 包名只提供模块线索。应用编码与模块不同的组合应用需从映射表反查。
async function application(input, scope) {
  const apps = await list(build + 'queryProductAppListByVersionId', scope);
  const fromPackage = input.packageName?.replace(/-\d{12}(?:\d{2})?\.zip$/, '');
  const legacy = input.target && !input.app && !fromPackage
    ? registered().find(t => t.name === input.target)?.module : undefined;
  const name = input.app || fromPackage || legacy;
  check(name, '请提供应用名称、应用编码或完整制品包名');
  const exact = apps.filter(a => a.type === name || a.typeshow === name);
  check(exact.length <= 1, '应用名称或编码不唯一，请指定应用编码');
  let app = exact[0], module;
  // 组合包的前缀是应用编码，不一定等于模块名。多模块仍须明确选择。
  const applicationName = app?.appType === 'WINNING_WEB' && app.type === fromPackage;
  const wanted = input.module || (applicationName ? undefined : fromPackage) || legacy;
  if (app) {
    const names = await modules(scope, app);
    const matches = wanted ? names.filter(n => n === wanted) : names;
    check(matches.length === 1, '请明确应用模块，候选 ' + names.join('、'));
    module = matches[0];
  } else {
    check(!input.app && wanted, '未找到应用，请核对完整显示名或编码');
    const matches = [];
    for (const candidate of apps) {
      if ((await modules(scope, candidate)).includes(wanted)) matches.push(candidate);
    }
    app = one(matches, '模块所属应用');
    module = wanted;
  }
  check(app.id_app && app.type && (!fromPackage || applicationName || module === fromPackage), '包名与模块不匹配');
  return { app, module };
}

export async function discover(input, mode = 'auto') {
  check(input && Object.keys(input).every(k => ['app', 'module', 'packageName', 'target', 'requestId',
    'buildLogId', 'branch', 'commit', 'transfer', 'mode'].includes(k) &&
    typeof input[k] === 'string' && input[k].trim() && input[k] === input[k].trim()), '仅支持登记字段和非空字符串');
  // 表格里的“组合应用包名字”通常没有 .zip 后缀，允许原样粘贴。
  const bare = input.packageName && /^[\w-]+-\d{14}$/.test(input.packageName);
  if (bare) input = { ...input, packageName: input.packageName + '.zip' };
  check(!input.packageName || /^[\w-]+-\d{12}(?:\d{2})?\.zip$/.test(input.packageName), '需要完整组合应用包名或模块 ZIP 包名');
  check(!input.buildLogId || validId(input.buildLogId), '构建历史 ID 无效');
  const productName = required('WXP_PRODUCT_NAME'), branch = required('WXP_PRODUCT_BRANCH');
  const p = one((await list(product + 'queryProductWiNEXList', {})).filter(x => x.name === productName), '产品');
  check(p.product_id, '产品 ID 缺失');
  const version = one((await list(product + 'queryProductVersionListById', { product_id: p.product_id }))
    .filter(x => x.pv_branch === branch), '产品版本');
  check(validId(version.version_id), '产品版本 ID 无效');
  const scope = { product_version_id: version.version_id, iteraterId: '-1' };
  const iteration = process.env.WXP_ITERATION || '-1';
  if (iteration !== '-1') {
    const iterations = await list(build + 'queryIneratorListByVersionId', { product_version_id: version.version_id });
    const selected = one(iterations.filter(r => r.iteration_name === iteration), '迭代');
    check(selected.id, '迭代 ID 缺失');
    scope.iteraterId = String(selected.id);
  }
  const { app, module } = await application(input, scope);
  check(['WINNING_WEB', 'WINNING_MS'].includes(app.appType), '应用类型未确认，不能自动选择制品');
  const useApplication = app.appType === 'WINNING_WEB' && mode !== 'ssh';
  check(!bare || useApplication, '后端及 SSH 请指定本模块制品 ZIP 名');
  const identity = { productName, productBranch: branch, versionId: version.version_id, iteration,
    appType: app.appType ?? null, productId: p.product_id,
    app: app.type, displayName: app.typeshow, appId: app.id_app, module };

  // 历史列表限定产品版本与应用。无指定制品时仅列候选，绝不默认部署最近一条。
  const history = { ...scope, product_app_id_array: [app.id_app], detail_build_status_array: [] };
  const candidates = [];
  let scanned = 0;
  for await (const log of pages('ops/productbuildlog/queryBuildLog', history, 20, 50, 'id')) {
    check(log.product_version_id === version.version_id && validId(log.id), '构建历史不属于所选产品版本');
    if (input.buildLogId && input.buildLogId !== log.id) continue;
    check(++scanned <= 100, '已检查 100 次构建，请指定构建历史 ID');
    const rows = await queryDetail(log.id);
    const matches = rows.filter(d => {
      if (d.app_name !== app.type || d.sub_app_name !== module ||
          d.product_version_buildlog_id !== log.id || String(d.build_status) !== '1') return false;
      const moduleZip = typeof d.build_pkg_Name === 'string' && d.build_pkg_Name.startsWith(module + '-') &&
        (app.appType === 'WINNING_WEB' ? /^\d{12}(?:\d{2})?\.zip$/ : /^\d{14}\.zip$/).test(d.build_pkg_Name.slice(module.length + 1));
      const combined = useApplication && webRelease(d, app.type);
      if (!input.packageName) return !!(combined || moduleZip);
      return combined === input.packageName || (!bare && moduleZip && d.build_pkg_Name === input.packageName);
    });
    if (matches.length) {
      const row = one(matches, '成功构建明细');
      check((!input.branch || input.branch === row.commit_branch) && (!input.commit || input.commit === row.commit_id),
        '分支或 Commit 与构建回执不匹配');
      const modulePackage = /^[\w.-]+\.zip$/.test(row.build_pkg_Name) ? row.build_pkg_Name : null;
      const applicationPackage = app.appType === 'WINNING_WEB' ? webRelease(row, app.type) ?? null : null;
      const fact = { buildLogId: log.id, branch: row.commit_branch, commit: row.commit_id,
        packageName: useApplication ? applicationPackage : modulePackage,
        packageSource: useApplication ? 'app_pkg_version' : 'build_pkg_Name', modulePackage, applicationPackage };
      if (input.buildLogId || input.packageName) return { identity, fact, rows };
      candidates.push(fact);
    }
    if (input.buildLogId) break;
    if (!input.packageName && (candidates.length >= 5 || scanned >= 20)) break;
  }
  check(!input.buildLogId && !input.packageName, '未匹配到指定应用的原始成功构建，请核对历史 ID、包名或复用来源');
  return { identity, candidates };
}
