import { deployEnv } from './deploy-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { run, remoteScript, orchestrate } from '../skills/ssh-deploy/scripts/ssh.mjs';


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
  const originalEnv = process.env;
  process.env = { ...originalEnv, ...deployEnv, WXP_DOWNLOAD_PARTS: '4', WXP_DOWNLOAD_TIMEOUT_SECONDS: '7200' };
  t.after(() => { process.env = originalEnv; });
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'wxp-test-')));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const module = 'winning-dps-df-' + (web ? 'dataintegration-web' : 'frame');
  const target = web ? 'dataintegration-web' : 'frame-51980';
  const home = web ? join(root, 'html') : join(root, module, '1.0.1', '51980');
  const dir = web ? 'webui-integration' : 'boot';
  const file = web ? 'index.html' : 'frame.jar';
  const live = join(home, dir);
  fs.mkdirSync(live, { recursive: true });
  if (!web) fs.mkdirSync(join(live, 'patch'));
  const oldData = web ? 'old' : archive([['app.class', 'old']]);
  const newData = web ? 'new' : archive([['app.class', 'new']]);
  fs.writeFileSync(join(live, file), oldData);
  fs.writeFileSync(join(home, 'application.properties'), 'original');
  const request = { target, environment: deployEnv.WXP_GROUP_NAME, requestId: 'comment-1', buildLogId: 'a'.repeat(32),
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
  t.mock.method(globalThis, 'fetch', async () => { f.calls.push('download'); return new Response(zip); });
  const server = createServer(async (req, res) => {
    const range = req.headers.range;
    f.ranges.push(range);
    if (f.ranges.length === 1) {
      f.calls.push('download');
      await f.onDownload?.();
    }
    if (f.stall || f.intercept?.(req, res)) return;
    if (!range || f.ignoreRange) return res.end(zip);
    const [start, end] = range.slice(6).split('-').map(Number);
    res.writeHead(206, { 'Content-Range': 'bytes ' + (f.badRange ? start + 1 : start) + '-' + end + '/' + zip.length });
    res.end(zip.subarray(start, end + 1));
  });
  f.ranges = [];
  const ready = new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const upload = join(root, '.wxp-upload-test01');
  for (const file of ['startup.sh', 'stop.sh', 'run.sh']) fs.writeFileSync(join(home, file), '');
  const send = async msg => {
    if (msg.action === 'prepare-upload') {
      fs.mkdirSync(upload);
      return { upload: '/winning/app/.wxp-upload-test01' };
    }
    if (msg.action === 'cleanup-upload') {
      fs.rmSync(upload, { recursive: true });
      return { cleaned: true };
    }
    if (msg.upload) msg.upload = upload;
    if (msg.url) {
      await ready;
      msg.url = 'http://127.0.0.1:' + server.address().port + '/archive';
    }
    // 运行实际 SSH 载荷，仅隔离应用根目录和启停、健康检查。关闭代理，制品只来自回环地址。
    const mocks = `
root=$TEST_ROOT
home=$TEST_HOME
ss_bin=ss
fake_pid=${f.pid || ''}
running() { pid=$fake_pid; }
stop_service() { echo stop >> "$root/calls"; fake_pid=''; }
start_service() { echo start >> "$root/calls"; fake_pid=456; }
health() {
  echo health >> "$root/calls"
  if (( $(grep -c health "$root/calls") <= ${f.failures} )); then fail '模拟健康检查失败'; fi
  health_json='{"ok":true}'
}
main </dev/null`;
    const script = remoteScript(msg).replace('main </dev/null', f.native ? 'root=$TEST_ROOT\nhome=$TEST_HOME\nmain </dev/null' : mocks);
    const result = await bash(script.replace('main </dev/null', () => (f.inject || '') + '\nmain </dev/null'), root, f);
    const log = join(root, 'calls');
    if (fs.existsSync(log)) {
      f.calls.push(...fs.readFileSync(log, 'utf8').trim().split('\n'));
      fs.unlinkSync(log);
    }
    if (result.status === 'BLOCKED') throw new Error(result.error);
    return result;
  };
  const remote = msg => orchestrate(msg, send);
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

function bash(script, root, fixture = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('bash', ['-s'], {
      // 普通账户安装的 JDK 可能不在 /usr/bin，保留隔离环境并显式加入 JAVA_HOME。
      env: { PATH: '/usr/bin:/bin' + (process.env.JAVA_HOME ? ':' + process.env.JAVA_HOME + '/bin' : ''),
        TEST_ROOT: root, TEST_HOME: fixture.home, NO_PROXY: '*', TEST_NODE: process.execPath }, timeout: 20000,
    }, (error, stdout, stderr) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error(stderr + ' invalid output ' + stdout)); }
    });
    fixture.child = child;
    child.stdin.on('error', reject);
    child.stdin.end(script);
  });
}

