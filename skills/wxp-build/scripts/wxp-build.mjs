import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const product = '/api/v1/pub/product/';
const build = '/api/v1/ops/productbuild/';
const logs = '/api/v1/ops/productbuildlog/';
const defaults = JSON.parse(readFileSync(new URL('../config/defaults.json', import.meta.url), 'utf8'));
// 预演、回执和实际请求使用同一固定站点，不读取旧地址变量。
const host = defaults.apiHost;
// 强制构建只允许显式请求，配置文件不能放大授权范围。
check(defaults.buildMode === 'normal' && [defaults.pollIntervalSeconds, defaults.timeoutSeconds]
  .every(n => Number.isSafeInteger(n) && n > 0), '构建默认模式或轮询时限无效');

// 两个 Skill 独立分发。只读 Runtime 配置，不接受请求中的密钥或文件路径。
function tenantSession() {
  const key = process.env.WXP_TENANTSESSION;
  check(key && key !== '****' && !/[^!-~]|;/.test(key), '请在 Multica 配置有效的 WXP_TENANTSESSION');
  return key;
}

function check(ok, message) {
  if (!ok) throw new Error(message);
}
const present = value => typeof value === 'string' && value.trim().length > 0;
const read = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });

// 地址只取自运行环境。禁止跟随重定向，避免携带 Cookie 跳往其他站点或重放提交。
async function post(path, body) {
  const session = tenantSession();
  const url = new URL(host);
  check(url.protocol === 'https:' && url.href === url.origin + '/', 'Skill 构建站点必须是 HTTPS 源');
  const response = await fetch(url.origin + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { Cookie: 'TENANTSESSION=' + session, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  check(response.ok, `${path} HTTP ${response.status}，请检查认证与权限`);
  const result = await response.json().catch(() => { throw new Error('响应非 JSON，请检查认证'); });
  if (result?.code === 'AUTH_EXPIRED' || /身份验证失败|AUTH_EXPIRED/.test(result?.message)) {
    throw new Error('WxP 认证失效，请更新 Runtime 密钥');
  }
  check(result?.success === true && result.code === 20000,
    `${path} 业务失败，code=${result?.code}，请核对参数与权限`);
  return result;
}

function rows(result) {
  check(Array.isArray(result.data), '查询结果缺少 data 数组');
  return result.data;
}

function select(items, fields, name, label) {
  check(present(name), `缺少${label}`);
  const hits = items.filter(item => fields.some(field => item[field] === name));
  const candidates = (hits.length ? hits : items).slice(0, 20).map(item => fields.map(f => item[f]).join('/'));
  check(hits.length === 1, `${label}匹配 ${hits.length} 项，候选（最多 20 项）${candidates.join('、')}`);
  return hits[0];
}

// 默认值只用于首次发现和预演。显式切换产品或版本时，不沿用另一范围的迭代和源码分支。
function withDefaults(input, catalogOnly = false) {
  const { WXP_PRODUCT_NAME, WXP_PRODUCT_BRANCH, WXP_ITERATION = defaults.iteration } = process.env;
  const result = { ...input };
  if (result.productName === undefined) result.productName = WXP_PRODUCT_NAME;
  if (!present(WXP_PRODUCT_NAME) || result.productName !== WXP_PRODUCT_NAME) return result;
  // 保留显式传 productName 时仅列版本的旧用法，空对象则查询默认范围的应用。
  if (catalogOnly && input.productName !== undefined && input.version === undefined) return result;
  if (result.version === undefined && present(WXP_PRODUCT_BRANCH)) result.version = WXP_PRODUCT_BRANCH;
  if (result.iteration === undefined && present(result.version) && result.version === WXP_PRODUCT_BRANCH &&
      present(WXP_ITERATION)) result.iteration = WXP_ITERATION;
  return result;
}

// 仅在已登记产品和版本使用内置工程前缀、源码分支，显式切换产品时不继承。
function projectDefault(input, key, value) {
  if (input.productName !== process.env.WXP_PRODUCT_NAME || input.version !== process.env.WXP_PRODUCT_BRANCH) return;
  return process.env[key] ?? (input.productName === defaults.productName && input.version === defaults.productBranch ? value : undefined);
}

function selectApp(items, name, input) {
  const prefix = projectDefault(input, 'WXP_APP_PREFIX', defaults.appPrefix);
  // 先匹配正式名称和编码，简称只允许拼接前缀后精确匹配，禁止模糊匹配前后端。
  if (present(prefix) && present(name) && !items.some(a => a.type === name || a.typeshow === name)) {
    return select(items, ['type'], prefix + name, '应用');
  }
  return select(items, ['type', 'typeshow'], name, '应用');
}

// 分页从 0 开始，部分响应将 pageCount 编码为字符串。
async function modulesFor(api, scope) {
  const all = [];
  const seen = new Set();
  for (let pageIndex = 0; ; pageIndex++) {
    const page = await api(build + 'querySubAppListByProductAppId', {
      ...scope, selectBranchSubApps: {}, cleanCommitCache: true, soid: '-1',
      searchModuleKeywords: '', paginationInfo: { pageSize: 120, pageIndex },
    });
    const list = rows(page);
    for (const row of list) {
      const key = row.product_sub_app_mapping_id;
      check(present(key) && !seen.has(key), '模块映射缺失或分页重复，请重新核实');
      seen.add(key);
      all.push(row);
    }
    const count = Number(page.paginationInfo?.pageCount);
    if (Number.isInteger(count) && count > 0 ? pageIndex + 1 >= count : list.length < 120) return all;
    check(list.length > 0, '模块分页不完整');
  }
}

// 清单始终从 WxP 实时读取：未指定版本时只列版本，指定后列该版本和迭代的应用及默认工具。
async function catalog(api, input) {
  check(Object.keys(input).every(k => ['productName', 'version', 'iteration'].includes(k)),
    '清单请求仅支持 productName / version / iteration');
  check(input.version !== undefined || input.iteration === undefined, '指定迭代前必须指定版本分支');
  const list = async (path, body) => rows(await api(path, body));
  const p = select(await list(product + 'queryProductWiNEXList', {}), ['name'], input.productName, '产品');
  check(present(p.product_id), '缺少产品 ID');
  const versions = await list(product + 'queryProductVersionListById', { product_id: p.product_id });
  check(versions.every(v => present(v.pv_branch)), '版本清单缺少分支名称');
  const result = { productName: p.name, versions: versions.map(v => v.pv_branch) };
  if (input.version === undefined) return result;
  const v = select(versions, ['pv_branch'], input.version, '版本分支');
  check(present(v.version_id), '缺少版本 ID');
  const ver = { product_version_id: v.version_id };
  let iteration = '-1';
  let iteraterId = '-1';
  if (input.iteration !== undefined && input.iteration !== '-1') {
    const selected = select(await list(build + 'queryIneratorListByVersionId', ver),
      ['iteration_name'], input.iteration, '迭代');
    check(present(selected.id), '缺少迭代 ID');
    iteration = selected.iteration_name;
    iteraterId = selected.id;
  }
  const apps = await list(build + 'queryProductAppListByVersionId', { ...ver, iteraterId });
  check(apps.every(a => present(a.typeshow) && present(a.type)), '应用清单缺少显示名或编码');
  const tool = (await api(build + 'queryDefBuildToolByPverionId', ver)).data;
  check(present(tool), '缺少默认构建工具');
  return { ...result, version: v.pv_branch, iteration, defaultBuildTool: tool,
    apps: apps.map(a => ({ name: a.typeshow, code: a.type, ...(a.appType && { appType: a.appType }) })) };
}

async function resolveTarget(api, input) {
  const { productName, version, iteration, app, mode = defaults.buildMode, modules } = input;
  check(['normal', 'force'].includes(mode), '模式仅支持 normal / force');
  const list = async (path, body) => rows(await api(path, body));
  const p = select(await list(product + 'queryProductWiNEXList', {}), ['name'], productName, '产品');
  check(present(p.product_id), '缺少产品 ID');
  const v = select(await list(product + 'queryProductVersionListById', { product_id: p.product_id }),
    ['pv_branch'], version, '版本分支');
  check(present(v.version_id), '缺少版本 ID');
  const ver = { product_version_id: v.version_id };
  const iterations = await list(build + 'queryIneratorListByVersionId', ver);
  const iteraterId = iteration === '-1' ? '-1' : select(iterations, ['iteration_name'], iteration, '迭代').id;
  check(present(iteraterId), '缺少迭代 ID');
  if (iteraterId !== '-1') await list(build + 'queryTenantListByIterationId', { iteraterId });
  const a = selectApp(await list(build + 'queryProductAppListByVersionId', { ...ver, iteraterId }), app, input);
  check(present(a.id_app) && present(a.type), '缺少应用 ID 或名称');
  const tool = (await api(build + 'queryDefBuildToolByPverionId', ver)).data;
  const light = (await api(build + 'queryDefBuildLightPackageByPversionId', ver)).data;
  check(present(tool) && String(light) === '0', '缺少默认工具或轻量包配置未验证，停止构建');
  const scope = { ...ver, iteraterId, product_app_id_array: [a.id_app] };
  const all = await modulesFor(api, scope);
  // 仅在应用只有一个模块时允许省略模块名。
  const names = modules === undefined && all.length === 1 ? [all[0].product_sub_app_name] : modules;
  check(Array.isArray(names) && names.length && names.length === new Set(names).size,
    '请明确指定不重复的模块，候选 ' + all.map(row => row.product_sub_app_name).join('、'));
  const selected = names.map(name => select(all, ['product_sub_app_name'], name, '模块'));
  const targets = selected.map(row => {
    const git = row.gitCommitRecord;
    check(row.product_app_id === a.id_app && row.product_version_id === v.version_id &&
      row.product_iteration_id === iteraterId && present(row.product_sub_app_id) &&
      !row.tfsRequestException && present(row.product_sub_app_branch) && present(git?.commitId) &&
      (!git.branch || git.branch === row.product_sub_app_branch), '模块范围或提交记录异常，停止构建');
    return { name: row.product_sub_app_name, id: row.product_sub_app_id, mapping: row.product_sub_app_mapping_id,
      branch: row.product_sub_app_branch, commit: git.commitId };
  });
  const plan = { host, productName, version, iteration, app: a.type, appType: a.appType ?? null,
    mode, modules: names, scope, tool, targets };
  // 必须保留页面返回的原始模块对象。旧构建和旧包快照仅随请求发送，不写入回执。
  const payload = {
    ...ver, iteraterId, soid: '-1', forceBuild: mode === 'force', buildFullPkg: false, buildToolsName: tool,
    productVersionSubAppVOList: selected.map(row => ({ ...row, buildToolsName: tool, generateLightPkg: false })),
  };
  return { plan, payload };
}

const states = ['构建中', '构建成功', '构建失败', '已取消', '构建超时', '构建异常', '未构建', '本次未执行，可能复用进行中或已有构建'];
// 两个 Skill 独立安装。与部署端保持同一时间校验，避免把历史组合包交给本次 Commit。
function combinedName(row, version) {
  const code = version?.replace(/\.zip$/, '');
  if (!code?.startsWith(row.app_name + '-') || !present(row.app_pkg_url)) return null;
  const stamp = code.slice(row.app_name.length + 1);
  const time = s => /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(s) ? s.replace(/\D/g, '') : '';
  const start = time(row.create_time), end = time(row.finish_time);
  if (!/^\d{14}$/.test(stamp) || !start || !end || stamp < start || stamp > end) return null;
  const url = URL.canParse(row.app_pkg_url) && new URL(row.app_pkg_url);
  return url && url.pathname.endsWith('/' + code + '.zip') ? code + '.zip' : null;
}

async function detail(api, buildLogId, plan) {
  check(present(buildLogId), '缺少历史 ID');
  const data = rows(await api(logs + 'queryBuildDetailLog', { buildLogId }));
  // 单查历史没有预演计划，通过工作区目录核对应用类型，不按 -web 后缀推断。
  let apps = [];
  if (data.length && !plan?.appType) {
    const scope = withDefaults({}, true);
    if (present(scope.productName) && present(scope.version)) {
      apps = (await catalog(api, scope)).apps;
    }
  }
  return data.map(d => {
    check(d.product_version_buildlog_id === buildLogId, '明细历史 ID 不一致');
    const status = String(d.build_status);
    const pkg = present(d.build_pkg_Name) && d.build_pkg_Name.trim() !== 'null' ? d.build_pkg_Name.trim() : null;
    const version = present(d.app_pkg_version) && /^[\w.-]+$/.test(d.app_pkg_version.trim()) &&
      d.app_pkg_version.trim() !== 'null' ? d.app_pkg_version.trim() : null;
    const matches = apps.filter(a => a.code === d.app_name);
    const appType = (plan?.app === d.app_name && plan.appType) ||
      (matches.length === 1 && matches[0].appType) || null;
    const web = appType === 'WINNING_WEB';
    const packageSource = web ? 'app_pkg_version' : appType === 'WINNING_MS' ? 'build_pkg_Name' : null;
    const packageName = status !== '1' || !packageSource ? null : web ? combinedName(d, version) : pkg;
    const moduleSize = d.build_pkg_size_human ?? d.build_pkg_size ?? null;
    let result = states[status] ?? '未知状态';
    if (status === '1' && !packageName) {
      if (!packageSource) result = '构建成功，应用类型待核实';
      else result = web ? '模块构建成功，缺少可核实的同期组合应用包' : '构建成功但缺少包名';
    }
    return {
      app: d.app_name, appType, name: d.sub_app_name, branch: d.commit_branch, commit: d.commit_id,
      status, result, packageSource, packageName, app_pkg_version: version, build_pkg_Name: pkg,
      buildId: d.build_id, moduleSize, size: packageSource === 'build_pkg_Name' ? moduleSize : null,
      start: d.start_time, finish: d.finish_time,
    };
  });
}

async function history(api, scope) {
  const page = rows(await api(logs + 'queryBuildLog', {
    ...scope, detail_build_status_array: [], paginationInfo: { pageSize: 20, pageIndex: 0 },
  }));
  check(page.every(row => present(row.id) && present(row.create_time)), '历史记录缺少 ID 或时间');
  return page;
}

// 提交响应没有历史 ID。只在提交前后差集里找，历史过多或尚未生成明细时保守处理。
async function locate(api, receipt) {
  const { plan, before, started, creator } = receipt;
  const page = await history(api, plan.scope);
  const fresh = page.filter(row => !before.includes(row.id));
  check(fresh.length < 20, '历史窗口已满，无法唯一关联，请人工核实');
  const matches = [];
  for (const row of fresh) {
    if (row.product_version_id !== plan.scope.product_version_id || (creator && row.create_by !== creator)) continue;
    // WxP 页面时间为北京时间。没有选择迭代时，服务端可能写入默认迭代 ID。
    const time = Date.parse(row.create_time.replace(' ', 'T') + '+08:00');
    check(Number.isFinite(time), '无法解析构建创建时间');
    if (time < started - 5000 || time > started + 120000) continue;
    if (plan.scope.iteraterId !== '-1' && row.product_iteration_id !== plan.scope.iteraterId) continue;
    const details = await detail(api, row.id, plan);
    if (details.length && !details.some(d => d.app === plan.app && plan.modules.includes(d.name))) continue;
    matches.push({ buildLogId: row.id, parent: String(row.build_status), details });
  }
  if (!matches.length) return { result: '尚未关联历史', pending: true };
  if (matches.length > 1) return { result: '无法唯一关联历史', candidates: matches.map(m => m.buildLogId) };
  const match = matches[0];
  // 断连时即使只有一条相同 Commit 的记录，也可能是他人发起的。
  if (!receipt.accepted) return { result: '未确认受理，仅供核对候选历史', candidate: match };
  const { details, parent } = match;
  const exact = details.length === plan.targets.length && plan.targets.every(t =>
    details.some(d => d.app === plan.app && d.name === t.name && d.branch === t.branch && d.commit === t.commit));
  if (!exact) {
    return { ...match, result: '模块、分支或 Commit 未核实，请对照计划与实际明细',
      pending: ['0', '1'].includes(parent) };
  }
  if (['3', '4'].includes(parent)) return { ...match, result: parent === '3' ? '父构建被终止' : '父构建失败' };
  if (['0', '1'].includes(parent) || details.some(d => d.status === '0')) {
    return { ...match, result: '等待构建完成', pending: true };
  }
  const complete = parent === '2' && details.every(d => d.status === '1' && d.packageName);
  return { ...match, result: complete ? '全部目标生成新制品' : '未确认全部生成新制品，请看各模块状态' };
}

async function follow(api, receipt, wait, timeout, errorMessage) {
  const submitted = receipt.accepted ? '已受理' : '未确认受理，禁止重提。' + (errorMessage || '');
  const deadline = Date.now() + timeout;
  let last;
  while (true) {
    try {
      last = await locate(api, receipt);
    } catch (error) {
      return { plan: receipt.plan, submitted, last, result: '历史查询异常，勿重提', error: error.message };
    }
    if (!last.pending) return { plan: receipt.plan, submitted, ...last };
    if (Date.now() >= deadline) return { plan: receipt.plan, submitted, ...last, timedOut: true };
    await wait(Math.min(defaults.pollIntervalSeconds * 1000, deadline - Date.now()));
  }
}

// 只允许 build 写 WxP。以触发评论 ID 独占创建本地回执，网络中断后可只读恢复。
export async function run(args, api = post, wait = sleep, timeout = defaults.timeoutSeconds * 1000) {
  const [command, file, id] = args;
  if (command === 'detail' && args.length === 2) return { buildLogId: file, details: await detail(api, file) };
  if (command === 'catalog' && args.length === 2) return catalog(api, withDefaults(read(file), true));
  if (command === 'inspect' && args.length === 3) {
    const input = withDefaults(read(file));
    check(Object.keys(input).every(k => ['productName', 'version', 'iteration', 'app', 'modules', 'mode', 'moduleBranch'].includes(k)),
      '请求中有不支持的字段，请核实打包范围');
    const { plan } = await resolveTarget(api, input);
    // 源码分支仅作核对，永不修改 WxP 选定的分支。提交仍逐模块复核计划里的分支和 Commit。
    const expected = input.moduleBranch ?? projectDefault(plan, 'WXP_MODULE_BRANCH', defaults.moduleBranch);
    if (input.moduleBranch !== undefined || expected) {
      check(present(expected) && plan.targets.every(t => t.branch === expected),
        '实际模块分支与预期不一致，请核对 WxP 分支配置');
    }
    save(id, plan);
    return plan;
  }
  const submit = command === 'build' && args.length === 3;
  check(submit || (command === 'status' && args.length === 2),
    '用法 catalog <request.json> | inspect <request.json> <plan.json> | build <plan.json> <comment-id> | status <comment-id> | detail <buildLogId>');
  const key = submit ? id : file;
  check(/^[a-zA-Z0-9_-]{1,100}$/.test(key), '评论 ID 无效');
  const path = `.wxp-build-${key}.json`;
  if (!submit) {
    const receipt = read(path);
    check(receipt.plan.host === host, '回执与当前环境不一致');
    return follow(api, receipt, wait, timeout);
  }
  const approved = read(file);
  const { plan, payload } = await resolveTarget(api, approved);
  check(isDeepStrictEqual(plan, approved), '目标或最新提交已变化，请重新预览并核对');
  const before = (await history(api, plan.scope)).map(row => row.id);
  const receipt = { plan, before, started: Date.now(), creator: process.env.WXP_BUILD_CREATOR || null, accepted: false };
  save(path, receipt);
  try {
    await api(build + 'batchSubBuild', payload);
  } catch (error) {
    return follow(api, receipt, wait, timeout, error.message);
  }
  // 收到明确成功响应后原子替换回执，进程中断时仍保留原始防重记录。
  receipt.accepted = true;
  save(path + '.tmp', receipt);
  renameSync(path + '.tmp', path);
  return follow(api, receipt, wait, timeout);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const output = await run(process.argv.slice(2));
    console.log(JSON.stringify(output, null, 2));
  } catch (error) {
    console.error(error.code === 'EEXIST' ? '文件或回执已存在，勿重复提交，请检查已有记录' : error.message);
    process.exitCode = 1;
  }
}
