import test from "node:test";
import assert from "node:assert/strict";

import {
  DELIVERY_SOFT_BUDGET,
  DEV_HELP,
  DEV_SCHEMA_VERSION,
  PR_HELP,
  PR_SCHEMA_VERSION,
  READ_DISCIPLINE,
  devHelp,
  devSchemaDocument,
  prSchemaDocument,
  wantsHelp,
} from "./contract.js";

test("schema 版本与读纪律：机器契约禁读 dist、软预算非闸门", () => {
  const doc = devSchemaDocument();
  assert.equal(doc.schema_version, DEV_SCHEMA_VERSION);
  assert.equal(doc.result, "PASS");
  assert.ok(doc.read_discipline.some((line) => line.includes("禁止读取 rondo 打包 dist")));
  assert.equal(devSchemaDocument().delivery_soft_budget.enforcement, DELIVERY_SOFT_BUDGET.enforcement);
  assert.equal(DELIVERY_SOFT_BUDGET.enforcement, "soft_hint_not_gate");
  assert.ok(doc.path_rules.some((line) => line.includes("绝对化")));
  assert.ok(READ_DISCIPLINE.length >= 2);
});

test("dev schema 示例与命令面一致：示例以命令名开头且覆盖全部必填输入", () => {
  const doc = devSchemaDocument();
  for (const [name, spec] of Object.entries(doc.commands)) {
    const example = spec.example as string;
    assert.ok(example.startsWith(`rondo ${name} `), `${name} 示例前缀`);
    for (const flag of spec.inputs.required) {
      assert.ok(example.includes(flag), `${name} 示例缺必填 ${flag}`);
    }
    assert.ok(DEV_HELP[name], `${name} 缺 --help 文本`);
    assert.match(devHelp(name), /用法: rondo /);
    for (const field of spec.outputs as string[]) {
      assert.ok(typeof field === "string" && field.length > 0, `${name} 输出字段`);
    }
  }
});

test("pr schema 示例与 pr materialize 契约", () => {
  const doc = prSchemaDocument();
  assert.equal(doc.schema_version, PR_SCHEMA_VERSION);
  for (const [name, spec] of Object.entries(doc.commands)) {
    assert.ok((spec.example as string).startsWith(`rondo ${name} `));
    for (const flag of spec.inputs.required) {
      assert.ok((spec.example as string).includes(flag), `${name} 缺 ${flag}`);
    }
    assert.ok(PR_HELP[name]);
  }
  assert.equal(PR_HELP["pr schema"] !== undefined, true);
});

test("dev finish repos_entry.description 仅路径语义；wantsHelp 识别 --help/-h", () => {
  const doc = devSchemaDocument();
  const reposEntry = (doc.commands["dev finish"].inputs as { repos_entry: Record<string, string> }).repos_entry;
  assert.match(reposEntry.description, /路径/);
  assert.doesNotMatch(reposEntry.description, /或文本/);
  assert.equal(wantsHelp(["--help"]), true);
  assert.equal(wantsHelp(["-h"]), true);
  assert.equal(wantsHelp(["--config", "x"]), false);
});

test("P1-2 dev finish 契约：--repos-from-evidence 以远端 source HEAD 在 commits[] 为准，不按顺序/时间戳猜", () => {
  const doc = devSchemaDocument();
  const inputs = doc.commands["dev finish"].inputs as { repos_modes: string };
  assert.match(inputs.repos_modes, /远端 source branch HEAD/);
  assert.match(inputs.repos_modes, /evidence\.commits\[\]/);
  assert.match(inputs.repos_modes, /不按数组顺序\/时间戳猜/);
  assert.doesNotMatch(inputs.repos_modes, /唯一 commit/);
  const help = DEV_HELP["dev finish"];
  assert.match(help, /--repos-file/);
  assert.match(help, /--repos-from-evidence/);
  assert.match(help, /远端 source branch HEAD/);
  assert.match(help, /UNKNOWN 3/);
});
