// 通过 SSH stdin 整体发送到 Linux。此文件只依赖 Node 内置模块和服务器系统工具。
import * as fs from 'node:fs';
import { join, dirname, basename, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

class DeployError extends Error {}
function requireOk(condition, reason) {
  if (!condition) throw new DeployError(reason);
}
const reason = e => e instanceof DeployError ? e.message : '系统操作失败，请检查对应阶段的权限、工具及可用空间';
const read = path => JSON.parse(fs.readFileSync(path, 'utf8'));
const now = () => new Date().toISOString();
function save(path, value) {
  const temp = path + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, path);
}

function command(file, args, cwd, timeout = 30000) {
  try {
    return execFileSync(file, args, {
      cwd, timeout, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', file === 'sh' ? 'ignore' : 'pipe', 'ignore'], windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', UNZIP: '', UNZIPOPT: '', ZIPINFO: '', ZIPINFOOPT: '' },
    });
  } catch (error) {
    const step = file === 'unzip' ? ' ' + args[0] : '';
    throw new DeployError(file + step + ' 执行失败或超时，退出码 ' + (error.status ?? error.code));
  }
}

function directory(path) {
  requireOk(fs.realpathSync(path) === path && fs.statSync(path).isDirectory(), '目录缺失或指向其他路径');
}

function room(path, bytes) {
  const disk = fs.statfsSync(path);
  requireOk(disk.bavail * disk.bsize > bytes + 256 * 1024 * 1024, '可用磁盘空间不足');
}

// 文件内容和相对路径共同标识版本。禁止跟随目录内链接或把设备文件纳入备份。
function files(root) {
  const result = [];
  function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = fs.lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else {
        requireOk(stat.isFile() && stat.nlink === 1, '程序目录含链接或特殊文件');
        result.push(path);
      }
    }
  }
  walk(root);
  return result;
}

async function fingerprint(root, target, verifyJar = false) {
  directory(root);
  const paths = files(root);
  // 停机实例不会通过拉起进程暴露错包，必须在切换前识别模块本身的 jar。
  const module = target.module.replace(/^winning-dps-df-/, '');
  const jar = new RegExp('^(?:winning-dps-df-)?' + module + '(?:-[0-9][a-zA-Z0-9._-]*)?\\.jar$');
  const keys = target.web ? [join(root, 'index.html')] : paths.filter(p => jar.test(basename(p)));
  requireOk(keys.length === 1 && paths.includes(keys[0]) && fs.statSync(keys[0]).size > 0,
    '缺少非空 index.html 或无法唯一识别目标业务 jar');
  if (!target.web && verifyJar) command('unzip', ['-tqq', keys[0]], undefined, 120000);
  const hash = createHash('sha256');
  for (const path of paths) {
    const stat = fs.statSync(path);
    hash.update(JSON.stringify([relative(root, path), stat.size, stat.mode]));
    for await (const chunk of fs.createReadStream(path)) hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function download(url, info, dir, upload) {
  const zip = join(dir, 'artifact.zip');
  const tmp = zip + '.downloading';
  let body;
  if (upload) {
    directory(upload);
    const file = join(upload, 'artifact.zip');
    requireOk(fs.lstatSync(file).isFile(), '上传文件异常');
    body = fs.createReadStream(file);
  } else {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15 * 60000) });
    requireOk(response.status === 200 && response.body, '制品下载失败');
    body = response.body;
  }
  const hashes = Object.keys(info.checksums).map(name => [name, createHash(name)]);
  let size = 0;
  await pipeline(body, async function* (source) {
    for await (const chunk of source) {
      size += chunk.length;
      requireOk(size <= info.size, '下载内容大于预期');
      for (const [, hash] of hashes) hash.update(chunk);
      yield chunk;
    }
  }, fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
  requireOk(size === info.size, '下载字节数不符');
  for (const [name, hash] of hashes) requireOk(hash.digest('hex') === info.checksums[name], name + ' 校验失败');
  fs.renameSync(tmp, zip);
  return zip;
}

