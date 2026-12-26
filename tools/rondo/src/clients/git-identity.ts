/**
 * clients/git-identity.ts — git 推送身份注入（docs/plans/git推送身份注入方案.md v1.0）。
 *
 * 背景（真机实证）：Windows 凭据管理器按 host 存凭据且优先于 GIT_ASKPASS——bot Run
 * 里 rondo 的 git push 会被机器凭据静默接管（服务端 pushedBy = 机主而非 bot）。
 *
 * 机制：进程 env 有 TFS_PAT 时，向子进程 env 追加 GIT_CONFIG_* 配置（git 2.31+）：
 *   credential.<origin>.helper = ""     —— 仅对 TFS host 禁用凭据 helper（挡凭据管理器）
 *   http.<origin>.extraHeader  = Authorization: Basic base64(":<TFS_PAT>")
 *
 * 红线与边界：
 * - PAT 只经 env 传递，永不进 argv（runCommand 会把 argv 打进命令回显日志）；
 * - 两条配置一律按 scheme://host:port 限定——非 TFS remote（gitee 等）不受影响，
 *   否则 TFS PAT 会随 Authorization 头泄给第三方；
 * - TFS_PAT 不在场 = env 逐字节原样返回（个人纯机器凭据流零变化）。
 */

import { loadConfig } from "../tfs/config.js";

/**
 * TFS host 限定串（scheme://host:port）：优先取传入 env 的 TFS_SERVER_URL/TFS_URL
 * （bot Run 里 agent env 恒注入 TFS_URL）；都没有时回落 loadConfig()（config 文件/
 * 内置默认）。解析失败返回 null = 放弃注入（宁可不注入也不造成无限定 header）。
 */
function tfsOrigin(env: NodeJS.ProcessEnv): string | null {
  const raw = env.TFS_SERVER_URL || env.TFS_URL;
  if (raw) {
    try {
      return new URL(raw).origin;
    } catch {
      return null;
    }
  }
  try {
    return new URL(loadConfig().serverUrl).origin;
  } catch {
    return null;
  }
}

/**
 * TFS git 身份配置对（origin 限定）：helper 置空挡凭据管理器 + extraHeader 带 PAT。
 * 两处复用：withGitIdentityEnv（rondo spawn 时向子进程追加）与 agent env 供给
 * （agent-env.ts 的 derived:git_tfs_identity 展开——agent 在 Run 里手敲 git 也覆盖）。
 */
export function gitTfsIdentityPairs(origin: string, pat: string): Array<readonly [string, string]> {
  return [
    [`credential.${origin}.helper`, ""],
    [`http.${origin}.extraHeader`, `Authorization: Basic ${Buffer.from(`:${pat}`, "utf8").toString("base64")}`],
  ];
}

/**
 * TFS_PAT 在场时向 env 追加 git 身份配置（返回新对象）；不在场原样返回传入对象。
 * 既有 GIT_CONFIG_COUNT 按序号追加不覆盖；COUNT 非法时从 0 重建（该变量本就由
 * 本函数族管理，外部乱设按覆盖处理）。
 */
export function withGitIdentityEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const pat = env.TFS_PAT;
  if (!pat) return env;
  const origin = tfsOrigin(env);
  if (!origin) return env;

  const out: NodeJS.ProcessEnv = { ...env };
  const cur = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  const start = Number.isInteger(cur) && cur >= 0 ? cur : 0;
  const pairs = gitTfsIdentityPairs(origin, pat);
  out.GIT_CONFIG_COUNT = String(start + pairs.length);
  pairs.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = key;
    out[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  return out;
}
