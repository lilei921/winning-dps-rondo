import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import { run } from '../skills/wxp-deploy/scripts/wxp-deploy.mjs';
import { checkSite, execute } from '../skills/wxp-deploy/scripts/remote.mjs';

// 生成仅含指定条目的无压缩 ZIP，配合真实 Info-ZIP 测试，测试不连接 WxP 或 SSH。
function archive(entries) {
  const chunks = [], index = [];
  let offset = 0;
  for (const [name, value, mode = 0o100644] of entries) {
    const file = Buffer.from(name), data = Buffer.from(value);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(file.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(mode * 65536, 38);
    central.writeUInt32LE(offset, 42);
    offset += local.length + file.length + data.length;
    chunks.push(local, file, data);
    index.push(central, file);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(index).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...index, end]);
}

function fixture(t, { web = false, stopped = false, entries } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'wxp-test-')));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const module = 'winning-dps-df-' + (web ? 'dataintegration-web' : 'frame');
  const target = web ? 'dataintegration-web' : 'frame-51980';
  const home = web ? join(root, 'html') : join(root, module, '1.0.1', '51980');
  const dir = web ? 'webui-integration' : 'boot';
  const file = web ? 'index.html' : 'frame.jar';
  const live = join(home, dir);
  fs.mkdirSync(live, { recursive: true });
  const oldData = web ? 'old' : archive([['app.class', 'old']]);
  const newData = web ? 'new' : archive([['app.class', 'new']]);
  fs.writeFileSync(join(live, file), oldData);
  fs.writeFileSync(join(home, 'application.properties'), 'original');
  const request = { target, environment: '96', requestId: 'comment-1', buildLogId: 'a'.repeat(32),
    branch: 'dev', commit: 'b'.repeat(40) };
  const name = module + '-20261229160636.zip';
  const zip = archive(entries ?? [[`outer/${dir}/${file}`, newData], ['application.properties', 'untrusted']]);
  const detail = { product_version_buildlog_id: request.buildLogId, sub_app_name: module,
    commit_id: request.commit, commit_branch: request.branch, build_status: '1', build_pkg_Name: name,
    build_pkg_size: String(zip.length), sha256Sum: createHash('sha256').update(zip).digest('hex'),
    build_pkg_url: 'http://172.16.7.77:18081/release/' + name + '?token=secret' };
  const f = { root, home, live, request, detail, calls: [], pid: web || stopped ? null : '123', failures: 0,
    file: join(live, file), input: join(root, 'request.json'), plan: join(root, 'plan.json'), rows: [detail] };
  f.checkVersion = expected => assert.deepEqual(fs.readFileSync(f.file), Buffer.from(expected === 'old' ? oldData : newData));
  const service = {
    inspect: () => f.pid, process: () => f.pid,
    stop(pid) { assert.equal(pid, f.pid); f.calls.push('stop'); f.pid = null; },
    start() { f.calls.push('start'); f.pid = '456'; },
    health(running) {
      f.calls.push('health');
      if (f.failures-- > 0) throw new Error('模拟健康检查失败');
      assert.equal(!!f.pid, running);
      return { running };
    },
  };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, detail.build_pkg_url);
    f.calls.push('download');
    await f.onDownload?.();
    return new Response(zip);
  });
  // SCP 只复制到当前测试的隔离目录，禁止使用系统 SSH 或 SCP。
  const upload = join(root, 'upload');
  const remote = async msg => {
    if (msg.action === 'prepare-upload') {
      fs.mkdirSync(upload);
      return { upload: '/winning/app/.wxp-upload-test01' };
    }
    if (msg.action === 'cleanup-upload') {
      fs.rmSync(upload, { recursive: true });
      return { cleaned: true };
    }
    if (msg.upload) msg.upload = upload;
    return execute(msg, { root, makeService: () => service });
  };
  const copy = dir => {
    f.calls.push('scp');
    fs.copyFileSync(join(dir, 'artifact.zip'), join(upload, 'artifact.zip'));
    if (f.badUpload) fs.appendFileSync(join(upload, 'artifact.zip'), 'bad');
  };
  f.cli = (...args) => run(args, remote, async () => f.rows, copy);
  f.preview = async () => {
    fs.writeFileSync(f.input, JSON.stringify(request));
    return f.cli('plan', f.input, f.plan);
  };
  f.apply = () => f.cli('apply', f.plan);
  return f;
}

