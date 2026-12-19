import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const read = path => readFileSync(new URL(path, root), "utf8");
const manifest = JSON.parse(read("workspace-config/provisioning.json"));

test("Feature Agent joins Delivery Squad and reuses existing analysis capabilities", () => {
  const agents = manifest.agents.filter(a => a.name === "Feature Agent");
  assert.equal(agents.length, 1);
  const [agent] = agents;
  assert.equal(agent.dir, "feature-agent");
  assert.equal(agent.visibility, "workspace");
  assert.deepEqual(agent.skills, [
    "codebase-explorer", "requirement-analysis", "spec-preparation", "analysis-publish", "native-workspace",
  ]);
  assert.ok(agent.skills.every(skill => manifest.managed_skills.includes(skill)));
  assert.notEqual(agent.tfs_env, false);
  assert.deepEqual(agent.mcp_servers, manifest.agents.find(a => a.name === "Workitem Analyst").mcp_servers);
  assert.equal(manifest.squad.members.filter(m => m.name === agent.name).length, 1);
  assert.notEqual(manifest.squad.leader, agent.name);
  assert.ok(!manifest.autopilots.some(a => a.agent === agent.name));
  for (const file of ["instructions.md", "description.md", "README.md"]) {
    assert.ok(read("agents/feature-agent/" + file).trim());
  }
});
