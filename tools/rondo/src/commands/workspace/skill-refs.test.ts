/**
 * workspace/skill-refs.ts 单测（rll5-replay-remediation-plan M6）。
 * 四态合成树（local 存在/缺失 × cross 存在/缺失）+ 真实仓库清扫（零问题回归闸）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateContractsBindings, validateSkillReferences } from "./skill-refs.js";

function tree(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "skill-refs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mk = (rel: string, content: string) => {
    const p = join(root, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  };
  // alpha：四种引用形态
  mk("alpha/SKILL.md", [
    "见 `references/local-ok.md`",                 // local 存在
    "见 `references/local-missing.md`",            // local 缺失
    "见 `beta/references/cross-ok.md`",            // cross 存在
    "见 `gamma/references/cross-missing.md`",      // cross 缺失（包也不存在）
    "见 `beta/references/cross-absent.md`",        // cross 缺失（包存在文件无）
  ].join("\n"));
  mkdirSync(join(root, "alpha", "references"), { recursive: true });
  writeFileSync(join(root, "alpha", "references", "local-ok.md"), "x");
  mk("beta/SKILL.md", "ok");
  mkdirSync(join(root, "beta", "references"), { recursive: true });
  writeFileSync(join(root, "beta", "references", "cross-ok.md"), "x");
  return root;
}

test("四态分类：local/cross × 存在/缺失", (t) => {
  const root = tree(t);
  const problems = validateSkillReferences(root, "alpha");
  assert.deepEqual(
    problems.map((p) => `${p.kind}:${p.file}->${p.ref}`).sort(),
    [
      "missing_cross_skill:SKILL.md->beta/references/cross-absent.md",
      "missing_cross_skill:SKILL.md->gamma/references/cross-missing.md",
      "missing_local:SKILL.md->references/local-missing.md",
    ],
  );
});

test("嵌套 md 文件也被扫描；非反引号路径不报", (t) => {
  const root = tree(t);
  mkdirSync(join(root, "alpha", "references", "sub"), { recursive: true });
  writeFileSync(join(root, "alpha", "references", "sub", "note.md"), "引用 `references/nope.md`；裸文本 references/nope2.md 不算");
  const problems = validateSkillReferences(root, "alpha");
  assert.ok(problems.some((p) => p.file === "references/sub/note.md" && p.ref === "references/nope.md"));
  assert.ok(!problems.some((p) => p.ref.includes("nope2")));
});

test("引用全部合法 → 零问题", (t) => {
  const root = mkdtempSync(join(tmpdir(), "skill-refs-clean-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "solo", "references"), { recursive: true });
  writeFileSync(join(root, "solo", "SKILL.md"), "见 `references/a.md`");
  writeFileSync(join(root, "solo", "references", "a.md"), "x");
  assert.deepEqual(validateSkillReferences(root, "solo"), []);
});

test("真实仓库清扫：全部技能包零缺页（F6 回归闸）", () => {
  // 本文件编译后位于 tools/rondo/dist/commands/workspace/ → 上 5 级 = 仓根。
  // 技能根目录随仓布局漂移：旧布局 projects/multica/workspace-skills（multica 平台仓），
  // 本仓（gitee multica_pro）为 workspace/workspace-skills——取首个存在的候选。
  const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
  const candidates = ["projects/multica/workspace-skills", "workspace/workspace-skills"];
  const skillsRoot = candidates.map((c) => join(repoRoot, c)).find((p) => existsSync(p));
  if (!skillsRoot) {
    //  standalone 打包形态（SEA/npm）无技能包目录——回归闸无可清扫对象，按通过处理。
    return;
  }
  const skills = readdirSync(skillsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "_shared")
    .map((d) => d.name);
  const all = skills.flatMap((s) => validateSkillReferences(skillsRoot, s));
  assert.deepEqual(all, [], `真实技能包存在缺页引用: ${JSON.stringify(all, null, 2)}`);
  // 契约集中防漂移（§7.3#6）：指针可解析 + 绑定完整性
  const manifestPath = join(skillsRoot, "_shared", "provisioning.json");
  assert.ok(existsSync(manifestPath), "provisioning.json 缺失");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { agents?: unknown };
  const agents = Array.isArray(manifest.agents) ? manifest.agents : [];
  const bindingProblems = validateContractsBindings(skillsRoot, agents, skills);
  assert.deepEqual(bindingProblems, [], `真实技能包契约指针/绑定问题: ${JSON.stringify(bindingProblems, null, 2)}`);
});

test("契约指针：目标缺失 → missing_contract", (t) => {
  const root = mkdtempSync(join(tmpdir(), "skill-refs-contracts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "alpha"), { recursive: true });
  mkdirSync(join(root, "contracts", "references"), { recursive: true });
  writeFileSync(join(root, "alpha", "SKILL.md"), "见 `contracts/references/ok.md` 与 `contracts/references/missing.md`");
  writeFileSync(join(root, "contracts", "SKILL.md"), "索引");
  writeFileSync(join(root, "contracts", "references", "ok.md"), "x");
  const problems = validateContractsBindings(root, [{ name: "A", skills: ["alpha", "contracts"] }], ["alpha", "contracts"]);
  assert.deepEqual(problems.map((p) => `${p.kind}:${p.ref}`), ["missing_contract:contracts/references/missing.md"]);
});

test("契约绑定：Agent 绑定含指针的包但缺 contracts → agent_missing_contracts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "skill-refs-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "alpha"), { recursive: true });
  mkdirSync(join(root, "contracts", "references"), { recursive: true });
  writeFileSync(join(root, "alpha", "SKILL.md"), "见 `contracts/references/ok.md`");
  writeFileSync(join(root, "contracts", "references", "ok.md"), "x");
  mkdirSync(join(root, "plain"), { recursive: true });
  writeFileSync(join(root, "plain", "SKILL.md"), "无指针");
  const agents = [
    { name: "有绑定", skills: ["alpha", "contracts"] },
    { name: "缺绑定", skills: ["alpha"] },
    { name: "无指针包", skills: ["plain"] },
  ];
  const problems = validateContractsBindings(root, agents, ["alpha", "contracts"]);
  assert.deepEqual(problems.map((p) => `${p.kind}:${p.agent}:${p.skill}`), ["agent_missing_contracts:缺绑定:alpha"]);
});