// 解压前同时核查文件名、类型、数量和解压空间。只接受普通文件和目录。
export function unpack(zip, staging, target) {
  const lines = command('unzip', ['-Z', '-l', zip]).trimEnd().split(/\r?\n/);
  const names = command('unzip', ['-Z', '-1', zip]).trimEnd().split(/\r?\n/);
  const count = Number(lines[1]?.match(/number of entries:\s*(\d+)/)?.[1]);
  requireOk(count === names.length && count > 0 && lines.length === count + 3, 'ZIP 目录信息异常');
  const seen = new Set();
  let bytes = 0;
  for (const [index, name] of names.entries()) {
    const entry = lines[index + 2];
    const meta = entry.match(/^([-d])\S*\s+\S+\s+\S+\s+(\d+)\s+/);
    requireOk(meta && entry.endsWith(' ' + name) && !/[\x00-\x1f\\:]/.test(name) &&
      !name.replace(/\/$/, '').split('/').some(p => !p || p === '..' || p === '.') &&
      !seen.has(name), 'ZIP 含危险路径、链接或重复项');
    seen.add(name);
    bytes += Number(meta[2]);
  }
  room(dirname(zip), bytes);
  command('unzip', ['-tqq', zip], undefined, 300000);
  fs.mkdirSync(staging);
  command('unzip', ['-qq', '-n', zip, '-d', staging], undefined, 300000);
  const paths = files(staging);
  requireOk(paths.reduce((n, path) => n + fs.statSync(path).size, 0) === bytes, '解压后文件总大小不符');
  const roots = new Set();
  for (const path of paths) {
    let parent = dirname(path);
    while (parent !== staging) {
      if (target.web ? basename(parent).startsWith('webui-') : basename(parent) === 'boot') roots.add(parent);
      parent = dirname(parent);
    }
  }
  const [selected] = roots;
  requireOk(roots.size === 1 && basename(selected) === (target.web || 'boot'), '包内程序目录不唯一或与目标不匹配');
  return selected;
}

// Nginx 的 SPA 回退可能对缺失的静态资源也返回 200，必须比较实际内容。
export async function checkSite(live, web) {
  const asset = files(live).find(path => /\.(js|css)$/i.test(path));
  const checks = [join(live, 'index.html')];
  if (asset) checks.push(asset);
  for (const file of checks) {
    const path = relative(live, file).split(/[\\/]/).map(encodeURIComponent).join('/');
    const res = await fetch('http://172.17.1.96:8888/' + web + '/' + path,
      { signal: AbortSignal.timeout(5000), redirect: 'error', cache: 'no-store' });
    requireOk(res.status === 200 && Buffer.from(await res.arrayBuffer()).equals(fs.readFileSync(file)),
      '前端 HTTP 入口或资源与当前文件不一致');
  }
  return checks.length;
}

