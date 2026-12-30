import { deployEnv } from './deploy-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deploy } from '../skills/ssh-deploy/scripts/ssh-deploy.mjs';
import { remoteScript, targetFor } from '../skills/ssh-deploy/scripts/ssh.mjs';
import { wxp } from '../skills/wxp-deploy/scripts/wxp-deploy.mjs';

// 全部请求都在进程内拦截，测试不得连接真实平台或 SSH。
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-agent-'));
  const env = process.env;
  process.env = { ...env, WXP_COOKIE: 'JSESSIONID=a; JSESSIONID=b', WXP_TENANTSESSION: 'tenant',
    ...deployEnv };
  t.after(() => { process.env = env; rmSync(root, { recursive: true, force: true }); });
  const request = { target: 'frame-51980', requestId: 'comment-1',
    buildLogId: 'a'.repeat(32), branch: 'dev', commit: 'b'.repeat(40) };
  const module = 'winning-dps-df-frame', code = module + '-20261229160636';
  const gid = 'c'.repeat(32), id = 'd'.repeat(32);
  const versionId = '8'.repeat(32);
  const node = { product_version_id: versionId, id, id_group: gid, name: module, code: module, nodeip: '172.17.1.96', portnumber: '51980',
    deploytype: 'ansidepl', appid: '5198', run_status: 1, version: 'old', releaseid: 'e'.repeat(32),
    deploytime: '2026-12-17 13:49:51', check_at: '2026-12-17T13:50:50' };
  const pkg = { code, rname: code + '.zip', releaseid: 'f'.repeat(32), iteration_id: '', iteration_name: '',
    links: 'http://172.16.7.77:18081/release/' + code + '.zip?token=secret' };
  const detail = { app_name: module, product_version_buildlog_id: request.buildLogId, sub_app_name: module, commit_id: request.commit,
    commit_branch: 'dev', build_status: '1', build_pkg_Name: pkg.rname, build_pkg_size: 1024, build_pkg_url: pkg.links };
  const pre = { jdkCheckPassed: true, needCheckUpdate: true, isWxpCloudServer: false,
    useAnsibleDeployMS: true, deployState: 'UPDATEDEPL', dbPatch: { total: 0 } };
  const list = [pkg], rows = [];
  const f = { root, request, id: request.target + '.' + request.requestId, node, pkg, pre, list, rows, detail,
    input: join(root, 'request.json'), file: join(root, 'plan.json'), calls: [], writes: [], sshCalls: [] };
  const ok = data => Response.json({ code: 20000, success: true, data });
  t.mock.method(globalThis, 'fetch', async (uri, options) => {
    const url = new URL(uri), key = url.pathname.split('/').at(-1);
    const body = options.body && JSON.parse(options.body);
    f.calls.push(key);
    if (url.origin === 'https://build.example') {
      assert.equal(options.headers.Cookie, 'TENANTSESSION=tenant');
      assert.equal(options.redirect, 'error');
      const app = f.app ?? module;
      switch (key) {
        case 'queryProductWiNEXList': return ok([{ name: '测试产品', product_id: 'product' }]);
        case 'queryProductVersionListById': return ok([{ pv_branch: 'develop_datafactory', version_id: versionId }]);
        case 'queryProductAppListByVersionId': return ok(f.apps ?? [{ type: app, typeshow: '测试应用', id_app: 'app' }]);
        case 'querySubAppListByProductAppId':
          assert.equal(body.cleanCommitCache, false);
          return ok((f.modules ?? [app]).map((name, i) => ({ product_sub_app_name: name,
            product_app_id: 'app', product_version_id: versionId, product_iteration_id: '-1', product_sub_app_mapping_id: i + 1 })));
        case 'queryBuildLog': return ok(f.history ?? [{ id: detail.product_version_buildlog_id, product_version_id: versionId }]);
        case 'queryBuildDetailLog': return ok(f.details?.[body.buildLogId] ?? [detail]);
        default: throw new Error('意外构建请求');
      }
    }
    if (options.method === 'HEAD') {
      assert.equal(options.headers, undefined);
      return new Response(null, { headers: { 'Content-Length': '1024' } });
    }
    assert.equal(url.origin, deployEnv.WXP_BASE_URL);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Cookie, 'JSESSIONID=a; JSESSIONID=b');
    switch (key) {
      case 'getGroupTree':
        assert.deepEqual(body, { alignOriginal: true });
        return f.env ? f.env() : ok([{ id: gid, name: '测试分组', env_type: 'test' }]);
      case 'getNodeList':
        assert.deepEqual(body, { id_group: gid, appDeployType: 'main' });
        return ok(f.nodes ?? [node]);
      case 'findEnvByGroup':
        assert.equal(url.searchParams.get('groupId'), gid);
        return ok({ id: '9'.repeat(32), type: 'test' });
      case 'getDeployFullAddr': return ok('/winning/app/' + node.code + '/1.0.1/' + node.portnumber);
      case 'getMiddeplSelectInit': return ok({});
      case 'getPackageListEnhanced':
        assert.equal(body.iterationId, undefined);
        return ok({ appBranch: 'dev', pvBranch: 'develop_datafactory', total: f.pages ? 102 : list.length,
          list: f.pages ? f.pages[body.pageIndex] : list });
      case 'getDeployPrecheck': return ok(pre);
      case 'getDeployUpgradeLog':
      case 'getOperationLogs': return ok({ total: String(rows.length), list: rows });
      case 'deploySelectedPackage':
        f.writes.push(body);
        return f.submit ? f.submit() : ok({ nodeId: id, version: code, message: '更新部署任务已提交' });
      default: throw new Error('意外网络请求');
    }
  });
  const ssh = async ([action, input, extra]) => {
    f.sshCalls.push(action);
    if (action === 'plan') {
      const { resolveArtifact } = await import('../skills/ssh-deploy/scripts/ssh.mjs');
      const { id, info } = await resolveArtifact(input);
      return { id, request: input, info, before: { status: 'READY' } };
    }
    if (action === 'apply' && f.sshFail) throw new Error('断开');
    if (action === 'rollback') return { id: request.target + '.' + extra, status: 'SUCCEEDED', action, original: input };
    return { status: 'SUCCEEDED', id: input.id ?? input, action: 'apply' };
  };
  f.run = (...args) => deploy(args, { root, wxp, ssh });
  f.direct = (...args) => deploy(args, { root, ssh });
  f.plan = (path = f.file) => {
    writeFileSync(f.input, JSON.stringify(request));
    return f.run('plan', f.input, path);
  };
  f.apply = () => f.run('apply', f.file);
  return f;
}

