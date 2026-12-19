import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { TfsClient } from "../../tfs/client.js";
import { Clients } from "./writeback.js";
import { TfsClient as FlowTfsClient } from "../../clients/tfs.js";
import { dispatchTfs } from "../../tfs/dispatch.js";
import { mergeTags, deliveryFields, ensureDeliveryTags, REQUIREMENT_TAGS, TASK_TAGS } from "./delivery-tags.js";

function fixture(t: TestContext, initial = "业务标签", mode = "ok") {
  const env = { TFS_PAT: "fixture", TFS_PROJECT: "P", TFS_SERVER_URL: "http://tfs.test/tfs/C" };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const item = { id: 42, rev: 7, fields: { "System.Tags": initial } };
  const patches: any[] = [], warnings: string[] = [];
  t.mock.method(process.stderr, "write", (value: string) => { warnings.push(value); return true; });
  t.mock.method(TfsClient.prototype, "getWitApi", async () => ({ getWorkItem: async () => {
    if (mode === "unreadable") throw new Error("read failed");
    return structuredClone(item);
  } }));
  t.mock.method(TfsClient.prototype, "rawRequest", async (_url: string, method: string, body: string) => {
    assert.equal(method, "PATCH");
    const doc = JSON.parse(body); patches.push(doc);
    assert.deepEqual(doc[0], { op: "test", path: "/rev", value: 7 });
    if (mode === "conflict") { item.fields["System.Tags"] += "; 人工新增"; return { statusCode: 412, body: "conflict" }; }
    if (mode !== "ignored") item.fields["System.Tags"] = doc[1].value;
    if (mode === "lost-response") throw new Error("connection lost");
    return { statusCode: 200, body: "{}" };
  });
  return { item, patches, warnings };
}

test("tag merging preserves business tags and deduplicates case insensitively", () => {
  assert.equal(mergeTags("  业务 ; ai-coding ; 业务; ", TASK_TAGS), "业务; ai-coding; Ai处理");
  assert.deepEqual(deliveryFields({ "system.tags": "业务", "RaD.Center": "中心" }, REQUIREMENT_TAGS),
    { "System.Tags": "业务; AI-ANALYSIS; Ai处理", "RaD.Center": "中心" });
});

for (const required of [REQUIREMENT_TAGS, TASK_TAGS]) test(`repairs existing ${required} tags and repeated execution does not write`, async t => {
  const f = fixture(t);
  assert.deepEqual(await ensureDeliveryTags([42], required), []);
  assert.equal(f.item.fields["System.Tags"], "业务标签; " + required);
  assert.deepEqual(await ensureDeliveryTags([42], required), []);
  assert.equal(f.patches.length, 1);
});

for (const mode of ["ignored", "conflict", "unreadable"]) test(`${mode}: tag failure only warns`, async t => {
  const f = fixture(t, "业务标签", mode);
  const warnings = await ensureDeliveryTags([42], TASK_TAGS);
  assert.equal(warnings.length, 1);
  assert.match(f.warnings.join(""), /提醒.*交付继续/);
  assert.ok(f.item.fields["System.Tags"].startsWith("业务标签"));
  if (mode === "conflict") assert.equal(f.item.fields["System.Tags"], "业务标签; 人工新增");
});

test("lost PATCH response is confirmed by readback without retry", async t => {
  const f = fixture(t, "业务", "lost-response");
  assert.deepEqual(await ensureDeliveryTags([42], TASK_TAGS), []);
  assert.equal(f.patches.length, 1);
});

test("normal delivery creates tasks with coding tags", async t => {
  let args: string[] = [];
  t.mock.method(FlowTfsClient.prototype, "run", async (cmd: string[]) => { args = cmd; return { id: 42 }; });
  const clients = new Clients({ multica_cli: "multica", multica_server_url: "http://multica.test", workspace_id: "w" });
  await clients.tfsCreateTask({ title: "研发", parent: 10, descriptionFile: "task.md", estimate: 2 });
  assert.equal(args[args.indexOf("--tags") + 1], TASK_TAGS);
});

test("create dispatcher passes tags into the TFS POST", async t => {
  fixture(t);
  let payload: any[] = [];
  t.mock.method(TfsClient.prototype, "rawRequest", async (_url: string, method: string, body: string) => {
    assert.equal(method, "POST");
    payload = JSON.parse(body);
    return { statusCode: 200, body: '{"id":42}' };
  });
  await dispatchTfs(["workitem", "create", "--type", "需求", "--title", "需求", "--tags", REQUIREMENT_TAGS]);
  assert.equal(payload.find(op => op.path === "/fields/System.Tags")?.value, REQUIREMENT_TAGS);
});