test('前端静态资源即使 HTTP 200 也需与本地文件一致', async t => {
  const live = fs.mkdtempSync(join(tmpdir(), 'wxp-site-'));
  t.after(() => fs.rmSync(live, { recursive: true }));
  fs.writeFileSync(join(live, 'index.html'), 'home');
  fs.writeFileSync(join(live, 'app.js'), 'script');
  let fallback = true;
  t.mock.method(globalThis, 'fetch', async url => new Response(url.endsWith('.js') && !fallback ? 'script' : 'home'));
  await assert.rejects(checkSite(live, 'webui-integration'), /不一致/);
  fallback = false;
  assert.equal(await checkSite(live, 'webui-integration'), 2);
});

test('受管部署角色独立于构建、Squad 和 Autopilot', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../workspace-config/provisioning.json', import.meta.url)));
  const roles = manifest.agents.filter(a => a.name === 'WxP Deploy Agent');
  assert.equal(roles.length, 1);
  assert.deepEqual(roles[0].skills, ['wxp-deploy']);
  assert.equal(manifest.managed_skills.filter(s => s === 'wxp-deploy').length, 1);
  assert.ok(!manifest.squad.members.some(a => a.name === roles[0].name));
  assert.ok(!manifest.autopilots.some(a => a.agent === roles[0].name));
});

for (const bad of [true, false]) {
  test('SCP 中转二次校验' + (bad ? '拦截损坏文件' : '成功并清理'), async t => {
    const f = fixture(t);
    f.request.transfer = 'scp';
    f.badUpload = bad;
    await f.preview();
    const result = await f.apply();
    assert.equal(result.status, bad ? 'FAILED' : 'SUCCEEDED', JSON.stringify(result));
    assert.deepEqual(f.calls, bad ? ['download', 'scp'] : ['download', 'scp', 'stop', 'start', 'health']);
    assert.equal(fs.existsSync(join(f.root, 'upload')), false);
  });
}

test('准备期间并发操作被阻断', async t => {
  const f = fixture(t);
  await f.preview();
  f.onDownload = async () => {
    f.request.requestId = 'other';
    await assert.rejects(f.preview(), /未完成/);
    f.calls.push('blocked');
  };
  assert.equal((await f.apply()).status, 'SUCCEEDED');
  assert.ok(f.calls.includes('blocked'));
});

test('回滚前验证备份指纹', async t => {
  const f = fixture(t);
  const plan = await f.preview();
  await f.apply();
  fs.writeFileSync(join(f.root, '.deploy', f.request.target, plan.id, 'backup', 'frame.jar'), 'wrong');
  await assert.rejects(f.cli('rollback', plan.id, 'comment-2'), /备份不可用/);
  f.checkVersion('new');
});

test('线上手工变更后不引用过期部署记录', async t => {
  const f = fixture(t, { web: true });
  await f.preview();
  assert.equal((await f.apply()).status, 'SUCCEEDED');
  fs.writeFileSync(f.file, 'manual');
  f.request.requestId = 'other';
  await assert.rejects(f.preview(), /手工变更/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'manual');
});

for (const web of [false, true]) {
  test((web ? '前端' : '后端') + '预演只读、切换、状态、防重与指定版本回滚', async t => {
    const f = fixture(t, { web });
    const plan = await f.preview();
    assert.equal(fs.existsSync(join(f.root, '.deploy')), false);
    assert.deepEqual(f.calls, []);
    assert.ok(!JSON.stringify(plan).includes('secret'));
    const result = await f.apply();
    assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result));
    f.checkVersion('new');
    assert.equal(fs.readFileSync(join(f.home, 'application.properties'), 'utf8'), 'original');
    assert.deepEqual(f.calls, web ? ['download', 'health'] : ['download', 'stop', 'start', 'health']);
    assert.deepEqual(await f.cli('status', plan.id), JSON.parse(JSON.stringify(result)));
    await assert.rejects(f.apply(), /已有记录/);
    const restored = await f.cli('rollback', plan.id, 'comment-2');
    assert.equal(restored.status, 'SUCCEEDED', JSON.stringify(restored));
    f.checkVersion('old');
    await assert.rejects(f.cli('rollback', plan.id, 'comment-3'), /已有新版本/);
  });
  test((web ? '前端' : '后端') + '健康检查失败后恢复旧版本', async t => {
    const f = fixture(t, { web });
    f.failures = 1;
    await f.preview();
    const result = await f.apply();
    assert.equal(result.status, 'FAILED_RESTORED', JSON.stringify(result));
    f.checkVersion('old');
    assert.equal(f.calls.filter(c => c === 'health').length, 2);
  });
}

