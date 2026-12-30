import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deploy } from '../skills/ssh-deploy/scripts/ssh-deploy.mjs';
import { wxp } from '../skills/wxp-deploy/scripts/wxp-deploy.mjs';

// 全部请求都在进程内拦截，测试不得连接真实平台或 SSH。
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-agent-'));
  const env = process.env;
  process.env = { ...env, WXP_COOKIE: 'JSESSIONID=a; JSESSIONID=b', WXP_TENANTSESSION: 'tenant',
    WXP_API_HOST: 'https://build.example', WXP_BASE_URL: 'http://172.16.7.77:8089',
    WXP_PRODUCT_BRANCH: 'develop_datafactory' };
  t.after(() => { process.env = env; rmSync(root, { recursive: true, force: true }); });
  const request = { environment: '96', target: 'frame-51980', requestId: 'comment-1',
    buildLogId: 'a'.repeat(32), branch: 'dev', commit: 'b'.repeat(40) };
  const module = 'winning-dps-df-frame', code = module + '-20261229160636';
  const gid = 'c'.repeat(32), id = 'd'.repeat(32);
  const node = { id, id_group: gid, name: module, code: module, nodeip: '172.17.1.96', portnumber: '51980',
    deploytype: 'ansidepl', appid: '5198', run_status: 1, version: 'old', releaseid: 'e'.repeat(32),
    deploytime: '2026-12-17 13:49:51', check_at: '2026-12-17T13:50:50' };
  const pkg = { code, rname: code + '.zip', releaseid: 'f'.repeat(32), iteration_id: '', iteration_name: '',
    links: 'http://172.16.7.77:18081/release/' + code + '.zip?token=secret' };
  const detail = { product_version_buildlog_id: request.buildLogId, sub_app_name: module, commit_id: request.commit,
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
    if (key === 'queryBuildDetailLog') {
      assert.equal(options.headers.Cookie, 'TENANTSESSION=tenant');
      return ok([detail]);
    }
    if (options.method === 'HEAD') {
      assert.equal(options.headers, undefined);
      return new Response(null, { headers: { 'Content-Length': '1024' } });
    }
    assert.equal(url.origin, 'http://172.16.7.77:8089');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Cookie, 'JSESSIONID=a; JSESSIONID=b');
    switch (key) {
      case 'getEnvList': return f.env ? f.env() : ok([{ id: gid, type: 'test', name: 'WiNEX数据平台_DF_应用开发96', code: 'test224' }]);
      case 'getNodeList': return ok(f.nodes ?? [node]);
      case 'findEnvByGroup': return ok({ id: gid });
      case 'getDeployFullAddr': return ok('/winning/app/' + module + '/1.0.1/51980');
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
  assert.ok(f.calls.every(key => key === 'queryBuildDetailLog'));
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