// Linux 进程身份通过 Java 启动路径和 ss 显示的实际监听 PID 交叉核对。
function service(target, home, live) {
  function running(allowStarting = false) {
    const pids = [];
    for (const pid of fs.readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
      const proc = '/proc/' + pid;
      try {
        const args = fs.readFileSync(proc + '/cmdline', 'utf8').split('\0');
        if (basename(args[0]) !== 'java') continue;
        if (args.some(s => s.includes(home + '/')) || fs.readlinkSync(proc + '/cwd') === home) pids.push(pid);
      } catch (e) {
        if (!['ENOENT', 'EACCES', 'EPERM', 'ESRCH'].includes(e.code)) throw e;
      }
    }
    const listeners = command('ss', ['-H', '-ltnp', 'sport = :' + target.port]).trim();
    if (!pids.length && !listeners) return null;
    if (allowStarting && pids.length === 1 && !listeners) return pids[0];
    requireOk(pids.length === 1 && listeners && listeners.split('\n').every(line => line.includes('pid=' + pids[0] + ',')),
      'Java 实例与监听端口不一致');
    return pids[0];
  }

  // 只检查本次启动以来的日志，忽略历史报错。
  function logs() {
    const paths = [join(home, 'logs'), join(home, 'ms_logs'), '/winning/log/' + target.port + '-' + target.port + '/logs'];
    const result = new Map();
    for (const path of paths) {
      if (!fs.existsSync(path)) continue;
      for (const name of fs.readdirSync(path)) {
        if (!/\.(log|out)$/.test(name)) continue;
        const file = fs.realpathSync(join(path, name));
        const stat = fs.statSync(file);
        if (stat.isFile()) result.set(file, stat);
      }
    }
    return result;
  }
  let previous = new Map();
  function checkLogs() {
    for (const [path, stat] of logs()) {
      const old = previous.get(path);
      const offset = old && old.ino === stat.ino && old.size <= stat.size ? old.size : 0;
      const buf = Buffer.alloc(Math.min(1024 * 1024, stat.size - offset));
      const fd = fs.openSync(path, 'r');
      try { fs.readSync(fd, buf, 0, buf.length, stat.size - buf.length); }
      finally { fs.closeSync(fd); }
      requireOk(!/APPLICATION FAILED TO START|OutOfMemoryError|BindException|\bFATAL\b/i.test(buf.toString()), '启动日志含致命错误');
    }
  }

  async function httpCheck() {
    if (target.web) {
      return checkSite(live, target.web);
    } else if (target.healthPath) {
      const res = await fetch('http://127.0.0.1:' + target.port + target.healthPath,
        { signal: AbortSignal.timeout(5000), redirect: 'error' });
      requireOk(res.ok, '后端 HTTP 健康检查失败');
      await res.body?.cancel();
    }
  }

  return {
    inspect() {
      command('unzip', ['-v']);
      command('flock', ['--version']);
      if (target.web) return null;
      for (const name of ['startup.sh', 'stop.sh', 'run.sh']) {
        const path = join(home, name);
        requireOk(fs.lstatSync(path).isFile(), '启停脚本无效');
        fs.accessSync(path, fs.constants.R_OK);
      }
      previous = logs();
      return running();
    },
    process: () => running(true),
    async stop(pid) {
      requireOk(running(true) === pid, '停止前实例 PID 已发生变化');
      command('sh', ['stop.sh'], home, 60000);
      for (let i = 0; i < 30; i++) {
        if (!fs.existsSync('/proc/' + pid) && !running()) return;
        await sleep(1000);
      }
      throw new DeployError('旧进程或端口未释放');
    },
    start() {
      previous = logs();
      command('sh', ['startup.sh'], home, 60000);
    },
    async health(shouldRun) {
      if (!target.web && !shouldRun) {
        requireOk(!running(), '原停机实例被意外启动');
        return { stopped: true };
      }
      let consecutive = 0;
      let priorPid;
      for (let i = 0; i < (target.web ? 6 : 60); i++) {
        await sleep(2000);
        if (!target.web) checkLogs();
        try {
          const pid = target.web ? null : running();
          requireOk(target.web || pid, '等待进程启动');
          const checkedFiles = await httpCheck();
          if (priorPid !== pid) consecutive = 0;
          priorPid = pid;
          if (++consecutive >= 3) return { pid, http: !!(target.web || target.healthPath), checkedFiles,
            logFiles: target.web ? undefined : logs().size, consecutive };
        } catch { consecutive = 0; }
      }
      throw new DeployError('健康检查超时');
    },
  };
}