test('默认优先 WxP，跨短页精确命中，部署仅受理，不调用 Web SSH 或写入凭据', async t => {
  const f = fixture(t);
  f.pages = [[], [f.pkg]];
  const plan = await f.plan();
  assert.equal(plan.channel, 'wxp');
  assert.equal((await f.apply()).status, 'SUBMITTED');
  assert.deepEqual(f.writes, [{ nodeId: f.node.id, releaseid: f.pkg.releaseid, sourceUrl: f.pkg.links,
    resourceName: f.pkg.rname, version: f.pkg.code, iterationId: '', iterationName: '', deployState: 'UPDATEDEPL',
    selectOnCloud: false, isrestart: true, isAnsibleDeploy: true, confDbUpdate: false }]);
  assert.deepEqual(f.sshCalls, []);
  assert.ok(!f.calls.some(k => /ssh|nodeStop|nodeStart/i.test(k)));
  for (const path of readdirSync(f.root, { recursive: true, withFileTypes: true })) {
    if (path.isFile()) assert.doesNotMatch(readFileSync(join(path.parentPath, path.name), 'utf8'), /JSESSIONID|secret|tenant|http:/);
  }
  await assert.rejects(f.apply(), /未决/);
  await assert.rejects(f.run('rollback', f.id, 'comment-2'), /未决/);
});

for (const [reason, change] of [
  ['缺少 Cookie', () => { delete process.env.WXP_COOKIE; delete process.env.WXP_COOKIE_FILE; }],
  ['Cookie 失效', f => { f.env = () => new Response(null, { status: 401 }); }],
  ['站点不可达', f => { f.env = () => { throw new Error('offline'); }; }],
  ['节点未登记', f => { f.nodes = [{ ...f.node, portnumber: '9999' }]; }],
  ['本地缺包', f => { f.list.length = 0; }],
  ['不支持 Ansible', f => { f.pre.useAnsibleDeployMS = false; }],
]) {
  test(reason + ' 仅在提交前降级，原请求重入不重复执行', async t => {
    const f = fixture(t);
    change(f);
    const plan = await f.plan();
    assert.equal(plan.channel, 'ssh');
    assert.ok(plan.fallback);
    assert.equal((await f.apply()).status, 'SUCCEEDED');
    await assert.rejects(f.apply(), /已有记录/);
    assert.equal((await f.run('status', f.id)).channel, 'ssh');
    assert.equal(f.sshCalls.filter(a => a === 'apply').length, 1);
    assert.equal(f.writes.length, 0);
  });
}

