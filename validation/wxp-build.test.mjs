import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../skills/wxp-build/scripts/wxp-build.mjs';

// 模拟 WxP 页面接口。每条测试独占临时工作目录，绝不向真实 WxP 发送请求。
function fixture(t, options = {}) {
  const env = process.env;
  process.env = { ...env };
  for (const key of ['WXP_PRODUCT_NAME', 'WXP_PRODUCT_BRANCH', 'WXP_ITERATION', 'WXP_MODULE_BRANCH', 'WXP_APP_PREFIX']) {
    delete process.env[key];
  }
  t.after(() => { process.env = env; });
  const old = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'wxp-build-'));
  process.chdir(dir);
  t.after(() => {
    process.chdir(old);
    rmSync(dir, { recursive: true });
  });
  const request = { productName: '平台', version: 'develop', iteration: '-1', app: '框架', ...options };
  writeFileSync('input.json', JSON.stringify(request));
  const state = { calls: [], writes: [], ids: ['new'], commit: 'abc', parent: '2', status: '1', pkg: 'new.zip' };
  const api = async (path, body) => {
    const method = path.split('/').at(-1);
    state.calls.push(method);
    switch (method) {
      case 'queryProductWiNEXList': return { data: [{ name: '平台', product_id: 'p' }] };
      case 'queryProductVersionListById': return { data: [{ pv_branch: 'develop', version_id: 'v' }] };
      case 'queryIneratorListByVersionId': return { data: [{ iteration_name: '版本一', id: 'i' }] };
      case 'queryTenantListByIterationId': return { data: [] };
      case 'queryProductAppListByVersionId':
        return { data: state.apps ?? [{ typeshow: '框架', type: 'frame', id_app: 'a', appType: 'WINNING_MS' }] };
      case 'queryDefBuildToolByPverionId': return { data: 'tekton' };
      case 'queryDefBuildLightPackageByPversionId': return { data: '0' };
      case 'querySubAppListByProductAppId': {
        assert.equal(body.cleanCommitCache, true);
        const name = body.paginationInfo.pageIndex === 0 ? 'frame' : 'web';
        return { paginationInfo: { pageCount: state.multi ? '2' : '1' }, data: [{
          product_app_id: 'a', product_version_id: 'v', product_iteration_id: body.iteraterId,
          product_sub_app_id: name, product_sub_app_name: name, product_sub_app_mapping_id: name + '-mapping',
          product_sub_app_branch: 'dev', gitCommitRecord: { commitId: state.commit },
          showAppPkg: { url: 'private-old.zip' }, otherField: null,
        }] };
      }
      case 'queryBuildLog': {
        const ids = state.writes.length ? [...state.ids, 'old'] : ['old'];
        const now = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
        return { data: ids.map(id => ({ id, product_version_id: 'v', create_time: now,
          create_by: process.env.WXP_BUILD_CREATOR || 'builder', product_iteration_id: 'i', build_status: state.parent })) };
      }
      case 'batchSubBuild':
        state.writes.push(body);
        if (state.disconnect) throw new Error('断连');
        return { data: null };
      case 'queryBuildDetailLog':
        assert.notEqual(body.buildLogId, 'old');
        return { data: (state.multi ? ['frame', 'web'] : ['frame']).map(name => ({
          product_version_buildlog_id: body.buildLogId, app_name: 'frame', sub_app_name: name,
          commit_branch: 'dev', commit_id: state.actual || state.commit, build_pkg_Name: state.pkg,
          build_status: name === 'web' ? '2' : state.status,
          ...state.detailFields,
        })) };
      default: throw new Error('意外接口 ' + path);
    }
  };
  state.api = api;
  state.inspect = () => run(['inspect', 'input.json', 'plan.json'], api);
  state.build = (timeout = 0, wait) => run(['build', 'plan.json', 'comment'], api, wait, timeout);
  state.statusQuery = () => run(['status', 'comment'], api, undefined, 0);
  return state;
}

