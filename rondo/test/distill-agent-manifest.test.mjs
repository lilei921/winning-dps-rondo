import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const manifest = JSON.parse(read("workspace-config/provisioning.json"));

test("Distill Agent 独立供给、零外部依赖且隔离研发交付流", () => {
  const agents = manifest.agents.filter(a => a.name === "Distill Agent");
  assert.equal(agents.length, 1);
  const [agent] = agents;
  assert.equal(agent.dir, "distill-agent");
  assert.equal(agent.visibility, "workspace");
  assert.deepEqual(agent.skills, []);
  assert.equal(agent.mcp_servers, undefined);
  assert.equal(agent.tfs_env, false);
  assert.notEqual(manifest.squad.leader, agent.name);
  assert.ok(!manifest.squad.members.some(m => m.name === agent.name));
  assert.ok(!manifest.autopilots.some(ap => ap.agent === agent.name));

  for (const file of ["README.md", "description.md", "instructions.md"]) {
    assert.ok(read(`agents/distill-agent/${file}`).trim().length > 0, `缺少或为空: ${file}`);
  }

  const instructions = read("agents/distill-agent/instructions.md");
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
});
