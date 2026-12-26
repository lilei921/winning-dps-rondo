/**
 * clients/agent-env.ts — agent 级环境变量 secret store（docs/plans/agent级环境变量供给方案.md D1）。
 *
 * 事实源分两层：键在仓内（provisioning.json agent.env 段，只含引用、永不含值），
 * 值在仓外本机 secret store（~/.multica/secrets/agent-env.json，仓外唯一值来源）。
 *
 * PAT 红线：值只在内存持有，永不进 stdout/stderr 日志/argv——消费方（provision）经
 * `agent env set --custom-env-stdin` 传递。本模块的错误消息同样只出键名/引用名，不出值。
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { UnknownError } from "../cli/errors.js";
import { gitTfsIdentityPairs } from "./git-identity.js";

export interface AgentEnvStore {
  /** 非密共享值：manifest 以 "shared" 引用，按键名查这里（如 TFS_URL）。 */
  shared?: Record<string, string>;
  /** 密值：manifest 以 "secret:<名>" 引用，按名查这里（如 tfs_sync_pat）。 */
  secrets?: Record<string, string>;
}

/** 仓外 secret store 默认路径（Windows: %USERPROFILE%\.multica\secrets\agent-env.json）。 */
export function agentEnvStorePath(): string {
  return join(homedir(), ".multica", "secrets", "agent-env.json");
}