test('受管 Agent 只绑定打包 Skill，不参与 Squad 和自动触发', () => {
  const manifest = JSON.parse(readFileSync(new URL('../workspace-config/provisioning.json', import.meta.url)));
  const agents = manifest.agents.filter(a => a.name === 'WxP Build Agent');
  assert.equal(agents.length, 1);
  assert.deepEqual(agents[0].skills, ['wxp-build']);
  assert.equal(manifest.managed_skills.filter(s => s === 'wxp-build').length, 1);
  assert.ok(!manifest.squad.members.some(m => m.name === agents[0].name));
  assert.ok(!manifest.autopilots.some(a => a.agent === agents[0].name));
});

test('catalog 未指定版本时只读返回实时版本清单', async t => {
  const f = fixture(t);
  writeFileSync('catalog.json', JSON.stringify({ productName: '平台' }));
  const result = await run(['catalog', 'catalog.json'], f.api);
  assert.deepEqual(result, { productName: '平台', versions: ['develop'] });
  assert.deepEqual(f.calls, ['queryProductWiNEXList', 'queryProductVersionListById']);
  assert.equal(f.writes.length, 0);
});

test('默认产品与分支可用于空清单和后端简称，正式计划保存完整范围', async t => {
  const f = fixture(t);
  Object.assign(process.env, { WXP_PRODUCT_NAME: '平台', WXP_PRODUCT_BRANCH: 'develop',
    WXP_ITERATION: '-1', WXP_APP_PREFIX: 'winning-dps-df-', WXP_MODULE_BRANCH: 'dev' });
  f.apps = [
    { typeshow: 'DF-数据集成', type: 'winning-dps-df-datatransfer', id_app: 'other' },
    { typeshow: 'DF-集成调度-Web', type: 'winning-dps-df-dataintegration-web', id_app: 'web' },
    { typeshow: 'DF-集成调度', type: 'winning-dps-df-dataintegration', id_app: 'a' },
  ];
  writeFileSync('input.json', '{}');
  const list = await run(['catalog', 'input.json'], f.api);
  assert.equal(list.apps.length, 3);
  writeFileSync('input.json', JSON.stringify({ app: 'dataintegration' }));
  const p = await f.inspect();
  assert.deepEqual([p.productName, p.version, p.iteration, p.app, p.mode],
    ['平台', 'develop', '-1', 'winning-dps-df-dataintegration', 'normal']);
  assert.equal(f.writes.length, 0);
});

test('显式产品不继承其他产品的默认版本，显式版本、迭代和源码分支优先', async t => {
  const f = fixture(t, { iteration: '版本一', moduleBranch: 'dev' });
  Object.assign(process.env, { WXP_PRODUCT_NAME: '其他产品', WXP_PRODUCT_BRANCH: 'other',
    WXP_ITERATION: 'other', WXP_MODULE_BRANCH: 'other' });
  writeFileSync('catalog.json', JSON.stringify({ productName: '平台' }));
  assert.equal((await run(['catalog', 'catalog.json'], f.api)).version, undefined);
  assert.equal((await f.inspect()).iteration, '版本一');
  assert.equal(f.writes.length, 0);
});

test('默认源码分支不匹配时不生成计划，禁止自动切分支', async t => {
  const f = fixture(t);
  Object.assign(process.env, { WXP_PRODUCT_NAME: '平台', WXP_PRODUCT_BRANCH: 'develop', WXP_MODULE_BRANCH: 'main' });
  await assert.rejects(f.inspect(), /实际模块分支/);
  assert.equal(f.writes.length, 0);
});

