import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const manifest = JSON.parse(read("workspace-config/provisioning.json"));

test("Knowledge Curator 独立供给、零外部依赖且隔离研发交付流", () => {
  const agents = manifest.agents.filter(a => a.name === "Knowledge Curator");
  assert.equal(agents.length, 1);
  const [agent] = agents;
  assert.equal(agent.dir, "knowledge-curator");
  assert.equal(agent.visibility, "workspace");
  assert.deepEqual(agent.skills, []);
  assert.equal(agent.mcp_servers, undefined);
  assert.equal(agent.tfs_env, false);
  assert.notEqual(manifest.squad.leader, agent.name);
  assert.ok(!manifest.squad.members.some(m => m.name === agent.name));
  assert.ok(!manifest.autopilots.some(ap => ap.agent === agent.name));

  for (const file of ["README.md", "description.md", "instructions.md"]) {
    assert.ok(read(`agents/knowledge-curator/${file}`).trim().length > 0, `缺少或为空: ${file}`);
  }

  const instructions = read("agents/knowledge-curator/instructions.md");
  assert.match(instructions, /流程文档/);
  assert.match(instructions, /知识QA/);
  assert.match(instructions, /不得执行 `multica repo checkout`/);
  assert.match(instructions, /--output json --compact --full/);
  assert.match(instructions, /--parent <trigger_comment_id>/);
  assert.match(instructions, /multica doc folder list --output json/);
  assert.match(instructions, /视为已审核正式稿/);
  assert.match(instructions, /--output content/);
  assert.match(instructions, /--old-file/);
  assert.match(instructions, /--base-revision/);
  assert.match(instructions, /不得修改原 Issue 的 Status/);
  assert.match(instructions, /DF_INGEST_WEBHOOK_URL/);
  assert.match(instructions, /author_type == "member"/);
  assert.match(instructions, /knowledge_curator_handoff/);
  assert.match(instructions, /导出防断链转换/);
  assert.match(instructions, /--data-binary @\.\/handoff\/payload\.json/);
  assert.match(instructions, /待处理文件/);
  assert.match(instructions, /资料来源/);
  assert.match(instructions, /归档授权/);
  assert.match(instructions, /已知版本/);
  assert.doesNotMatch(
    instructions,
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    "instructions.md 不得硬编码特定工作区、项目或 Agent 的 UUID",
  );
  assert.doesNotMatch(
    instructions,
    /\/api\/webhooks\/autopilots\/awt_/i,
    "instructions.md 不得硬编码真实 Webhook Token",
  );
});