/** 装载 secret store；缺文件/坏 JSON/结构非法 → exit 3 明确报错（方案 §3.2）。 */
export function loadAgentEnvStore(path: string = agentEnvStorePath()): AgentEnvStore {
  if (!existsSync(path)) {
    throw new UnknownError(
      `agent env secret store 不存在: ${path}（manifest 声明了 agent env 引用；请按 docs/plans/agent级环境变量供给方案.md D1 建立该文件）`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (exc) {
    throw new UnknownError(`agent env secret store 不是合法 JSON (${path}): ${exc}`);
  }
  const store = raw as AgentEnvStore;
  for (const section of ["shared", "secrets"] as const) {
    const v = store[section];
    if (v !== undefined && (typeof v !== "object" || v === null || Array.isArray(v))) {
      throw new UnknownError(`agent env secret store 的 ${section} 段必须是对象 (${path})`);
    }
  }
  return store;
}

/** 合法环境变量键名（POSIX 可移植子集）。 */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** secret 引用名：非密标识，可进仓；限定字符集防路径注入式误用。 */
export const SECRET_REF_RE = /^[A-Za-z0-9_.@-]+$/;

/**
 * derived 引用（2026-12-09，272813 实证修复）：值不来自 store 条目，而由 store 的
 * TFS_URL + tfs_pat 现场派生。目前唯一族：git_tfs_identity —— 把 gitTfsIdentityPairs
 * 展开成 GIT_CONFIG_COUNT/KEY_n/VALUE_n 五键写进 Run env，agent 在 Run 里手敲 git
 * （不经 rondo spawn）push 也带 bot 身份、不被 Windows 凭据管理器静默接管。
 */
export const DERIVED_GIT_TFS_IDENTITY = "git_tfs_identity";
/** manifest 哨兵键：derived:git_tfs_identity 的唯一合法挂点；解析时被五键替换，自身不进 env。 */
export const GIT_TFS_IDENTITY_SENTINEL = "GIT_CONFIG_TFS_IDENTITY";

/**
 * manifest agent.env 静态校验（方案 §3.1）：返回问题清单（空 = 通过）。
 * 只校验形态，不解析引用（解析在执行期，缺 secret store 的机器上 dry-run 静态校验仍可用）。
 * 值只允许 "shared" | "secret:<名>" 两种引用形态——直接写字面量一律拒绝（值永不在仓内）。
 * 注：JSON 对象重复键在 JSON.parse 层已被静默去重，无法事后检测，靠 review 防线。
 */
export function validateAgentEnvSpec(dir: string, env: unknown): string[] {
  const problems: string[] = [];
  if (env === undefined) return problems;
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    problems.push(`agent ${dir} 的 env 必须是对象（键 → "shared" | "secret:<名>"）`);
    return problems;
  }
  for (const [key, ref] of Object.entries(env as Record<string, unknown>)) {
    if (!ENV_KEY_RE.test(key)) {
      problems.push(`agent ${dir} 的 env 含非法键名: ${JSON.stringify(key)}（须匹配 ${ENV_KEY_RE}）`);
    }
    if (ref === "shared") {
      if (key === GIT_TFS_IDENTITY_SENTINEL) {
        problems.push(`agent ${dir} 的 env.${key} 是 derived 哨兵键，只接受 "derived:${DERIVED_GIT_TFS_IDENTITY}" 引用`);
      }
      continue;
    }
    if (typeof ref === "string" && ref.startsWith("secret:")) {
      const name = ref.slice("secret:".length);
      if (!SECRET_REF_RE.test(name)) {
        problems.push(`agent ${dir} 的 env.${key} 含非法 secret 引用名: ${JSON.stringify(ref)}`);
      }
      if (key === GIT_TFS_IDENTITY_SENTINEL) {
        problems.push(`agent ${dir} 的 env.${key} 是 derived 哨兵键，只接受 "derived:${DERIVED_GIT_TFS_IDENTITY}" 引用`);
      }
      continue;
    }
    if (typeof ref === "string" && ref.startsWith("derived:")) {
      const name = ref.slice("derived:".length);
      if (name !== DERIVED_GIT_TFS_IDENTITY) {
        problems.push(`agent ${dir} 的 env.${key} 含未知 derived 引用名: ${JSON.stringify(ref)}（目前仅支持 derived:${DERIVED_GIT_TFS_IDENTITY}）`);
      } else if (key !== GIT_TFS_IDENTITY_SENTINEL) {
        problems.push(`agent ${dir} 的 env.${key} 引用了 derived:${DERIVED_GIT_TFS_IDENTITY}，但它只能挂在哨兵键 ${GIT_TFS_IDENTITY_SENTINEL} 上（解析时展开为 GIT_CONFIG_* 五键）`);
      }
      continue;
    }
    problems.push(`agent ${dir} 的 env.${key} 只接受 "shared" | "secret:<名>" | "derived:<名>" 引用形态，拒绝仓内字面量值`);
  }
  return problems;
}

/**
 * 引用解析（方案 §3.2 + v1.3 工作区分键）：spec（键 → 引用）+ store → 完整键值 map。
 * 缺引用 → exit 3 明确报错（只出键名/引用名）。结果按值排序无关——调用方不得打印。
 *
 * scope（工作区 slug）传入时按 "名@scope" 优先、裸名兜底的顺序解析（shared 与 secrets
 * 同规则）——同一 manifest 引用在不同工作区解析出不同值（bot 工作区喂 AI003 PAT、
 * 个人工作区喂个人 PAT），值的分叉全部落在仓外 store，manifest 保持全局唯一。
 */
export function resolveAgentEnv(
  dir: string,
  spec: Record<string, string>,
  store: AgentEnvStore,
  scope?: string,
): Record<string, string> {
  /** scope 优先的两级查表；返回 undefined = 两级都缺。 */
  const pick = (section: Record<string, string> | undefined, name: string): string | undefined => {
    if (!section) return undefined;
    if (scope) {
      const scoped = section[`${name}@${scope}`];
      if (typeof scoped === "string" && scoped !== "") return scoped;
    }
    const v = section[name];
    return typeof v === "string" && v !== "" ? v : undefined;
  };
  const out: Record<string, string> = {};
  for (const [key, ref] of Object.entries(spec)) {
    if (ref === "shared") {
      const v = pick(store.shared, key);
      if (v === undefined) {
        throw new UnknownError(
          `agent ${dir} 的 env.${key} 引用 shared，但 secret store 的 shared 段缺该键` +
            (scope ? `（已查 ${key}@${scope} 与 ${key}）` : ""),
        );
      }
      out[key] = v;
    } else if (ref === `derived:${DERIVED_GIT_TFS_IDENTITY}`) {
      // 派生 git TFS 身份五键（哨兵键自身不进 env）。原料 = shared.TFS_URL + secrets.tfs_pat，
      // 同走 scope 两级查表；缺料 fail-closed（只出键名/引用名，不出值）。
      const tfsUrl = pick(store.shared, "TFS_URL");
      if (tfsUrl === undefined) {
        throw new UnknownError(
          `agent ${dir} 的 env.${key} 派生 git 身份需要 shared.TFS_URL，但 secret store 的 shared 段缺该键` +
            (scope ? `（已查 TFS_URL@${scope} 与 TFS_URL）` : ""),
        );
      }
      let origin: string;
      try {
        origin = new URL(tfsUrl).origin;
      } catch {
        throw new UnknownError(`agent ${dir} 的 env.${key} 派生 git 身份失败：shared.TFS_URL 不是合法 URL（值不出日志）`);
      }
      const pat = pick(store.secrets, "tfs_pat");
      if (pat === undefined) {
        throw new UnknownError(
          `agent ${dir} 的 env.${key} 派生 git 身份需要 secrets.tfs_pat，但 secret store 的 secrets 段缺该条目` +
            (scope ? `（已查 tfs_pat@${scope} 与 tfs_pat）` : ""),
        );
      }
      const pairs = gitTfsIdentityPairs(origin, pat);
      out.GIT_CONFIG_COUNT = String(pairs.length);
      pairs.forEach(([k, v], i) => {
        out[`GIT_CONFIG_KEY_${i}`] = k;
        out[`GIT_CONFIG_VALUE_${i}`] = v;
      });
    } else {
      const name = ref.slice("secret:".length);
      const v = pick(store.secrets, name);
      if (v === undefined) {
        throw new UnknownError(
          `agent ${dir} 的 env.${key} 引用 ${ref}，但 secret store 的 secrets 段缺该条目` +
            (scope ? `（已查 ${name}@${scope} 与 ${name}）` : ""),
        );
      }
      out[key] = v;
    }
  }
  return out;
}