test('catalog 按版本和迭代返回应用及默认构建工具', async t => {
  const f = fixture(t);
  writeFileSync('catalog.json', JSON.stringify({ productName: '平台', version: 'develop', iteration: '版本一' }));
  const result = await run(['catalog', 'catalog.json'], f.api);
  assert.deepEqual(result, {
    productName: '平台', versions: ['develop'], version: 'develop', iteration: '版本一',
    defaultBuildTool: 'tekton', apps: [{ name: '框架', code: 'frame', appType: 'WINNING_MS' }],
  });
  assert.ok(!f.calls.includes('querySubAppListByProductAppId'));
  assert.ok(!f.calls.includes('queryDefBuildLightPackageByPversionId'));
  assert.equal(f.writes.length, 0);
});

test('catalog 拒绝脱离版本指定迭代', async t => {
  const f = fixture(t);
  writeFileSync('catalog.json', JSON.stringify({ productName: '平台', iteration: '版本一' }));
  await assert.rejects(run(['catalog', 'catalog.json'], f.api), /必须指定版本/);
  assert.equal(f.calls.length, 0);
});

test('普通构建保留原始模块对象，轮询到新包，回执不含旧包地址', async t => {
  const f = fixture(t);
  const plan = await f.inspect();
  assert.equal(f.writes.length, 0);
  assert.equal(plan.targets[0].branch, 'dev');
  f.status = '0';
  f.parent = '1';
  const result = await f.build(1000, async () => { f.parent = '2'; f.status = '1'; });
  assert.equal(result.result, '全部目标生成新制品');
  assert.equal(result.details[0].build_pkg_Name, 'new.zip');
  assert.equal(result.details[0].packageName, 'new.zip');
  assert.equal(result.buildLogId, 'new');
  assert.equal(f.writes.length, 1);
  const { productVersionSubAppVOList: [row], ...body } = f.writes[0];
  assert.deepEqual(body, { product_version_id: 'v', iteraterId: '-1', soid: '-1',
    forceBuild: false, buildFullPkg: false, buildToolsName: 'tekton' });
  assert.equal(row.otherField, null);
  assert.equal(row.showAppPkg.url, 'private-old.zip');
  assert.equal(row.generateLightPkg, false);
  assert.ok(!readFileSync('.wxp-build-comment.json', 'utf8').includes('private-old'));
});

// 同时存在两个名字时，构建回执和独立历史查询必须选中同一列。
for (const type of ['WINNING_WEB', 'WINNING_MS']) {
  test(type + ' 构建、续查、单查按应用类型选择包名和大小', async t => {
    const f = fixture(t);
    f.apps = [{ typeshow: '框架', type: 'frame', id_app: 'a', appType: type }];
    const version = 'frame-20261230181025';
    f.detailFields = { app_pkg_version: version, app_pkg_url: 'https://example.invalid/' + version + '.zip',
      create_time: '2026-12-30 18:05:26', finish_time: '2026-12-30 18:10:25', build_pkg_size: 111 };
    Object.assign(process.env, { WXP_PRODUCT_NAME: '平台', WXP_PRODUCT_BRANCH: 'develop' });
    await f.inspect();
    for (const r of [await f.build(), await f.statusQuery(), await run(['detail', 'new'], f.api)]) {
      const [row] = r.details;
      assert.equal(row.app_pkg_version, version);
      assert.equal(row.build_pkg_Name, 'new.zip');
      assert.equal(row.packageName, type === 'WINNING_WEB' ? version + '.zip' : 'new.zip');
      assert.equal(row.size, type === 'WINNING_WEB' ? null : 111);
      assert.equal(row.moduleSize, 111);
      assert.doesNotMatch(JSON.stringify(row), /https:|app_pkg_url/);
    }
    assert.equal(f.writes.length, 1);
  });
}

test('前端旧组合包不得标为本次交付，仍展示两列供核对', async t => {
  const f = fixture(t);
  f.apps = [{ typeshow: '框架', type: 'frame', id_app: 'a', appType: 'WINNING_WEB' }];
  f.detailFields = { app_pkg_version: 'frame-20261225173616', app_pkg_url: 'https://example.invalid/frame-20261225173616.zip',
    create_time: '2026-12-30 16:54:07', finish_time: '2026-12-30 16:58:55' };
  await f.inspect();
  const r = await f.build();
  assert.equal(r.details[0].packageName, null);
  assert.match(r.details[0].result, /同期组合应用包/);
  assert.notEqual(r.result, '全部目标生成新制品');
});