test('指定 SSH 跳过运维平台，指定 WxP 不自动降级', async t => {
  const f = fixture(t);
  f.request.mode = 'wxp';
  f.env = () => new Response(null, { status: 503 });
  await assert.rejects(f.plan(), /暂不可用/);
  assert.deepEqual(f.sshCalls, []);
  f.request.mode = 'ssh';
  f.calls.length = 0;
  await f.plan();
  await f.apply();
  assert.ok(f.calls.every(key => key.startsWith('query')));
});

for (const [reason, change] of [
  ['无权限', f => { f.env = () => new Response(null, { status: 403 }); }],
  ['节点歧义', f => { f.nodes = [f.node, f.node]; }],
  ['制品歧义', f => { f.list.push(f.pkg); }],
  ['地址不匹配', f => { f.pkg.links = 'https://other.example/file.zip'; }],
  ['Commit 不匹配', f => { f.detail.commit_id = 'd'.repeat(40); }],
  ['工作区产品分支不匹配', () => { process.env.WXP_PRODUCT_BRANCH = 'other'; }],
  ['数据库升级', f => { f.pre.dbPatch.total = 1; }],
  ['停机', f => { f.node.run_status = 0; }],
  ['已部署', f => { f.node.releaseid = f.pkg.releaseid; }],
]) {
  test(reason + ' 阻断且禁止降级', async t => {
    const f = fixture(t);
    change(f);
    await assert.rejects(f.plan());
    assert.deepEqual(f.sshCalls, []);
    assert.equal(f.writes.length, 0);
  });
}

test('预演后通道变化禁止用原计划提交', async t => {
  const f = fixture(t);
  await f.plan();
  f.env = () => new Response(null, { status: 503 });
  await assert.rejects(f.apply(), /重新预演/);
  assert.deepEqual(f.sshCalls, []);
  assert.equal(f.writes.length, 0);
});

test('两个并发计划互斥，发送后超时不能换请求、换入口或重发', async t => {
  const f = fixture(t);
  await f.plan();
  f.request.requestId = 'comment-2';
  const other = join(f.root, 'other.json');
  await f.plan(other);
  f.submit = () => { throw new Error('timeout'); };
  const results = await Promise.allSettled([f.apply(), f.run('apply', other)]);
  assert.equal(results.filter(r => r.value?.status === 'UNKNOWN').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.equal(f.writes.length, 1);
  f.request.mode = 'ssh';
  f.request.requestId = 'another';
  writeFileSync(f.input, JSON.stringify(f.request));
  await assert.rejects(f.direct('plan', f.input, other), /未决/);
  assert.deepEqual(f.sshCalls, []);
});

test('日志和旧进程不足以解锁，明确成功且版本及状态吻合后按原渠道收敛', async t => {
  const f = fixture(t);
  await f.plan();
  await f.apply();
  const row = { id: '1'.repeat(32), nodeId: f.node.id, operetaType: 'deploy', version: f.pkg.code,
    operatetime: '2026-12-30T12:59:00', content: '更新部署' };
  f.rows.push(row);
  const status = () => f.run('status', f.id);
  assert.equal((await status()).status, 'UNKNOWN');
  Object.assign(f.node, { releaseid: f.pkg.releaseid, version: f.pkg.code, deploytime: '2026-12-30 13:00:00', check_at: '2026-12-30T13:01:00' });
  assert.equal((await status()).status, 'UNKNOWN');
  row.content = '升级结果:成功,查询更新数据库后节点信息';
  assert.equal((await status()).status, 'SUCCEEDED');
  await assert.rejects(f.run('rollback', f.id, 'comment-3'), /WxP 回滚/);
  await assert.rejects(f.apply(), /已有记录/);
  assert.deepEqual(f.sshCalls, []);
});

test('SSH 断连后禁止换通道，原 ID 续查成功才解锁，历史状态走 SSH', async t => {
  const f = fixture(t);
  assert.equal((await f.run('status', 'frame-51980.legacy')).channel, 'ssh');
  f.request.mode = 'ssh';
  await f.plan();
  f.sshFail = true;
  assert.equal((await f.apply()).status, 'UNKNOWN');
  f.request.mode = 'auto';
  await assert.rejects(f.plan(), /未决/);
  assert.equal((await f.run('status', f.id)).status, 'SUCCEEDED');
  await assert.rejects(f.apply(), /已有记录/);
});

test('同一制品成功后换评论、换通道仍禁止再次部署', async t => {
  const f = fixture(t);
  f.request.mode = 'ssh';
  await f.plan();
  await f.apply();
  f.request.mode = 'wxp';
  f.request.requestId = 'new-comment';
  await assert.rejects(f.plan(join(f.root, 'another.json')), /同一|重复部署/);
  assert.equal(f.writes.length, 0);
});

test('提交接口 503 不能误判为提交前不可用，换 ID 也阻断', async t => {
  const f = fixture(t);
  f.submit = () => new Response(null, { status: 503 });
  await f.plan();
  assert.equal((await f.apply()).status, 'UNKNOWN');
  f.request.requestId = 'new-comment';
  await assert.rejects(f.plan(), /未决/);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.sshCalls, []);
});

