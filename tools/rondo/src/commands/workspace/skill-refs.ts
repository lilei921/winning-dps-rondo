/**
 * workspace/skill-refs.ts — 技能包 references 引用完整性校验（rll5-replay-remediation-plan M6，F6 防复发）。
 *
 * 背景：技能包按包安装，运行时没有跨包目录；跨包引用 `other-skill/references/x.md`
 * 在已安装环境里打不开（RLL-5 F6：Wayfinder 读不到 pull-request 的隔离契约）。
 * 引用纪律（本校验强制）：
 * - 包内引用 `references/<file>`：必须存在于本包（缺失 → missing_local）；
 * - 跨包引用 `<skill>/references/<file>`：必须存在于 skillsRoot（缺失 → missing_cross_skill），
 *   且仅限"单一属主、不镜像"的内容（镜像引用应写包内路径）。
 * 扫描范围：包内 SKILL.md 与全部 **\/*.md 中反引号包裹的 references 路径。
 *
 * 轮次优化重构（2026-12-16）追加契约集中防漂移（方案 §7.3#6）：
 * - 任一 Skill 文件出现 `contracts/references/<file>` 指针 → 目标必须存在于 contracts 包；
 * - 绑定该 Skill 的 Agent 必须同时绑定 `contracts`，否则运行时打不开指针目标。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export interface SkillRefProblem {
  skill: string;
  /** 引用出现的包内相对路径 */
  file: string;
  /** 反引号内的引用文本 */
  ref: string;
  kind: "missing_local" | "missing_cross_skill";
}

export interface ContractsBindingProblem {
  agent: string;
  /** 触发绑定断言的 Skill 包 */
  skill: string;
  /** 指针出现的包内相对路径 */
  file: string;
  /** 反引号内的引用文本 */
  ref: string;
  kind: "missing_contract" | "agent_missing_contracts";
}

const REF_RE = /`((?:[\w-]+\/)?references\/[^`\s]+?\.md)`/g;
const CONTRACTS_REF_RE = /`(contracts\/references\/[^`\s]+?\.md)`/g;

function walkMarkdown(dir: string): string[] {
  const mds: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".md")) mds.push(p);
    }
  };
  walk(dir);
  return mds;
}

export function validateSkillReferences(skillsRoot: string, skill: string): SkillRefProblem[] {
  const dir = join(skillsRoot, skill);
  const problems: SkillRefProblem[] = [];
  for (const f of walkMarkdown(dir)) {
    const relFile = relative(dir, f).split(sep).join("/");
    const text = readFileSync(f, "utf8");
    REF_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REF_RE.exec(text))) {
      const ref = m[1];
      if (ref.startsWith("references/")) {
        if (!existsSync(join(dir, ref))) problems.push({ skill, file: relFile, ref, kind: "missing_local" });
      } else if (!existsSync(join(skillsRoot, ref))) {
        problems.push({ skill, file: relFile, ref, kind: "missing_cross_skill" });
      }
    }
  }
  return problems;
}

/**
 * 契约集中防漂移：指针可解析 + Agent 绑定完整性。
 * @param agents provisioning manifest 的 agents 段（每项含 name 与绑定的 skills）
 * @param skills 本次校验范围的 Skill 包名
 */
export function validateContractsBindings(
  skillsRoot: string,
  agents: ReadonlyArray<{ name?: string; skills?: unknown }>,
  skills: ReadonlyArray<string>,
): ContractsBindingProblem[] {
  const problems: ContractsBindingProblem[] = [];
  /** skill → 首个 contracts 指针（仅用于问题报告定位） */
  const pointerBySkill = new Map<string, { file: string; ref: string }>();
  for (const skill of skills) {
    const dir = join(skillsRoot, skill);
    if (!existsSync(dir)) continue;
    for (const f of walkMarkdown(dir)) {
      const relFile = relative(dir, f).split(sep).join("/");
      const text = readFileSync(f, "utf8");
      CONTRACTS_REF_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = CONTRACTS_REF_RE.exec(text))) {
        const ref = m[1];
        if (!existsSync(join(skillsRoot, ref))) {
          problems.push({ agent: "", skill, file: relFile, ref, kind: "missing_contract" });
        }
        if (!pointerBySkill.has(skill)) pointerBySkill.set(skill, { file: relFile, ref });
      }
    }
  }
  for (const agent of agents) {
    const name = typeof agent.name === "string" ? agent.name : "";
    const bound = Array.isArray(agent.skills) ? agent.skills.filter((s): s is string => typeof s === "string") : [];
    if (bound.includes("contracts")) continue;
    for (const skill of bound) {
      const ptr = pointerBySkill.get(skill);
      if (ptr) problems.push({ agent: name, skill, file: ptr.file, ref: ptr.ref, kind: "agent_missing_contracts" });
    }
  }
  return problems;
}