test('指定迭代和强制模式，处理多页模块及部分失败', async t => {
  const f = fixture(t, { iteration: '版本一', mode: 'force', modules: ['frame', 'web'] });
  f.multi = true;
  await f.inspect();
  const result = await f.build();
  assert.ok(f.calls.includes('queryTenantListByIterationId'));
  assert.equal(f.writes[0].forceBuild, true);
  assert.equal(f.writes[0].iteraterId, 'i');
  assert.equal(f.writes[0].productVersionSubAppVOList.length, 2);
  assert.equal(result.details[1].result, '构建失败');
  assert.notEqual(result.result, '全部目标生成新制品');
});

test('多模块缺少选择时停止', async t => {
  const f = fixture(t);
  f.multi = true;
  await assert.rejects(f.inspect(), /frame、web/);
  assert.equal(f.writes.length, 0);
});

test('拒绝未支持的租户参数，避免静默按默认范围打包', async t => {
  const f = fixture(t, { soid: 'tenant' });
  await assert.rejects(f.inspect(), /不支持的字段/);
  assert.equal(f.calls.length, 0);
});

test('HTTP 200 仍需校验认证和业务码，不将原始响应写入错误', async t => {
  // 使用独立模块实例和模拟 fetch，避免读取或发送真实认证。
  const old = { ...process.env };
  t.after(() => { process.env = old; });
  process.env = { ...old, WXP_TENANTSESSION: 'mock-key', WXP_API_HOST: 'https://wxp.invalid' };
  const cli = await import('../skills/wxp-build/scripts/wxp-build.mjs?mock');
  let body = { success: false, code: 'AUTH_EXPIRED', message: 'private' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    // 即使继承了旧地址，构建会话也只能发往 Skill 内固定的站点。
    assert.equal(url, 'https://wxpcpp.winning.com.cn:2443/api/v1/ops/productbuildlog/queryBuildDetailLog');
    assert.equal(options.headers.Cookie, 'TENANTSESSION=mock-key');
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { buildLogId: 'sample' });
    return Response.json(body);
  });
  await assert.rejects(cli.run(['detail', 'sample']), /认证失效/);
  body = { success: true, code: 50000, message: 'private' };
  await assert.rejects(cli.run(['detail', 'sample']), error =>
    error.message.includes('50000') && !error.message.includes('private'));
});

test('预览后提交变化时不写入', async t => {
  const f = fixture(t);
  await f.inspect();
  f.commit = 'changed';
  await assert.rejects(f.build(), /已变化/);
  assert.equal(f.writes.length, 0);
});

test('断连和超时后可只读恢复，同一评论不重复写入', async t => {
  const f = fixture(t);
  await f.inspect();
  f.disconnect = true;
  f.ids = [];
  const result = await f.build();
  assert.ok(result.timedOut);
  assert.match(result.submitted, /未确认/);
  f.ids = ['recovered'];
  const recovered = await f.statusQuery();
  assert.equal(recovered.candidate.buildLogId, 'recovered');
  assert.match(recovered.submitted, /未确认/);
  assert.equal(recovered.buildLogId, undefined);
  await assert.rejects(f.build(), { code: 'EEXIST' });
  assert.equal(f.writes.length, 1);
});

test('断连后即使存在完全一致的成功历史也只能列为候选', async t => {
  const f = fixture(t);
  await f.inspect();
  f.disconnect = true;
  for (const result of [await f.build(), await f.statusQuery()]) {
    assert.match(result.result, /仅供核对候选/);
    assert.equal(result.candidate.buildLogId, 'new');
    assert.equal(result.details, undefined);
  }
  assert.equal(f.writes.length, 1);
});