test('已知未决日志、伪造计划均阻止写入', async t => {
  const f = fixture(t);
  await f.plan();
  const plan = JSON.parse(readFileSync(f.file));
  plan.channel = 'ssh';
  writeFileSync(f.file, JSON.stringify(plan));
  await assert.rejects(f.apply(), /通道或制品/);
  f.rows.push({ nodeId: f.node.id, id: '9'.repeat(32), operetaType: 'deploy',
    version: f.pkg.code, operatetime: '2026-12-30T12:00:00' });
  await assert.rejects(f.plan(), /未核实部署/);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.sshCalls, []);
});

test('两个实际 CLI 均可加载，独立安装时从受信目录找到共享入口', () => {
  const env = { ...process.env, DEPLOY_SSH_DIR: fileURLToPath(new URL('../skills/ssh-deploy/', import.meta.url)) };
  for (const skill of ['ssh-deploy', 'wxp-deploy']) {
    const cli = fileURLToPath(new URL('../skills/' + skill + '/scripts/' + skill + '.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli], { env, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stderr).error, /用法/);
  }
});

test('SSH 成功后只按原 ID 回滚一次，再次回滚和复用旧计划均被拦截', async t => {
  const f = fixture(t);
  f.request.mode = 'ssh';
  await f.plan();
  await f.apply();
  const result = await f.run('rollback', f.id, 'rollback-1');
  assert.equal(result.channel, 'ssh');
  assert.equal(result.id, 'frame-51980.rollback-1');
  assert.equal(result.original, f.id);
  await assert.rejects(f.run('rollback', f.id, 'rollback-1'), /已有记录/);
  await assert.rejects(f.run('rollback', f.id, 'rollback-2'), /后续操作/);
  await assert.rejects(f.apply(), /已有记录/);
  assert.equal(f.sshCalls.filter(a => a === 'rollback').length, 1);
});

test('运维端写入前失败可重新预演，保持相同请求 ID 选择 SSH', async t => {
  const f = fixture(t);
  const native = await f.plan();
  f.env = () => new Response(null, { status: 503 });
  await assert.rejects(f.apply(), /重新预演/);
  const path = join(f.root, 'fallback.json');
  const fallback = await f.plan(path);
  assert.equal(fallback.id, native.id);
  assert.equal(fallback.channel, 'ssh');
  await f.run('apply', path);
  assert.equal(f.sshCalls.filter(a => a === 'apply').length, 1);
  assert.equal(f.writes.length, 0);
});

function resolveRequest(f, input) {
  writeFileSync(f.input, JSON.stringify(input));
  return f.run('resolve', f.input);
}

test('中文显示名和应用编码解析到同一目标，只有应用时列候选而不选最新包', async t => {
  const f = fixture(t);
  for (const app of ['测试应用', f.node.code]) {
    const r = await resolveRequest(f, { app });
    assert.equal(r.ready, false);
    assert.equal(r.target, 'frame-51980');
    assert.equal(r.candidates[0].packageName, f.pkg.rname);
    assert.deepEqual(r.targets[0].channels, ['wxp', 'ssh']);
    assert.notEqual(r.scope.groupId, r.scope.envId);
    await assert.rejects(f.run('plan', f.input, f.file), /不唯一/);
  }
  assert.deepEqual(f.sshCalls, []);
  assert.deepEqual(f.writes, []);
});

test('完整前端包名反查成功历史，只选择配置站点，不要求前端实例端口', async t => {
  const f = fixture(t);
  f.app = 'winning-dps-df-dataintegration-web';
  const packageName = f.app + '-20261230165427.zip';
  Object.assign(f.detail, { app_name: f.app, sub_app_name: f.app, build_pkg_Name: packageName,
    build_pkg_url: 'http://172.16.7.77:18081/release/' + packageName });
  const result = await resolveRequest(f, { packageName, requestId: 'comment-web' });
  assert.equal(result.ready, true);
  assert.equal(result.fact.buildLogId, f.request.buildLogId);
  assert.equal(result.target, 'dataintegration-web');
  assert.equal(result.targets[0].path, '/winning/app/html/webui-integration');
  assert.deepEqual(result.targets[0].channels, ['ssh']);
  assert.equal(f.sshCalls.length, 0);
  const plan = await f.run('plan', f.input, f.file);
  assert.equal(plan.channel, 'ssh');
  assert.equal(plan.request.packageName, packageName);
  assert.equal((await f.apply()).status, 'SUCCEEDED');
  await assert.rejects(resolveRequest(f, { packageName, mode: 'wxp' }), /未登记/);
});

test('从 WxP 动态选择另一服务器上没有 SSH 登记的应用和端口，按原 ID 续查', async t => {
  const f = fixture(t);
  process.env.DEPLOY_SERVER = '192.0.2.17';
  delete process.env.DEPLOY_SSH_TARGETS;
  f.app = 'new-service';
  Object.assign(f.node, { code: f.app, name: f.app, nodeip: process.env.DEPLOY_SERVER, portnumber: '7766' });
  const code = f.app + '-20261229160636';
  Object.assign(f.pkg, { code, rname: code + '.zip', links: 'http://172.16.7.77:18081/release/' + code + '.zip' });
  Object.assign(f.detail, { app_name: f.app, sub_app_name: f.app, build_pkg_Name: f.pkg.rname, build_pkg_url: f.pkg.links });
  f.submit = () => Response.json({ code: 20000, success: true, data: { nodeId: f.node.id, version: code, message: '更新部署任务已提交' } });
  const r = await resolveRequest(f, { app: f.app, buildLogId: f.request.buildLogId, requestId: 'c' });
  assert.equal(r.target, 'new-service-7766');
  assert.deepEqual(r.targets[0].channels, ['wxp']);
  const plan = await f.run('plan', f.input, f.file);
  assert.equal(plan.channel, 'wxp');
  assert.equal((await f.apply()).status, 'SUBMITTED');
  assert.equal((await f.run('status', plan.id)).status, 'UNKNOWN');
  assert.deepEqual(f.sshCalls, []);
});

test('多端口需要明确选择，不能混入不同服务器的实例', async t => {
  const f = fixture(t);
  f.nodes = [f.node, { ...f.node, id: '5'.repeat(32), portnumber: '51800' },
    { ...f.node, nodeip: '192.0.2.2', portnumber: '51981' }];
  const input = { app: '测试应用', buildLogId: f.request.buildLogId, requestId: 'c' };
  const r = await resolveRequest(f, input);
  assert.equal(r.ready, false);
  assert.deepEqual(r.targets.map(x => x.port), [51980, 51800]);
  await assert.rejects(f.run('plan', f.input, f.file), /不唯一/);
  assert.equal((await resolveRequest(f, { ...input, target: 'frame-51800' })).ready, true);
  await assert.rejects(resolveRequest(f, { ...input, target: 'frame-51981' }), /未登记/);
});

test('组合应用反查模块，跳过复用记录后只接受原始成功包', async t => {
  const f = fixture(t);
  f.app = f.detail.app_name = 'combo';
  f.modules = [f.node.code, 'other'];
  const id = '0'.repeat(32);
  f.history = [id, f.request.buildLogId].map(id => ({ id, product_version_id: f.node.product_version_id }));
  f.details = { [id]: [{ ...f.detail, product_version_buildlog_id: id, build_status: '7' }] };
  const r = await resolveRequest(f, { packageName: f.pkg.rname });
  assert.equal(r.fact.buildLogId, f.request.buildLogId);
  assert.equal(r.identity.app, 'combo');
  await assert.rejects(resolveRequest(f, { app: 'combo' }), /请明确应用模块/);
  await assert.rejects(resolveRequest(f, { app: 'combo', module: f.node.code, buildLogId: id }), /原始成功/);
});

for (const [name, change] of [
  ['分组重名', f => { f.env = () => Response.json({ code: 20000, success: true,
    data: [1, 2].map(() => ({ id: f.node.id_group, name: '测试分组', env_type: 'test' })) }); }],
  ['非测试环境', f => { f.env = () => Response.json({ code: 20000, success: true,
    data: [{ id: f.node.id_group, name: '测试分组', env_type: 'prod' }] }); }],
  ['错分组', f => { f.node.id_group = '3'.repeat(32); }],
  ['版本不符', f => { f.node.product_version_id = '7'.repeat(32); }],
  ['端口被其他应用占用', f => { f.node.name = f.node.code = 'another'; }],
  ['同名应用', f => { f.apps = [1, 2].map(() => ({ type: f.node.code, id_app: 'app' })); }],
  ['伪造主机', f => { f.request.server = '192.0.2.5'; }],
  ['包名错误', f => { f.request.packageName = f.node.code + '-20260101010101.zip'; }],
  ['缺少运维基址', () => { delete process.env.WXP_BASE_URL; }],
  ['非法运维基址', () => { process.env.WXP_BASE_URL = 'https://user@ops.example/'; }],
  ['非法 SSH 目录', () => { process.env.DEPLOY_APP_ROOT = '/tmp/../other'; }],
  ['缺少制品源', () => { delete process.env.WXP_ARTIFACT_ORIGINS; }],
]) {
  test(name + ' 不得写入或降级 SSH', async t => {
    const f = fixture(t);
    change(f);
    await assert.rejects(f.plan());
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.sshCalls, []);
  });
}

test('跨服务器切换不能复用旧计划，独立实例互不阻塞', async t => {
  const f = fixture(t);
  await f.plan();
  process.env.DEPLOY_SERVER = '192.0.2.22';
  await assert.rejects(f.apply(), /配置已变化/);
  assert.deepEqual(f.writes, []);
  process.env.DEPLOY_SERVER = deployEnv.DEPLOY_SERVER;
  await f.apply();
  process.env.DEPLOY_SERVER = f.node.nodeip = '192.0.2.22';
  const other = await f.plan(join(f.root, 'new.json'));
  assert.equal(other.previous, null);
  assert.equal(other.scope.server, '192.0.2.22');
});

test('检测到旧版索引必须先核清未决记录', async t => {
  const f = fixture(t);
  const legacy = join(f.root, '96', 'frame-51980');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'head'), JSON.stringify(f.id));
  await assert.rejects(f.plan(), /旧版部署索引/);
  assert.deepEqual(f.writes, []);
});

test('默认 SSH 使用新目录和健康检查地址，不回退原环境，也不带会话', async t => {
  const f = fixture(t);
  Object.assign(process.env, { DEPLOY_SERVER: '192.0.2.21', DEPLOY_APP_ROOT: '/srv/apps', DEPLOY_LOG_ROOT: '/srv/logs',
    DEPLOY_APP_VERSION: '2.0', DEPLOY_WEB_PORT: '9988', DEPLOY_MODE: 'ssh' });
  const plan = await f.plan();
  assert.equal(plan.channel, 'ssh');
  assert.ok(!f.calls.includes('getGroupTree'));
  const script = name => remoteScript({ action: 'plan', target: targetFor(name), id: name + '.1' });
  const web = script('dataintegration-web');
  assert.ok(web.includes("server='192.0.2.21'") && web.includes("web_port='9988'"));
  assert.ok(web.includes("home='/srv/apps/html'"));
  assert.doesNotMatch(web, /172\.17\.1\.96|\/winning\/app|JSESSIONID|tenant/);
  const backend = script('frame-51980');
  assert.ok(backend.includes("home='/srv/apps/winning-dps-df-frame/2.0/51980'"));
  assert.ok(backend.includes("log_root='/srv/logs'"));
});