// 工作目录位于站点和实例目录之外。预演只读，实际变更由 SSH 入口的实例锁串行化。
export async function execute(message, { root = '/winning/app', makeService = service, getZip = download } = {}) {
  const { action, target, id, info, original } = message;
  const home = target.web ? join(root, 'html') : join(root, target.module, '1.0.1', String(target.port));
  const live = join(home, target.web || 'boot');
  const base = join(root, '.deploy', target.name);
  const dir = join(base, id);
  const state = join(dir, 'state.json');
  const current = join(base, 'current.json');
  const active = join(base, 'active');
  const backup = join(dir, 'backup');
  const staging = join(dir, 'staging');
  const svc = makeService(target, home, live);
  directory(root);
  for (const p of [dirname(base), base, dir]) if (fs.existsSync(p)) directory(p);
  if (action === 'status') {
    requireOk(fs.existsSync(state), '未查到部署记录，不能据此重新执行');
    return read(state);
  }
  requireOk(!fs.existsSync(active), '存在未完成或恢复失败的操作，请核查实例');
  requireOk(!fs.existsSync(dir), '本次请求已有记录，请按部署 ID 查询');
  const rollback = action === 'rollback';
  const old = fs.existsSync(current) ? read(current) : null;
  async function inspect() {
    directory(home);
    fs.accessSync(home, fs.constants.W_OK);
    const work = [base, dirname(base), root].find(p => fs.existsSync(p));
    fs.accessSync(work, fs.constants.W_OK);
    requireOk(fs.statSync(work).dev === fs.statSync(home).dev && fs.statSync(live).dev === fs.statSync(home).dev,
      '工作区和线上目录必须位于同一文件系统');
    const pid = svc.inspect();
    const actual = await fingerprint(live, target);
    requireOk(!old || old.fingerprint === actual, '线上内容与当前部署记录不符，请先核实手工变更');
    return { status: 'READY', path: live, previous: old?.id ?? null, pid, fingerprint: actual };
  }
  const before = await inspect();
  if (!rollback) room(root, info.size);
  if (action === 'plan') return before;
  requireOk(rollback || (action === 'apply' && isDeepStrictEqual(message.before, before)), '当前版本或运行状态已变化，请重新预演');
  let prior;
  if (rollback) {
    requireOk(old?.id === original && old.fingerprint === before.fingerprint, '已有新版本或当前文件已变化，拒绝回滚');
    const source = join(base, original);
    directory(source);
    prior = read(join(source, 'state.json'));
    requireOk(prior.status === 'SUCCEEDED' && prior.action === 'apply' && prior.id === original &&
      prior.before.fingerprint === await fingerprint(join(source, 'backup'), target), '指定备份不可用或内容不符');
  }

  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  directory(base);
  fs.mkdirSync(dir, { mode: 0o700 });
  const record = { id, action, original, environment: target.environment, target: target.name, before,
    artifact: rollback ? prior.previousArtifact : info, previousArtifact: old?.artifact ?? null,
    started: now(), status: 'IN_PROGRESS', phase: 'prepare' };
  save(state, record);
  fs.writeFileSync(active, id, { flag: 'wx', mode: 0o600 });
  const wasRunning = !!before.pid;
  let touched = false;
  let moved = false;
  let installed = false;
  try {
    let source;
    if (rollback) {
      // 复制到暂存区，保留原备份，回滚本身失败时仍能恢复执行前的版本。
      fs.cpSync(join(base, original, 'backup'), staging, { recursive: true, errorOnExist: true, force: false });
      source = staging;
    } else {
      const zip = await getZip(message.url, info, dir, message.upload);
      source = unpack(zip, staging, target);
    }
    record.fingerprint = await fingerprint(source, target, true);
    if (rollback) requireOk(record.fingerprint === prior.before.fingerprint, '恢复副本与原备份不符');
    requireOk(isDeepStrictEqual(await inspect(), before), '准备期间线上文件或运行状态发生变化');
    record.phase = 'switch';
    save(state, record);
    if (wasRunning) {
      touched = true;
      await svc.stop(before.pid);
    }
    fs.renameSync(live, backup);
    moved = touched = true;
    fs.renameSync(source, live);
    installed = true;
    record.phase = 'health';
    save(state, record);
    if (wasRunning) await svc.start();
    record.health = await svc.health(wasRunning);
    requireOk(await fingerprint(live, target) === record.fingerprint, '运行目录与暂存内容不一致');
    save(current, { id, fingerprint: record.fingerprint, artifact: record.artifact });
    record.status = 'SUCCEEDED';
  } catch (error) {
    record.error = reason(error);
    record.status = 'FAILED';
    if (touched) {
      try {
        // 部分启动的 Java 进程可能尚未监听端口，也必须先确认身份并停止。
        if (installed) {
          if (!target.web) {
            const pid = svc.process();
            if (pid) await svc.stop(pid);
          }
          fs.renameSync(live, join(dir, 'failed'));
        }
        if (moved) fs.renameSync(backup, live);
        requireOk(await fingerprint(live, target) === before.fingerprint, '恢复后的文件与原始版本不符');
        if (wasRunning && !svc.process()) await svc.start();
        record.recoveryHealth = await svc.health(wasRunning);
        record.status = 'FAILED_RESTORED';
      } catch (restoreError) {
        record.status = 'RECOVERY_FAILED';
        record.recoveryError = reason(restoreError);
      }
    }
  }
  record.finished = now();
  save(state, record);
  if (record.status !== 'RECOVERY_FAILED') {
    fs.unlinkSync(active);
    try {
      // 只清理本次暂存文件，以及已成功且超过保留数量的已登记备份。
      for (const file of ['artifact.zip', 'artifact.zip.downloading', 'staging']) {
        fs.rmSync(join(dir, file), { recursive: true, force: true });
      }
      if (record.status === 'SUCCEEDED') prune(base, target, id);
    } catch {
      record.cleanupWarning = '暂存或历史备份清理未完成';
      save(state, record);
    }
  }
  return record;
}