test('已受理构建等待超时，续查保留受理状态和构建 ID', async t => {
  const f = fixture(t);
  await f.inspect();
  f.parent = '1';
  f.status = '0';
  const initial = await f.build();
  assert.equal(initial.timedOut, true);
  assert.equal(initial.buildLogId, 'new');
  f.parent = '2';
  f.status = '1';
  const result = await f.statusQuery();
  assert.equal(result.submitted, '已受理');
  assert.equal(result.buildLogId, initial.buildLogId);
  assert.equal(result.result, '全部目标生成新制品');
  assert.equal(f.writes.length, 1);
});

test('并发候选不取最新一条', async t => {
  const f = fixture(t);
  await f.inspect();
  f.ids = ['first', 'second'];
  assert.deepEqual((await f.build()).candidates, f.ids);
});

test('实际提交不同，保留实际值并提示核实', async t => {
  const f = fixture(t);
  await f.inspect();
  f.actual = 'other';
  const result = await f.build();
  assert.match(result.result, /Commit 未核实/);
  assert.equal(result.details[0].commit, 'other');
});

for (const [status, pkg, expected] of [
  ['7', 'old.zip', /本次未执行/], ['1', '', /缺少包名/], ['3', null, /已取消/],
  ['4', null, /构建超时/], ['5', null, /构建异常/], ['6', null, /未构建/], ['9', null, /未知状态/],
]) {
  test(`明细 ${status} / ${pkg} 不计为新包`, async t => {
    const f = fixture(t);
    await f.inspect();
    Object.assign(f, { status, pkg });
    const result = await f.build();
    assert.notEqual(result.result, '全部目标生成新制品');
    assert.match(result.details[0].result, expected);
  });
}

test('构建只认直接会话，不回退至本机文件', async t => {
  const env = process.env;
  const dir = mkdtempSync(join(tmpdir(), 'wxp-auth-'));
  t.after(() => { process.env = env; rmSync(dir, { recursive: true }); });
  const file = join(dir, 'session');
  process.env = { ...env, WXP_TENANTSESSION: 'env-key', WXP_TENANTSESSION_FILE: file };
  const cookies = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    cookies.push(options.headers.Cookie);
    return Response.json({ success: true, code: 20000, data: [] });
  });
  const detail = () => run(['detail', 'sample']);
  await detail();
  delete process.env.WXP_TENANTSESSION;
  writeFileSync(file, '\uFEFFfile-key\r\n');
  await assert.rejects(detail(), /WXP_TENANTSESSION/);
  process.env.WXP_TENANTSESSION = 'key\r\nother';
  await assert.rejects(detail(), /WXP_TENANTSESSION/);
  assert.deepEqual(cookies, ['TENANTSESSION=env-key']);
});

test('从 Skill 读取当前产品的默认前缀、源码分支和迭代，显式覆盖优先', async t => {
  const f = fixture(t);
  Object.assign(process.env, { WXP_PRODUCT_NAME: 'WiNEX数据平台', WXP_PRODUCT_BRANCH: 'develop_datafactory' });
  const api = async (path, body) => {
    if (path.endsWith('/queryProductWiNEXList')) return { data: [{ name: 'WiNEX数据平台', product_id: 'p' }] };
    if (path.endsWith('/queryProductVersionListById')) return { data: [{ pv_branch: 'develop_datafactory', version_id: 'v' }] };
    return f.api(path, body);
  };
  f.apps = [{ typeshow: '框架', type: 'winning-dps-df-frame', id_app: 'a' }];
  writeFileSync('input.json', JSON.stringify({ app: 'frame' }));
  const plan = await run(['inspect', 'input.json', 'plan.json'], api);
  assert.equal(plan.app, 'winning-dps-df-frame');
  assert.equal(plan.iteration, '-1');
  assert.equal(plan.mode, 'normal');
  process.env.WXP_MODULE_BRANCH = 'release';
  await assert.rejects(run(['inspect', 'input.json', 'other.json'], api), /实际模块分支/);
  assert.equal(f.writes.length, 0);
});
