import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONFIG_DISCOVERY_SKILLS,
  discoverRepoRegistry,
  resolveRepoRegistryConfig,
  resolveSkillLayout,
  skillLayoutFields,
} from "./config-discovery.js";

function writeRegistry(root: string, skill: string, agentDir = ".claude", body = '{"runtime":{"multica_cli":"multica"},"registry":{"app":{"repo_path":"app"}}}'): string {
  const dir = join(root, agentDir, "skills", skill, "config");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "repo-registry.json");
  writeFileSync(p, body, "utf8");
  return p;
}

test("discoverRepoRegistry：从嵌套 cwd 向上探测并命中固定候选", () => {
  const root = mkdtempSync(join(tmpdir(), "rondo-discovery-"));
  const found = writeRegistry(root, "engineering");
  const deep = join(root, "run", "workdir", "app");
  mkdirSync(deep, { recursive: true });
  const res = discoverRepoRegistry(deep);
  assert.equal(res.found, true);
  assert.equal(res.path, found);
  assert.ok(res.probes.some((p) => p.includes(join(".claude", "skills", "engineering", "config", "repo-registry.json"))));
  assert.equal(CONFIG_DISCOVERY_SKILLS[0], "engineering");
});

test("discoverRepoRegistry：其他 Agent 点目录（.codex/.pi/.agents）同样按固定候选发现", () => {
  for (const agentDir of [".codex", ".pi", ".agents"]) {
    const root = mkdtempSync(join(tmpdir(), "rondo-discovery-agent-"));
    const found = writeRegistry(root, "engineering", agentDir);
    const res = discoverRepoRegistry(root);
    assert.equal(res.found, true, agentDir);
    assert.equal(res.path, found, agentDir);
  }
});

test("discoverRepoRegistry：同级命中顺序按固定候选 engineering > delivery > analysis", () => {
  const root = mkdtempSync(join(tmpdir(), "rondo-discovery-order-"));
  writeRegistry(root, "delivery");
  const eng = writeRegistry(root, "engineering");
  writeRegistry(root, "analysis");
  const res = discoverRepoRegistry(root);
  assert.equal(res.found, true);
  assert.equal(res.path, eng);
});

test("resolveRepoRegistryConfig：显式 --config 缺失/非法 → FAIL 语义", () => {
  const missing = resolveRepoRegistryConfig(join(tmpdir(), "rondo-no-such-config-xyz.json"));
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "config_missing");
  const root = mkdtempSync(join(tmpdir(), "rondo-discovery-bad-"));
  const bad = join(root, "bad.json");
  writeFileSync(bad, "{not-json", "utf8");
  const invalid = resolveRepoRegistryConfig(bad);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "config_invalid");
});

test("resolveRepoRegistryConfig：缺省走固定候选发现（不猜路径），并标记 source=discovered", () => {
  const root = mkdtempSync(join(tmpdir(), "rondo-discovery-auto-"));
  const found = writeRegistry(root, "engineering");
  const res = resolveRepoRegistryConfig(undefined, { startDir: root });
  assert.equal(res.ok, true);
  assert.equal(res.source, "discovered");
  assert.equal(res.configPath, found);
  assert.deepEqual(res.cfg?.registry, { app: { repo_path: "app" } });
});

test("resolveRepoRegistryConfig：无候选命中 → config_missing 且携带已探测路径", () => {
  const root = mkdtempSync(join(tmpdir(), "rondo-discovery-none-"));
  const res = resolveRepoRegistryConfig(undefined, { startDir: root });
  assert.equal(res.ok, false);
  assert.equal(res.code, "config_missing");
  assert.ok((res.probes ?? []).length >= CONFIG_DISCOVERY_SKILLS.length);
});

test("resolveSkillLayout/skillLayoutFields：从 .claude/skills/<skill>/config/repo-registry.json 定位当前工作区技能与契约根", () => {
  const root = mkdtempSync(join(tmpdir(), "rondo-skill-layout-"));
  const cfg = writeRegistry(root, "analysis");
  const layout = resolveSkillLayout(cfg, "analysis");
  assert.ok(layout);
  const skillsRoot = join(root, ".claude", "skills");
  assert.equal(layout!.skills_root, skillsRoot);
  assert.equal(layout!.skill_root, join(skillsRoot, "analysis"));
  assert.equal(layout!.contracts_root, join(skillsRoot, "contracts"));
  assert.equal(layout!.contracts_references_root, join(skillsRoot, "contracts", "references"));
  assert.deepEqual(skillLayoutFields(cfg, "analysis"), {
    skill_root: join(skillsRoot, "analysis"),
    skills_root: skillsRoot,
    contracts_root: join(skillsRoot, "contracts"),
    contracts_references_root: join(skillsRoot, "contracts", "references"),
  });
  // 其他 Agent/Client 点目录（如 .codex/.pi/.agents）沿用 skills/<skill>/config 布局也能定位，不绑定 .claude
  for (const agentDir of [".codex", ".pi", ".agents"]) {
    const alt = join(root, agentDir, "skills", "analysis", "config");
    writeRegistry(root, "analysis", agentDir);
    const altLayout = resolveSkillLayout(join(alt, "repo-registry.json"), "analysis");
    assert.ok(altLayout, agentDir);
    assert.equal(altLayout!.skills_root, join(root, agentDir, "skills"));
    assert.equal(altLayout!.contracts_root, join(root, agentDir, "skills", "contracts"));
  }
  assert.equal(resolveSkillLayout(join(root, "random", "repo-registry.json"), "analysis"), null);
  assert.equal(resolveSkillLayout(cfg, "  "), null);
});
