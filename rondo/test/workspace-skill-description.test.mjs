import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { skillDescription } from "../dist/commands/workspace/provision.js";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");

test("单行 description 原样返回", () => {
  const md = "---\nname: demo\ndescription: 单行描述。\n---\n\n# demo\n";
  assert.equal(skillDescription("demo", md), "单行描述。");
});

test("块标量 description 取首个非空行", () => {
  const md = "---\nname: demo\ndescription: |\n  第一行描述。\n  第二行细节。\nkey: value\n---\n";
  assert.equal(skillDescription("demo", md), "第一行描述。");
});

test("折叠块标量 >- 同样支持", () => {
  const md = "---\ndescription: >-\n  折叠描述。\n---\n";
  assert.equal(skillDescription("demo", md), "折叠描述。");
});

test("缺 frontmatter 或 description 时抛错", () => {
  assert.throws(() => skillDescription("demo", "# demo\n"));
  assert.throws(() => skillDescription("demo", "---\nname: demo\n---\n"));
});

test("auto-dev 资产可被解析", () => {
  const desc = skillDescription("auto-dev", read("skills/auto-dev/SKILL.md").replace(/\r\n/g, "\n"));
  assert.equal(desc, "全自动开发流水线 - 从需求分析到代码提交一站式完成。");
});
