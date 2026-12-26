/**
 * clients/config-discovery.ts — repo-registry.json 固定候选自动发现（MULT-7 P1-1/P1-2）。
 *
 * 背景：Skill 渲染到 Run workdir 的 Agent 点目录（如 `.claude`/`.codex`/`.pi`/`.agents`）
 * 下的 `skills/<skill>/config/repo-registry.json`，Agent 每轮开工需手工探测配置路径；
 * 本模块从 cwd 向上逐级探测固定候选（Agent 点目录按字典序 + 直接 `skills/`），
 * 首个命中即用（不猜、不读全局随机路径）。显式 --config 仍优先。
 */

import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadConfig, type BaseRegistryConfig } from "./config.js";

/** 固定候选 Skill 顺序（同一级按序探测，命中即停）。 */
export const CONFIG_DISCOVERY_SKILLS = ["engineering", "delivery", "analysis"] as const;

export interface ConfigDiscoveryResult {
  found: boolean;
  path: string | null;
  probes: string[];
}

/** 同级候选 Agent 根：直接 `skills/` + 所有点目录（字典序；含 `.claude`/`.codex`/`.pi`/`.agents` 等）。 */
function skillRootCandidates(dir: string): string[] {
  const roots = [join(dir, "skills")];
  let entries: Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }> = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const dotted = entries
    .filter((e) => e.name.startsWith(".") && (e.isDirectory() || e.isSymbolicLink()))
    .map((e) => e.name)
    .sort();
  for (const name of dotted) roots.push(join(dir, name, "skills"));
  return roots;
}

/** 从 startDir 向上逐级探测 `<agent-root>/skills/<skill>/config/repo-registry.json`（不绑定具体 Agent 目录名）。 */
export function discoverRepoRegistry(startDir: string = process.cwd()): ConfigDiscoveryResult {
  const probes: string[] = [];
  let dir = resolve(startDir);
  for (;;) {
    for (const skillsRoot of skillRootCandidates(dir)) {
      for (const skill of CONFIG_DISCOVERY_SKILLS) {
        const candidate = join(skillsRoot, skill, "config", "repo-registry.json");
        probes.push(candidate);
        if (existsSync(candidate)) return { found: true, path: candidate, probes };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { found: false, path: null, probes };
}

export interface ConfigResolveResult {
  ok: boolean;
  cfg: BaseRegistryConfig | null;
  configPath: string | null;
  source: "arg" | "discovered" | null;
  code?: "config_missing" | "config_invalid";
  reason?: string;
  probes?: string[];
}

/**
 * 解析 repo-registry 配置：显式 configArg 优先（缺失/非法 → FAIL 语义）；
 * 缺省走固定候选发现（无命中 → config_missing 并附已探测路径）。fail-closed，不猜。
 */
export function resolveRepoRegistryConfig(
  configArg: string | undefined,
  opts: { startDir?: string } = {},
): ConfigResolveResult {
  const explicit = typeof configArg === "string" ? configArg.trim() : "";
  if (explicit) {
    const configPath = resolve(explicit);
    if (!existsSync(configPath)) {
      return {
        ok: false, cfg: null, configPath, source: "arg", code: "config_missing",
        reason: `--config 指定的配置文件不存在: ${configPath}`,
      };
    }
    try {
      const cfg = loadConfig<BaseRegistryConfig>(configPath, { requireRegistry: true, requireTfs: false });
      return { ok: true, cfg, configPath, source: "arg" };
    } catch (exc) {
      return {
        ok: false, cfg: null, configPath, source: "arg", code: "config_invalid",
        reason: exc instanceof Error ? exc.message : String(exc),
      };
    }
  }
  const found = discoverRepoRegistry(opts.startDir);
  if (!found.found || !found.path) {
    return {
      ok: false, cfg: null, configPath: null, source: null, code: "config_missing",
      reason: "未在 cwd 向上发现 repo-registry.json（固定候选 <agent-root>/skills/{engineering,delivery,analysis}/config/，agent-root 为直接 skills 或点目录）",
      probes: found.probes,
    };
  }
  try {
    const cfg = loadConfig<BaseRegistryConfig>(found.path, { requireRegistry: true, requireTfs: false });
    return { ok: true, cfg, configPath: found.path, source: "discovered" };
  } catch (exc) {
    return {
      ok: false, cfg: null, configPath: found.path, source: "discovered", code: "config_invalid",
      reason: exc instanceof Error ? exc.message : String(exc),
    };
  }
}


/** Skill 目录布局（从已解析的 repo-registry.json 反推 `<任何>/skills` 根；找不到返回 null）。 */
export interface SkillLayout {
  skill: string;
  skills_root: string;
  skill_root: string;
  contracts_root: string;
  contracts_references_root: string;
}

/**
 * 由配置路径定位当前工作区技能根（不绑定具体 Agent/Client 的点目录名）：
 *   `<...>/<agent-root>/skills/<skill>/config/repo-registry.json` → `<...>/<agent-root>/skills`
 * 任何 Agent/Client 目录只要沿用 `skills/<skill>/config` 布局即可推导。
 * 返回值仅路径事实，不读文件；不属于该布局时返回 null（不猜）。
 */
export function resolveSkillLayout(configPath: string, skill: string): SkillLayout | null {
  const skillName = skill.trim();
  if (!skillName) return null;
  let dir = dirname(resolve(configPath));
  for (;;) {
    if (basename(dir) === "skills" && dirname(dir) !== dir) {
      const skillsRoot = dir;
      return {
        skill: skillName,
        skills_root: skillsRoot,
        skill_root: join(skillsRoot, skillName),
        contracts_root: join(skillsRoot, "contracts"),
        contracts_references_root: join(skillsRoot, "contracts", "references"),
      };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** triage/preflight 输出字段：skill_root / skills_root / contracts_root / contracts_references_root。 */
export function skillLayoutFields(configPath: string, skill: string): Record<string, string> {
  const layout = resolveSkillLayout(configPath, skill);
  if (!layout) return {};
  return {
    skill_root: layout.skill_root,
    skills_root: layout.skills_root,
    contracts_root: layout.contracts_root,
    contracts_references_root: layout.contracts_references_root,
  };
}