test('前端静态资源即使 HTTP 200 也需与本地文件一致', async t => {
  const f = fixture(t, { web: true });
  fs.writeFileSync(join(f.live, 'app.js'), 'script');
  const source = fs.readFileSync(new URL('../skills/ssh-deploy/scripts/remote.sh', import.meta.url), 'utf8');
  const checked = await bash(source + `
shopt -s globstar nullglob
server=localhost web_port=8888 dir=$TEST_ROOT web=webui-integration live=$TEST_ROOT/html/webui-integration
curl() { cp "$live/$asset" "$dir/http"; printf 200; }
asset=index.html
if check_site; then exit 1; fi
curl() { local url=${'$'}{!#}; cp "$live/${'$'}{url##*/}" "$dir/http"; printf 200; }
check_site
echo "$checked"
`, f.root);
  assert.equal(checked, 2);
});

test('受管部署角色独立于构建、Squad 和 Autopilot', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../workspace-config/provisioning.json', import.meta.url)));
  const roles = manifest.agents.filter(a => a.dir.endsWith('deploy-agent'));
  assert.equal(roles.length, 1);
  assert.equal(roles[0].name, 'WxP Deploy Agent');
  assert.equal(roles[0].dir, 'wxp-deploy-agent');
  assert.equal(roles[0].previous_name, 'Deploy Agent');
  assert.ok(!manifest.agents.some(a => a.name === roles[0].previous_name));
  assert.deepEqual(roles[0].skills, ['wxp-deploy', 'ssh-deploy']);
  assert.equal(manifest.managed_skills.filter(s => s === 'wxp-deploy').length, 1);
  assert.equal(manifest.managed_skills.filter(s => s === 'ssh-deploy').length, 1);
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
    assert.equal(fs.existsSync(join(f.root, '.wxp-upload-test01')), false);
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
  assert.ok(fs.statSync(join(f.live, 'patch')).isDirectory());
});

test('Frame 预演缺 patch 时阻止切换且不改线上目录', async t => {
  const f = fixture(t);
  fs.rmdirSync(join(f.live, 'patch'));
  await assert.rejects(f.preview(), /boot\/patch/);
  assert.ok(!fs.existsSync(join(f.live, 'patch')));
  assert.deepEqual(f.calls, []);
});

test('新包的 patch 是普通文件时在停服前失败', async t => {
  const f = fixture(t, { entries: [['boot/patch', 'bad'], ['boot/frame.jar', archive([['app.class', 'new']])]] });
  assert.equal((await f.preview()).before.patchDirectory, 'boot/patch');
  const result = await f.apply();
  assert.equal(result.status, 'FAILED');
  assert.match(result.error, /boot\/patch/);
  assert.deepEqual(f.calls, ['download']);
  f.checkVersion('old');
});

test('忽略 Ehcache 风险提示，保留实际异常和主线程退出检查', async () => {
  const source = fs.readFileSync(new URL('../skills/ssh-deploy/scripts/remote.sh', import.meta.url), 'utf8');
  assert.equal(await bash(source + `
if fatal_lines <<< 'WARN might lead to performance degradation or OutOfMemoryError at Terracotta client'; then exit 1; fi
if fatal_lines <<< 'INFO -XX:+HeapDumpOnOutOfMemoryError'; then exit 1; fi
for line in 'java.lang.OutOfMemoryError: Java heap space' 'Caused by: java.net.BindException: in use' 'APPLICATION FAILED TO START' 'Exception in thread "main" java.lang.RuntimeException'; do
  fatal_lines <<< "$line" || exit 1
done
echo true
`, '/tmp'), true);
});

