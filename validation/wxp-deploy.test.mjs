import { deployEnv } from './deploy-env.mjs';
import { binding, registered, sshSettings, artifactOrigins } from '../skills/ssh-deploy/scripts/config.mjs';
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
    f.calls.push(key);
    if (f.web && (url.pathname.startsWith('/cluster/') || url.pathname.startsWith('/webui-'))) return f.web(url, options);
    const body = options.body && JSON.parse(options.body);
    if (url.origin === 'https://wxpcpp.winning.com.cn:2443') {
      assert.equal(options.headers.Cookie, 'TENANTSESSION=tenant');
      assert.equal(options.redirect, 'error');
      const app = f.app ?? module;
      switch (key) {
        case 'queryProductWiNEXList': return ok([{ name: '测试产品', product_id: 'product' }]);
        case 'queryProductVersionListById': return ok([{ pv_branch: 'develop_datafactory', version_id: versionId }]);
        case 'queryProductAppListByVersionId': return ok(f.apps ?? [{ type: app, typeshow: '测试应用', id_app: 'app',
          appType: f.appType ?? 'WINNING_MS' }]);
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
    assert.equal(url.origin, 'http://172.16.7.77:8089');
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

test('明确指定 SSH 时按前端模块包选择站点，不要求前端实例端口', async t => {
  const f = fixture(t);
  f.appType = 'WINNING_WEB';
  f.app = 'winning-dps-df-dataintegration-web';
  const packageName = f.app + '-20261230165427.zip';
  Object.assign(f.detail, { app_name: f.app, sub_app_name: f.app, build_pkg_Name: packageName,
    build_pkg_url: 'http://172.16.7.77:18081/release/' + packageName });
  const result = await resolveRequest(f, { packageName, requestId: 'comment-web', mode: 'ssh' });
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
  assert.ok(!f.calls.includes('getNodeList'));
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
  ['非法 SSH 目录', () => { process.env.DEPLOY_APP_ROOT = '/tmp/../other'; }],
  ['显式制品源为空', () => { process.env.WXP_ARTIFACT_ORIGINS = ''; }],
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

for (const key of ['WXP_API_HOST', 'WXP_BASE_URL']) {
  test(key + ' 旧变量不能改变请求站点或历史摘要', async t => {
    const f = fixture(t);
    const target = targetFor('frame-51980'), hash = binding(target);
    process.env[key] = 'https://untrusted.invalid';
    assert.equal(binding(target), hash);
    assert.equal((await f.plan()).channel, 'wxp');
  });
}

test('Deploy 六个直接变量即可预演，默认配置迁移保持旧实例摘要，其他服务器无默认目标', async t => {
  const f = fixture(t);
  const { WXP_PRODUCT_NAME, WXP_PRODUCT_BRANCH, WXP_GROUP_NAME,
    DEPLOY_SERVER, WXP_TENANTSESSION, WXP_COOKIE } = process.env;
  process.env = { WXP_PRODUCT_NAME, WXP_PRODUCT_BRANCH, WXP_GROUP_NAME,
    DEPLOY_SERVER, WXP_TENANTSESSION, WXP_COOKIE };
  const target = targetFor('frame-51980');
  const hash = binding(target);
  assert.equal(registered().length, 4);
  assert.equal(sshSettings(target).sshPort, 22);
  assert.equal(sshSettings(targetFor('dataintegration-web')).webPort, 8888);
  assert.equal(artifactOrigins().length, 2);
  assert.equal((await f.plan()).channel, 'wxp');
  Object.assign(process.env, { DEPLOY_MODE: 'auto', DEPLOY_APP_VERSION: '1.0.1', WXP_ITERATION: '-1',
    DEPLOY_SSH_TARGETS: JSON.stringify(registered().map(({ name, ...rest }) => rest)) });
  assert.equal(binding(target), hash);
  process.env.DEPLOY_WEB_PORT = '9000';
  assert.notEqual(binding(target), hash);
  delete process.env.DEPLOY_SSH_TARGETS;
  process.env.DEPLOY_SERVER = '192.0.2.11';
  assert.deepEqual(registered(), []);
});

test('仅有旧运维 Cookie 路径不能通过平台认证', async t => {
  const f = fixture(t);
  const path = join(f.root, 'old-cookie');
  writeFileSync(path, 'JSESSIONID=a; JSESSIONID=b');
  process.env.WXP_COOKIE_FILE = path;
  delete process.env.WXP_COOKIE;
  f.request.mode = 'auto';
  await assert.rejects(f.plan(), /WXP_COOKIE/);
  f.request.mode = 'wxp';
  await assert.rejects(f.plan(), /WXP_COOKIE/);
  assert.ok(!f.calls.includes('getGroupTree'));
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

// 模拟 Pango 的页面会话和两步确认。所有网络请求都被 fixture 拦截。
function webFixture(t) {
  const f = fixture(t);
  f.appType = 'WINNING_WEB';
  f.app = 'winning-dps-df-dataintegration-web';
  const old = f.app + '-20261225173616', code = f.app + '-20261230181025';
  const moduleZip = f.app + '-20261230180548.zip', base = 'http://172.16.7.77:18081/release/';
  Object.assign(f.detail, { app_name: f.app, sub_app_name: f.app, build_pkg_Name: moduleZip,
    build_pkg_url: base + moduleZip, app_pkg_version: code, app_pkg_url: base + code + '.zip',
    create_time: '2026-12-30 18:05:26', finish_time: '2026-12-30 18:10:25' });
  f.request = { app: '测试应用', requestId: 'web-test', packageName: code + '.zip' };
  f.id = 'dataintegration-web.web-test';
  f.plan = () => {
    writeFileSync(f.input, JSON.stringify(f.request));
    return f.run('plan', f.input, f.file);
  };
  const gid = f.node.id_group, nid = f.node.id;
  const node = Array(37).fill('。');
  Object.assign(node, { 0: nid, 1: gid, 2: 'product', 3: f.node.product_version_id, 4: 'develop_datafactory',
    6: f.app, 10: '/winning/app/' + f.app + '-html/', 11: f.node.nodeip, 12: '1'.repeat(32), 13: 'app',
    14: old, 15: '2026-12-30%2018%3A07%3A32', 27: 'true', 28: 'V6.0', 36: 'true' });
  const history = (id, version, time) => [id.repeat(32), gid, '分组', f.node.nodeip, 'app', 'rc_datafactory',
    nid, '原名称', '测试应用', version, old, '0', '-', '2026-12-30 ' + time, 'tester'];
  const logs = [history('4', old, '18:07:33')];
  const release = ['5'.repeat(32), 'app', code, '。', f.detail.app_pkg_url, '12M', '。', '。', 'develop_datafactory', 'false', '。'];
  Object.assign(f, { webNode: node, release, logs, events: [], old, code });
  f.finish = () => {
    node[12] = release[0]; node[14] = code; node[15] = '2026-12-30 18:12:00';
    logs.unshift(history('6', code, '18:12:01'));
  };
  const appUniqueId = '12345678-1234-1234-1234-123456789abc';
  const session = { appUniqueId, pageUniqueId: appUniqueId + '_webclient_0', pageId: 'webclient' };
  function ok(id, entries, pageIndex = 0) {
    const datasets = id ? [{ id, randomRowIndex: 2, allPage: { pageCount: id === 'ds_appinfo' ? 2 : 1,
      pageIndex, pageDatas: [{ pageIndex, onePage: { entryRows: entries.map((content, i) => ({ id: 'row' + i, content })) } }] } }] : [];
    return Response.json({ success: 'true', contents: [{ pagemeta: { views: [{ datasets }] } }] });
  }
  f.web = (url, options) => {
    if (url.pathname.startsWith('/webui-')) {
      assert.equal(options.headers, undefined);
      if (url.pathname.endsWith('index.html')) return new Response('<script src="./app.js"></script><link href="./app.css">');
      return new Response('content', { status: f.assetFail ? 500 : 200 });
    }
    assert.equal(options.headers.Cookie, process.env.WXP_COOKIE);
    assert.equal(options.redirect, 'error');
    if (url.pathname === '/cluster/app/win/webclient') return new Response('$cs_clientSession = ' + JSON.stringify(session) + ';');
    assert.equal(url.pathname, '/cluster/core');
    const form = Object.fromEntries(options.body);
    assert.equal(form.requestType, 'processEvent');
    assert.equal(form.pageUniqueId, session.pageUniqueId);
    const x = JSON.parse(form.xml), action = x.reqparas[0];
    f.events.push(action.m_n);
    switch (action.m_n) {
      case 'refDatabaseListValueChanged':
        assert.equal(action.newValue, gid);
        return ok('ds_midnode', f.double ? [node, node] : [node]);
      case 'ds_midnode_onAfterRowSelect':
      case 'upgradehistory_web_module_onclick':
      case 'toolbar_toolbaritem_first_depl_onclick':
      case 'branch_beforeShow': return ok();
      case 'history_beforeShow': return ok('ds_deploy_history', logs);
      case 'ds_appinfo_onDataLoad':
        return action.query_param_pageindex === 0
          ? ok('ds_appinfo', [[node[12], 'app', old]]) : ok('ds_appinfo', [release], 1);
      case 'deploy_onclick': {
        const [main, modal] = x.pagemeta.views;
        const selected = modal.datasets[0].allPage.pageDatas[0];
        assert.equal(main.datasets[0].allPage.pageDatas[0].onePage.rows[0].content[0], nid);
        assert.deepEqual(selected.selected, [0]);
        assert.equal(selected.pageIndex, 1);
        assert.equal(selected.onePage.rows[0].content[2], code);
        if (!form.CONF_interactflag) return Response.json({ success: 'interaction', contents: [{
          id: 'CONF_', type: 'OKCANCEL_DIALOG', msg: f.prompt ?? '确认批量部署吗?', okText: '确定', cancelText: '取消' }] });
        assert.equal(form.CONF_interactflag, 'true');
        f.writes.push('confirm');
        if (f.timeout) throw Error('timeout');
        return ok();
      }
      default: throw Error('未预期的前端运维请求');
    }
  };
  return f;
}

test('前端走独立页面协议，预演只读，第二页选中应用包，升级记录和静态资源均通过才完成', async t => {
  const f = webFixture(t);
  const plan = await f.plan();
  assert.equal(plan.before.kind, 'webclient');
  assert.equal(plan.before.nextVersion, f.code);
  assert.equal(plan.info.name, f.code + '.zip');
  assert.equal(plan.info.modulePackage, f.detail.build_pkg_Name);
  assert.equal(plan.request.packageName, plan.info.name);
  assert.doesNotMatch(JSON.stringify(plan), /http:|JSESSIONID|pageUniqueId/);
  assert.ok(!f.events.includes('deploy_onclick') && !f.calls.includes('getNodeList'));
  assert.equal((await f.apply()).status, 'SUBMITTED');
  assert.deepEqual(f.writes, ['confirm']);
  assert.equal((await f.run('status', f.id)).status, 'UNKNOWN');
  f.finish();
  f.assetFail = true;
  assert.equal((await f.run('status', f.id)).status, 'UNKNOWN');
  f.assetFail = false;
  assert.equal((await f.run('status', f.id)).status, 'SUCCEEDED');
  await assert.rejects(f.apply());
  assert.deepEqual(f.writes, ['confirm']);
  assert.deepEqual(f.sshCalls, []);
});

test('构建明细关联旧应用包时拒绝替代部署', async t => {
  const f = webFixture(t);
  f.detail.app_pkg_version = f.old;
  f.request.packageName = f.detail.build_pkg_Name;
  const r = await resolveRequest(f, f.request);
  assert.equal(r.ready, false);
  assert.equal(r.fact.packageName, null);
  assert.match(r.blocked, /旧包/);
  await assert.rejects(f.plan(), /同期/);
  assert.deepEqual(f.sshCalls, []);
});

test('前端可以粘贴无扩展名的组合应用包，模块包缺失不影响核验组合应用包', async t => {
  const f = webFixture(t);
  f.request.packageName = f.code;
  f.detail.build_pkg_Name = null;
  f.detail.build_pkg_url = null;
  f.detail.build_pkg_size = null;
  const r = await resolveRequest(f, f.request);
  assert.equal(r.fact.packageName, f.code + '.zip');
  assert.equal(r.fact.packageSource, 'app_pkg_version');
  const plan = await f.plan();
  assert.equal(plan.info.size, 1024);
  assert.equal(plan.info.modulePackage, null);
  assert.equal(plan.info.name, f.code + '.zip');
  assert.equal((await f.apply()).status, 'SUBMITTED');
});

test('按模块 ZIP 定位前端历史，实际选包、大小及计划都来自组合包', async t => {
  const f = webFixture(t);
  f.detail.build_pkg_size = 700;
  f.request.packageName = f.detail.build_pkg_Name;
  const r = await resolveRequest(f, f.request);
  assert.equal(r.fact.packageName, f.code + '.zip');
  assert.equal(r.fact.modulePackage, f.request.packageName);
  const p = await f.plan();
  assert.equal(p.info.size, 1024);
  assert.equal(p.request.packageName, f.code + '.zip');
  const info = await f.run('artifact', f.input);
  assert.equal(info.name, p.info.name);
});

test('后端两列都有值时只选本模块制品包', async t => {
  const f = fixture(t);
  f.detail.app_pkg_version = f.node.code + '-20261229160701';
  f.detail.app_pkg_url = 'https://example.invalid/' + f.detail.app_pkg_version + '.zip';
  const r = await resolveRequest(f, f.request);
  assert.equal(r.fact.packageSource, 'build_pkg_Name');
  assert.equal(r.fact.packageName, f.detail.build_pkg_Name);
  assert.equal((await f.plan()).info.name, f.detail.build_pkg_Name);
});

for (const [reason, change] of [
  ['节点不唯一', f => { f.double = true; }],
  ['工作目录错误', f => { f.webNode[10] = '/tmp/'; }],
  ['没有对应应用包', f => { f.release[2] = 'other'; }],
  ['制品来源错误', f => { f.release[4] = 'https://example.invalid/'; }],
  ['租户不符', f => { f.release[7] = 'tenant'; }],
  ['同版本', f => { f.webNode[14] = f.code; }],
  ['会话缺失', () => { delete process.env.WXP_COOKIE; delete process.env.WXP_COOKIE_FILE; }],
]) {
  test('前端' + reason + '拒绝静默降级', async t => {
    const f = webFixture(t);
    change(f);
    await assert.rejects(f.plan());
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.sshCalls, []);
  });
}

for (const timeout of [true, false]) {
  test(timeout ? '前端确认提交后超时不能重发' : '前端未知弹窗不得确认', async t => {
    const f = webFixture(t);
    await f.plan();
    if (timeout) f.timeout = true;
    else f.prompt = '确认删除原文件吗?';
    assert.equal((await f.apply()).status, 'UNKNOWN');
    await assert.rejects(f.apply(), /未决/);
    assert.equal(f.writes.length, timeout ? 1 : 0);
    assert.deepEqual(f.sshCalls, []);
  });
}