function prune(base, target, currentId) {
  const completed = [];
  for (const name of fs.readdirSync(base)) {
    if (name === currentId || !name.startsWith(target.name + '.') || !/^[\w.-]+$/.test(name)) continue;
    const dir = join(base, name);
    directory(dir);
    const state = join(dir, 'state.json');
    if (!fs.existsSync(state) || !fs.existsSync(join(dir, 'backup'))) continue;
    const item = read(state);
    if (item.status === 'SUCCEEDED' && item.id === name && item.target === target.name) completed.push(item);
  }
  completed.sort((a, b) => b.finished.localeCompare(a.finished));
  for (const item of completed.slice(target.keep - 1)) {
    const backup = join(base, item.id, 'backup');
    directory(backup);
    fs.rmSync(backup, { recursive: true });
  }
}

export async function main(message) {
  try {
    requireOk(process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 20 &&
      process.getuid() !== 0, '需要普通用户的 Linux Node.js 20+ 环境');
    // 中转目录由服务端独占创建，名称不来自工单。清理只涉及本次传输的文件。
    if (message.action === 'prepare-upload') {
      room('/winning/app', message.info.size * 2);
      const upload = fs.mkdtempSync('/winning/app/.wxp-upload-');
      console.log(JSON.stringify({ upload }));
      return;
    }
    if (message.upload) {
      requireOk(/^\/winning\/app\/\.wxp-upload-[a-zA-Z0-9]{6}$/.test(message.upload), '非法中转目录');
      directory(message.upload);
      if (message.action === 'cleanup-upload') {
        fs.rmSync(join(message.upload, 'artifact.zip'), { force: true });
        fs.rmdirSync(message.upload);
        console.log(JSON.stringify({ cleaned: true }));
        return;
      }
    }
    console.log(JSON.stringify(await execute(message)));
  } catch (error) {
    console.log(JSON.stringify({ id: message.id, status: 'BLOCKED', error: reason(error) }));
  }
}