test('启动脚本内部丢弃输出时仍保留独立的启动和恢复日志', async t => {
  const f = fixture(t);
  const source = fs.readFileSync(new URL('../skills/ssh-deploy/scripts/remote.sh', import.meta.url), 'utf8');
  fs.writeFileSync(join(f.root, 'java'), '#!/bin/sh\necho simulated-launch-error >&2\n', { mode: 0o700 });
  fs.writeFileSync(join(f.root, 'startup.sh'), 'java >/dev/null 2>&1 &\n');
  assert.equal(await bash(source + `
home=$TEST_ROOT dir=$TEST_ROOT log_root=$TEST_ROOT port=51980 PATH=$TEST_ROOT:$PATH
start_service
start_service recovery-startup
for file in "$dir/startup.log" "$dir/recovery-startup.log"; do
  for i in {1..30}; do grep -q simulated-launch-error "$file" && break; sleep 0.1; done
  grep -q simulated-launch-error "$file"
  [[ $(stat -c %a "$file") == 600 ]]
done
echo true
`, f.root), true);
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
  await assert.rejects(f.preview(), /配置的分组/);
  f.request.environment = deployEnv.WXP_GROUP_NAME;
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

test('DF-基础框架预演识别 -server 主包，检查实际 ss 和文件指纹，不下载或切换', async t => {
  const f = fixture(t, { stopped: true });
  f.native = true;
  const main = 'winning-dps-df-frame-server-1.0.1-SNAPSHOT.jar';
  const path = join(f.live, main);
  fs.renameSync(f.file, path);
  const stat = fs.statSync(path);
  const hash = createHash('sha256').update(JSON.stringify([main, stat.size, stat.mode])).update(fs.readFileSync(path)).digest('hex');
  const plan = await f.preview();
  assert.equal(plan.before.mainFile, main);
  assert.equal(plan.before.fingerprint, hash);
  assert.equal(plan.before.pid, null);
  assert.deepEqual(f.ranges, []);
  assert.deepEqual(f.calls, []);
  assert.ok(!fs.existsSync(join(f.root, '.deploy')));
  fs.writeFileSync(f.file, 'ambiguous');
  await assert.rejects(f.preview(), /唯一识别/);
});

test('ss 不可执行或端口属于其他进程时拒绝判为停机', async () => {
  const source = fs.readFileSync(new URL('../skills/ssh-deploy/scripts/remote.sh', import.meta.url), 'utf8');
  assert.equal(await bash(source + `
home=/test/instance port=51980 ss_bin=false
if running strict; then exit 1; fi
ss_bin=mock_ss
mock_ss() { echo 'LISTEN pid=345,'; }
if running strict; then exit 1; fi
echo true
`, '/tmp'), true);
});

test('分段按字节顺序组装，识别新包 -server；参数不执行 shell 语句', async t => {
  const f = fixture(t, { entries: [['outer/boot/frame-server.jar', archive([['a', '1']])]] });
  f.request.branch = f.detail.commit_branch = "dev'$(exit 1)'";
  const { parts, limit, info } = await f.preview();
  assert.equal(parts, 4);
  assert.equal(limit, 7200);
  assert.equal((await f.apply()).status, 'SUCCEEDED');
  assert.equal(f.ranges.shift(), 'bytes=0-0');
  const offsets = Array.from({ length: 5 }, (_, i) => Math.floor(info.size * i / 4));
  assert.deepEqual(f.ranges.sort(), offsets.slice(1).map((n, i) => 'bytes=' + offsets[i] + '-' + (n - 1)).sort());
});

test('忽略 Range 时回退一次完整下载', async t => {
  const f = fixture(t);
  f.ignoreRange = true;
  await f.preview();
  assert.equal((await f.apply()).status, 'SUCCEEDED');
  assert.deepEqual(f.ranges, ['bytes=0-0', undefined]);
});

test('错误 Content-Range 在切换前拦截', async t => {
  const f = fixture(t);
  f.badRange = true;
  await f.preview();
  assert.match((await f.apply()).error, /Content-Range/);
  assert.deepEqual(f.calls, ['download']);
  f.checkVersion('old');
});

test('下载配置有界，预演后变化须重新核对', async t => {
  const f = fixture(t);
  process.env.WXP_DOWNLOAD_PARTS = '17';
  process.env.WXP_DOWNLOAD_TIMEOUT_SECONDS = '5400';
  await assert.rejects(f.preview(), /WXP_DOWNLOAD_PARTS/);
  process.env.WXP_DOWNLOAD_PARTS = '1';
  const plan = await f.preview();
  assert.equal(plan.limit, 5400);
  assert.equal(plan.parts, 1);
  process.env.WXP_DOWNLOAD_TIMEOUT_SECONDS = '7200';
  await assert.rejects(f.apply(), /预演/);
  assert.deepEqual(f.calls, []);
});

test('部署查询仅使用 Multica 直接变量，密钥和 URL 不进入预演与 SSH', async t => {
  const f = fixture(t);
  const file = join(f.root, 'session');
  process.env.WXP_TENANTSESSION = 'private-key';
  process.env.WXP_TENANTSESSION_FILE = file;
  fs.writeFileSync(file, 'ignored-key\r\n');
  fs.writeFileSync(f.input, JSON.stringify(f.request));
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.headers.Cookie, 'TENANTSESSION=private-key');
    return Response.json({ success: true, code: 20000, data: [f.detail] });
  });
  const plan = await run(['plan', f.input, f.plan], async msg => {
    assert.doesNotMatch(remoteScript(msg), /private-key|token=secret/);
    return { status: 'READY' };
  });
  assert.doesNotMatch(JSON.stringify(plan), /private-key|token=secret/);
  delete process.env.WXP_TENANTSESSION;
  await assert.rejects(run(['artifact', f.input]), /WXP_TENANTSESSION/);
  process.env.WXP_TENANTSESSION = 'bad;key';
  await assert.rejects(run(['artifact', f.input]), /WXP_TENANTSESSION/);
});

