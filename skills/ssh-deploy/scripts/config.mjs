import { isIPv4 } from 'node:net';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// 两个部署入口共用固定的公司站点。目标服务器和会话仍由工作区提供。
const config = JSON.parse(readFileSync(new URL('../config/defaults.json', import.meta.url), 'utf8'));
const defaults = {
  DEPLOY_MODE: config.deploy.mode,
  WXP_ITERATION: config.deploy.iteration,
  DEPLOY_APP_ROOT: config.deploy.appRoot,
  DEPLOY_APP_VERSION: config.deploy.appVersion,
  DEPLOY_LOG_ROOT: config.deploy.logRoot,
  DEPLOY_WEB_PORT: config.deploy.webPort,
  DEPLOY_SSH_USER: config.ssh.user,
  DEPLOY_SSH_PORT: config.ssh.port,
  WXP_ARTIFACT_ORIGINS: config.artifact.allowedOrigins.join(','),
  WXP_DOWNLOAD_PARTS: config.artifact.downloadParts,
  WXP_DOWNLOAD_TIMEOUT_SECONDS: config.artifact.downloadTimeoutSeconds,
};

// 保留站点在历史配置摘要中的位置，但不允许环境变量改写会话的目的地。
function effective(key) {
  if (key === 'WXP_API_HOST') return config.apiHost;
  if (key === 'WXP_BASE_URL') return config.opsBaseUrl;
  if (process.env[key] !== undefined) return process.env[key];
  if (key === 'DEPLOY_SSH_TARGETS') return JSON.stringify(config.targets[server()] ?? []);
  return defaults[key] == null ? undefined : String(defaults[key]);
}

// 配置错误必须在发送凭据或执行 SSH 之前暴露。
export function check(ok, message) {
  if (!ok) throw new Error(message);
}

export function required(key) {
  const value = effective(key)?.trim();
  check(value && !/[\x00-\x1f]/.test(value), '请配置 ' + key);
  return value;
}

export function origin(key, value = required(key)) {
  const url = URL.canParse(value) && new URL(value);
  check(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
    url.href === url.origin + '/' && (key !== 'WXP_API_HOST' || url.protocol === 'https:'),
    key + ' 必须是受信的站点源，构建站点要求 HTTPS');
  return url.origin;
}

function directory(key) {
  const dir = required(key);
  check(/^(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)+$/.test(dir), key + ' 必须是安全的 Linux 绝对目录');
  return dir;
}

export function port(value) {
  check(/^[1-9]\d{0,4}$/.test(String(value)) && Number(value) <= 65535, '端口无效');
  return Number(value);
}

export function server() {
  const ip = required('DEPLOY_SERVER');
  check(isIPv4(ip), 'DEPLOY_SERVER 必须是目标服务器 IPv4');
  return ip;
}

export function artifactOrigins() {
  return required('WXP_ARTIFACT_ORIGINS').split(',').map(v => origin('WXP_ARTIFACT_ORIGINS', v.trim()));
}

// 模块名和目录均作为单个路径段使用，不能由评论注入路径或 Shell 参数。
export function targetOf(module, endpoint) {
  check(typeof module === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/.test(module), '模块名无效');
  const short = module.replace(/^winning-dps-df-/, '');
  check(short && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(short), '模块不能用作实例标识');
  const { web } = endpoint;
  if (web !== undefined) {
    check(typeof web === 'string' && /^webui-[a-zA-Z0-9_-]+$/.test(web) && endpoint.port === undefined,
      '前端只允许登记 webui 目录');
    return { module, name: short, web };
  }
  const p = port(endpoint.port);
  return { module, name: short + '-' + p, port: p };
}

export function registered() {
  let items;
  const raw = required('DEPLOY_SSH_TARGETS');
  try { items = JSON.parse(raw); }
  catch { throw new Error('DEPLOY_SSH_TARGETS 不是有效 JSON'); }
  check(Array.isArray(items), 'DEPLOY_SSH_TARGETS 必须为数组');
  const targets = items.map(item => {
    check(item && Object.keys(item).every(k => ['module', 'port', 'web'].includes(k)), 'SSH 目标字段无效');
    return targetOf(item.module, item);
  });
  check(new Set(targets.map(t => t.name)).size === targets.length &&
    new Set(targets.map(t => t.web || t.port)).size === targets.length, 'SSH 目标重复或端口冲突');
  return targets;
}

export function layout(target) {
  const root = directory('DEPLOY_APP_ROOT');
  if (target.web) return { root, home: root + '/html', webPort: port(required('DEPLOY_WEB_PORT')) };
  const version = required('DEPLOY_APP_VERSION');
  check(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(version), 'DEPLOY_APP_VERSION 目录无效');
  return { root, home: [root, target.module, version, target.port].join('/') };
}

export function sshSettings(target) {
  const user = required('DEPLOY_SSH_USER');
  check(/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(user), 'DEPLOY_SSH_USER 无效');
  return { ...layout(target), user, ip: server(), logRoot: target.web ? '' : directory('DEPLOY_LOG_ROOT'),
    sshPort: port(required('DEPLOY_SSH_PORT')) };
}

// 只保存非密钥配置的摘要。物理实例锁独立于分组和凭据，防止切换通道绕过未决记录。
export function binding(target) {
  const keys = ['WXP_BASE_URL', 'WXP_API_HOST', 'WXP_GROUP_NAME', 'WXP_PRODUCT_NAME', 'WXP_PRODUCT_BRANCH',
    'WXP_ARTIFACT_ORIGINS', 'WXP_ITERATION', 'DEPLOY_SERVER', 'DEPLOY_MODE', 'DEPLOY_APP_ROOT', 'DEPLOY_APP_VERSION',
    'DEPLOY_SSH_USER', 'DEPLOY_SSH_PORT', 'DEPLOY_LOG_ROOT', 'DEPLOY_WEB_PORT', 'DEPLOY_SSH_TARGETS'];
  // 旧记录将省略的 SSH 默认端口编码为 null，保留这一约定和原字段顺序。
  const values = keys.map(key => {
    const value = effective(key);
    if (key === 'DEPLOY_SSH_PORT' && value === '22') return null;
    return value;
  });
  return createHash('sha256').update(JSON.stringify([target.name, ...values])).digest('hex');
}