test('原本停机的实例不被拉起', async t => {
  const f = fixture(t, { stopped: true });
  await f.preview();
  const result = await f.apply();
  assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result));
  assert.deepEqual(f.calls, ['download', 'health']);
  assert.equal(f.pid, null);
});

test('恢复失败保留阻塞标记，不允许继续覆盖', async t => {
  const f = fixture(t);
  f.failures = 2;
  await f.preview();
  assert.equal((await f.apply()).status, 'RECOVERY_FAILED');
  await assert.rejects(f.apply(), /恢复失败/);
});

test('拒绝未知环境、实例和输入路径', async t => {
  const f = fixture(t);
  f.request.environment = 'prod';
  await assert.rejects(f.preview(), /96/);
  f.request.environment = '96';
  f.request.target = 'other';
  await assert.rejects(f.preview(), /未登记/);
  f.request.target = 'frame-51980';
  f.request.path = '/tmp';
  await assert.rejects(f.preview(), /登记字段/);
  assert.deepEqual(f.calls, []);
});

test('拒绝复用、歧义、错版及未知地址', async t => {
  const f = fixture(t);
  f.detail.build_status = '7';
  await assert.rejects(f.preview(), /复用/);
  f.detail.build_status = '1';
  f.rows.push(f.detail);
  await assert.rejects(f.preview(), /不唯一/);
  f.rows.pop();
  f.detail.commit_id = 'c'.repeat(40);
  await assert.rejects(f.preview(), /Commit/);
  f.detail.commit_id = f.request.commit;
  f.detail.build_pkg_url = 'https://example.invalid/release/' + f.detail.build_pkg_Name;
  await assert.rejects(f.preview(), /地址/);
  assert.deepEqual(f.calls, []);
});

test('预演后制品或线上文件变化时不执行', async t => {
  const f = fixture(t);
  await f.preview();
  const size = f.detail.build_pkg_size;
  f.detail.build_pkg_size = '12345';
  await assert.rejects(f.apply(), /预演与当前制品/);
  f.detail.build_pkg_size = size;
  fs.writeFileSync(f.file, 'changed');
  await assert.rejects(f.apply(), /运行状态已变化/);
  assert.deepEqual(f.calls, []);
});

test('SHA-256 校验失败不停止服务', async t => {
  const f = fixture(t);
  f.detail.sha256Sum = '0'.repeat(64);
  await f.preview();
  const result = await f.apply();
  assert.equal(result.status, 'FAILED');
  assert.match(result.error, /sha256/);
  assert.deepEqual(f.calls, ['download']);
});

for (const [label, entries] of [
  ['目录穿越', [['../outside', 'bad'], ['boot/x.jar', 'new']]],
  ['符号链接', [['boot/x.jar', '../outside', 0o120777]]],
  ['多个程序目录', [['one/boot/a.jar', 'a'], ['two/boot/b.jar', 'b']]],
  ['缺少业务 jar', [['boot/readme', 'x']]],
  ['错误模块的 jar', [['different-module/boot/unrelated.jar', archive([['app.class', 'other']])]]],
  ['同名无效 jar', [['boot/frame.jar', 'not-a-jar']]],
]) {
  test(label + '必须在切换前阻断', async t => {
    const f = fixture(t, { entries, stopped: true });
    await f.preview();
    const result = await f.apply();
    assert.equal(result.status, 'FAILED');
    assert.match(result.error, /危险路径|目录不唯一|缺少非空|unzip -tqq/);
    assert.deepEqual(f.calls, ['download']);
    f.checkVersion('old');
  });
}