test('单连接停滞时遵守下载时限，服务保持原状', async t => {
  const f = fixture(t);
  process.env.WXP_DOWNLOAD_PARTS = '1';
  process.env.WXP_DOWNLOAD_TIMEOUT_SECONDS = '1';
  f.stall = true;
  await f.preview();
  const result = await f.apply();
  assert.equal(result.status, 'FAILED');
  assert.match(result.error, /超时/);
  assert.deepEqual(f.calls, ['download']);
  f.checkVersion('old');
});

for (const [label, options, dest, committed] of [
  ['停机实例备份后', { stopped: true }, 'backup', false],
  ['前端备份后', { web: true }, 'backup', false],
  ['新目录就位后', {}, 'live', false],
  ['current.json 提交后', {}, 'current', true],
]) {
  test(label + '收到 TERM，版本、目录和最终记录一致', async t => {
    const f = fixture(t, options);
    const { id } = await f.preview();
    f.inject = 'mv() { command mv "$@" || return 1; if [[ ${!#} == "$' + dest + '" ]]; then kill -TERM "$$"; fi; }';
    const result = await f.apply();
    assert.equal(result.status, committed ? 'SUCCEEDED' : 'FAILED_RESTORED', JSON.stringify(result));
    f.checkVersion(committed ? 'new' : 'old');
    const base = join(f.root, '.deploy', f.request.target);
    assert.ok(!fs.existsSync(join(base, 'active')));
    assert.deepEqual(await f.cli('status', id), result);
    if (committed) {
      const current = JSON.parse(fs.readFileSync(join(base, 'current.json')));
      assert.equal(current.id, id);
      assert.equal(current.fingerprint, result.fingerprint);
    } else assert.ok(!fs.existsSync(join(base, 'current.json')));
    if (options.stopped) assert.ok(!f.calls.includes('start'));
  });
}

test('回滚提交失败时恢复部署版本及其已有记录', async t => {
  const f = fixture(t);
  await f.preview();
  const { id } = await f.apply();
  const path = join(f.root, '.deploy', f.request.target, 'current.json');
  const current = fs.readFileSync(path);
  f.inject = 'mv() { [[ ${!#} != "$current" ]] && command mv "$@"; }';
  assert.equal((await f.cli('rollback', id, 'comment-2')).status, 'FAILED_RESTORED');
  assert.deepEqual(fs.readFileSync(path), current);
  f.checkVersion('new');
});

test('备份损坏时保留阻塞标记与现场', async t => {
  const f = fixture(t);
  const { id } = await f.preview();
  f.inject = 'mv() { command mv "$@" || return 1; if [[ ${!#} == "$backup" ]]; then echo bad > "$backup/frame.jar"; kill -TERM "$$"; fi; }';
  assert.equal((await f.apply()).status, 'RECOVERY_FAILED');
  const base = join(f.root, '.deploy', f.request.target);
  assert.equal(fs.readFileSync(join(base, 'active'), 'utf8'), id);
  assert.ok(fs.existsSync(join(base, id, 'backup')));
});

for (const blocked of [false, true]) {
  test((blocked ? '最终记录写入' : '临时目录清理') + '失败不撤销已提交版本', async t => {
    const f = fixture(t);
    const { id } = await f.preview();
    f.inject = blocked
      ? 'mv() { if [[ ${!#} == "$state" && $status == SUCCEEDED ]]; then return 1; fi; command mv "$@"; }'
      : 'rm() { [[ $1 != -rf ]] && command rm "$@"; }';
    const result = await f.apply();
    assert.equal(result.status, 'SUCCEEDED');
    if (blocked) assert.match(result.recordWarning, /记录/);
    else assert.match(result.cleanupWarning, /清理/);
    f.checkVersion('new');
    assert.equal(fs.existsSync(join(f.root, '.deploy', f.request.target, 'active')), blocked);
    if (!blocked) assert.deepEqual(await f.cli('status', id), result);
  });
}

test('Node 与 Shell 的目录指纹一致，选定 Node 后执行失败不换实现', async t => {
  const f = fixture(t, { web: true });
  fs.mkdirSync(join(f.live, '.hidden'));
  for (const name of ['.hidden/a', '中 文', 'a"b', 'a\\b', 'z']) fs.writeFileSync(join(f.live, name), Buffer.alloc(150000));
  f.inject = 'node() { return 127; }';
  const plan = await f.preview();
  fs.unlinkSync(f.plan);
  f.inject = 'node() { "$TEST_NODE" "$@"; }';
  assert.deepEqual(await f.preview(), plan);
  fs.unlinkSync(f.plan);
  f.inject = 'node() { [[ $1 == -e ]]; }';
  await assert.rejects(f.preview(), /程序目录/);
});

for (const mode of ['stable', 'changed', '412', 'weak', 'missing']) {
  test('无 SHA-256 时按强 ETag 绑定分段或单连接下载 ' + mode, async t => {
    const f = fixture(t);
    delete f.detail.sha256Sum;
    const matches = [];
    f.intercept = (req, res) => {
      const probe = req.headers.range === 'bytes=0-0';
      if (!probe) matches.push(req.headers['if-match']);
      if (!probe && mode === '412') { res.writeHead(412).end(); return true; }
      if (mode !== 'missing') res.setHeader('ETag', mode === 'weak' ? 'W/"a"' : !probe && mode === 'changed' ? '"b"' : '"a"');
    };
    await f.preview();
    const result = await f.apply();
    if (mode === 'changed' || mode === '412') {
      assert.equal(result.status, 'FAILED');
      assert.deepEqual(f.calls, ['download']);
      f.checkVersion('old');
    } else assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result));
    if (mode === 'weak' || mode === 'missing') assert.deepEqual(f.ranges, ['bytes=0-0', undefined]);
    else {
      assert.ok(matches.length >= 1 && matches.every(m => m === '"a"'));
      if (mode === 'stable') assert.equal(matches.length, 4);
    }
  });
}

for (const signal of [false, true]) {
  test((signal ? '收到 TERM' : '最后一段重试耗尽') + '及时取消其余停滞连接', async t => {
    const f = fixture(t);
    process.env.WXP_DOWNLOAD_TIMEOUT_SECONDS = '12';
    let stalled = 0, failed = 0;
    f.intercept = (req, res) => {
      if (req.headers.range === 'bytes=0-0') return;
      if (!signal && req.headers.range.endsWith('-' + (f.detail.build_pkg_size - 1))) {
        failed++;
        res.writeHead(503).end();
      } else {
        stalled++;
        res.on('close', () => stalled--);
        if (signal && stalled === 4) f.child.kill('SIGTERM');
      }
      return true;
    };
    await f.preview();
    const start = Date.now();
    const result = await f.apply();
    assert.equal(result.status, 'FAILED');
    assert.equal(failed, signal ? 0 : 2);
    assert.ok(Date.now() - start < 8000);
    assert.equal(stalled, 0);
    assert.deepEqual(f.calls, ['download']);
    f.checkVersion('old');
  });
}

test('切换期间强杀后保留备份及阻塞标记，后续请求只能查状态', async t => {
  const f = fixture(t, { stopped: true });
  const { id } = await f.preview();
  f.inject = 'mv() { command mv "$@" || return 1; if [[ ${!#} == "$backup" ]]; then kill -KILL "$$"; fi; }';
  await assert.rejects(f.apply(), { signal: 'SIGKILL' });
  assert.equal((await f.cli('status', id)).status, 'IN_PROGRESS');
  const base = join(f.root, '.deploy', f.request.target);
  assert.equal(fs.readFileSync(join(base, 'active'), 'utf8'), id);
  assert.ok(fs.existsSync(join(base, id, 'backup', 'frame.jar')));
  f.request.requestId = 'other';
  await assert.rejects(f.preview(), /未完成/);
});

test('提交前版本记录变化时禁止覆盖并保留备份', async t => {
  const f = fixture(t);
  const { id } = await f.preview();
  f.inject = 'health() { echo "{}" > "$current"; health_json="{}"; }';
  const result = await f.apply();
  assert.equal(result.status, 'RECOVERY_FAILED');
  assert.match(result.error, /版本记录已变化/);
  const base = join(f.root, '.deploy', f.request.target);
  assert.equal(fs.readFileSync(join(base, 'active'), 'utf8'), id);
  assert.equal(fs.readFileSync(join(base, 'current.json'), 'utf8').trim(), '{}');
  assert.ok(fs.existsSync(join(base, id, 'backup')));
});
