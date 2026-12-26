import test from "node:test";
import assert from "node:assert/strict";

import {
  WAKE_LEDGER_KEY,
  WAKE_LEDGER_MAX,
  appendWakeEvent,
  approvalWakeKey,
  findWakeComment,
  hasWakeEvent,
  hasWakeMarker,
  parseWakeLedger,
  statusWakeKey,
  wakeMarker,
} from "./wake-events.js";
import { buildSquadWakeComment } from "./activation-start.js";
import { MulticaClient } from "./reconcile-workitem.js";
import type { SyncConfig } from "./reconcile-workitem.js";

test("approvalWakeKey：同 tfsId+commentRef 同键；不同评论/不同工作项不同键", () => {
  assert.equal(approvalWakeKey(271562, "c1"), approvalWakeKey("271562", "c1"));
  assert.notEqual(approvalWakeKey(271562, "c1"), approvalWakeKey(271562, "c2"));
  assert.notEqual(approvalWakeKey(271562, "c1"), approvalWakeKey(271563, "c1"));
  assert.throws(() => approvalWakeKey(271562, "  "));
});

test("statusWakeKey：含 from→to 与 rev 事实", () => {
  const a = statusWakeKey("issue-1", "blocked", "todo", "271562:2026-12-17T01:00:00Z");
  const b = statusWakeKey("issue-1", "blocked", "todo", "271562:2026-12-17T02:00:00Z");
  assert.notEqual(a, b);
  assert.match(a, /^status:issue-1:blocked->todo:/);
});

test("账本解析与追加：损坏按空账本、去重、有界", () => {
  assert.deepEqual(parseWakeLedger(undefined), []);
  assert.deepEqual(parseWakeLedger("not-json"), []);
  assert.deepEqual(parseWakeLedger('{"a":1}'), []);
  assert.deepEqual(parseWakeLedger('["k1",2,"", "k1"]'), ["k1", "k1"]);
  const appended = appendWakeEvent(undefined, "k1");
  assert.equal(appended, '["k1"]');
  assert.equal(hasWakeEvent(appended, "k1"), true);
  assert.equal(hasWakeEvent(appended, "k2"), false);
  let ledger: string | null = null;
  for (let i = 0; i < WAKE_LEDGER_MAX + 5; i++) ledger = appendWakeEvent(ledger, `e${i}`);
  const keys = JSON.parse(ledger as string) as string[];
  assert.equal(keys.length, WAKE_LEDGER_MAX);
  assert.equal(keys[0], "e5");
  assert.equal(keys[keys.length - 1], `e${WAKE_LEDGER_MAX + 4}`);
  const dedup = appendWakeEvent(appended, "k1");
  assert.equal(dedup, '["k1"]');
});

test("评论标记：buildSquadWakeComment 内嵌不可见键且可被 findWakeComment 找回", () => {
  const key = approvalWakeKey(271562, "mirror-1");
  const content = buildSquadWakeComment({ leaderId: "leader-1", leaderName: "Delivery Lead", note: "批准续跑", wakeKey: key });
  assert.ok(content.includes(wakeMarker(key)));
  assert.ok(content.includes("mention://agent/leader-1"));
  assert.equal(hasWakeMarker(content), true);
  const found = findWakeComment([{ id: "c1", content }, { id: "c2", content: "other" }], key);
  assert.equal(found?.id, "c1");
  assert.equal(findWakeComment([], key), null);
});

interface FakeState {
  meta: Record<string, string>;
  comments: Array<{ id: string; content: string }>;
  statusWrites: string[];
  metadataWrites: number;
  squadReads?: number;
}

function fakeWrapper(state: FakeState): MulticaClient {
  const cfg = { multica: { project: "p", intake_agent: "Wayfinder" } } as unknown as SyncConfig;
  const wrapper = new MulticaClient(cfg);
  const fake = {
    ws: () => [],
    run: (args: string[]) => {
      if (args[0] === "squad") {
        state.squadReads = (state.squadReads ?? 0) + 1;
        return { leader_id: "leader-1" };
      }
      return [];
    },
    listAgents: () => [{ id: "leader-1", name: "Delivery Lead" }],
    getIssue: () => ({ id: "issue-1", status: "todo", metadata: { ...state.meta } }),
    getIssueMetadata: () => ({ ...state.meta }),
    setMetadata: (_issueId: string, key: string, value: string) => {
      state.meta[key] = value;
      state.metadataWrites += 1;
    },
    listComments: () => state.comments.map((c) => ({ ...c })),
    setStatusNoStart: (_issueId: string, status: string) => { state.statusWrites.push(`no-start:${status}`); },
    setStatusWithStart: (_issueId: string, status: string) => { state.statusWrites.push(`with-start:${status}`); },
    addCommentContent: (_issueId: string, content: string) => {
      const id = `comment-${state.comments.length + 1}`;
      state.comments.push({ id, content });
      return id;
    },
  };
  (wrapper as unknown as { client: unknown }).client = fake;
  return wrapper;
}

test("activateWithOwner：同批准事件键重复调用只写一次状态启动", () => {
  const state: FakeState = { meta: {}, comments: [], statusWrites: [], metadataWrites: 0 };
  const client = fakeWrapper(state);
  const key = approvalWakeKey(271562, "mirror-1");
  const r1 = client.activateWithOwner("issue-1", { ownerId: "eng-1", ownerType: "agent" }, "note", key);
  const r2 = client.activateWithOwner("issue-1", { ownerId: "eng-1", ownerType: "agent" }, "note", key);
  assert.equal(r1.wake_deduped, false);
  assert.equal(r2.wake_deduped, true);
  assert.deepEqual(state.statusWrites, ["with-start:todo"]);
  assert.equal(hasWakeEvent(state.meta[WAKE_LEDGER_KEY], key), true);
});

test("activateWithOwner：不同批准评论键仍各自唤醒（不吞真实第二次批准）", () => {
  const state: FakeState = { meta: {}, comments: [], statusWrites: [], metadataWrites: 0 };
  const client = fakeWrapper(state);
  client.activateWithOwner("issue-1", { ownerId: "eng-1", ownerType: "agent" }, "n", approvalWakeKey(271562, "mirror-1"));
  client.activateWithOwner("issue-1", { ownerId: "eng-1", ownerType: "agent" }, "n", approvalWakeKey(271562, "mirror-2"));
  assert.deepEqual(state.statusWrites, ["with-start:todo", "with-start:todo"]);
});

test("activateWithOwner：Squad 持有以评论 @mention 唤醒，重复调用不再发评论/状态", () => {
  const state: FakeState = { meta: {}, comments: [], statusWrites: [], metadataWrites: 0 };
  const client = fakeWrapper(state);
  const key = statusWakeKey("issue-1", "blocked", "todo", "271562:rev1");
  const r1 = client.activateWithOwner("issue-1", { ownerId: "squad-1", ownerType: "squad" }, "恢复", key);
  const r2 = client.activateWithOwner("issue-1", { ownerId: "squad-1", ownerType: "squad" }, "恢复", key);
  assert.equal(r1.wake_deduped, false);
  assert.ok(r1.wake_comment_id);
  assert.equal(r2.wake_deduped, true);
  assert.deepEqual(state.statusWrites, ["no-start:todo"]);
  assert.equal(state.comments.length, 1);
  assert.ok(state.comments[0].content.includes(wakeMarker(key)));
});

test("activateWithOwner：评论已落但账本丢失（半截失败）→ 补账并跳过重复唤醒", () => {
  const key = approvalWakeKey(271562, "mirror-9");
  const content = buildSquadWakeComment({ leaderId: "leader-1", leaderName: "Delivery Lead", note: "批准", wakeKey: key });
  const state: FakeState = {
    meta: {},
    comments: [{ id: "existing-1", content }],
    statusWrites: [],
    metadataWrites: 0,
  };
  const client = fakeWrapper(state);
  const r = client.activateWithOwner("issue-1", { ownerId: "squad-1", ownerType: "squad" }, "批准", key);
  assert.equal(r.wake_deduped, true);
  assert.equal(r.wake_comment_id, "existing-1");
  assert.deepEqual(state.statusWrites, []);
  assert.equal(state.comments.length, 1);
  assert.equal(hasWakeEvent(state.meta[WAKE_LEDGER_KEY], key), true);
});

test("activateWithOwner：commentTriggered=Squad → 不再发【bot 激活】评论/不解析队长，仅落状态与账本", () => {
  const state: FakeState = { meta: {}, comments: [], statusWrites: [], metadataWrites: 0, squadReads: 0 };
  const client = fakeWrapper(state);
  const key = approvalWakeKey(271562, "mirror-new");
  const r1 = client.activateWithOwner(
    "issue-1",
    { ownerId: "squad-1", ownerType: "squad" },
    "按批准结论续跑。",
    key,
    { commentTriggered: true },
  );
  assert.equal(r1.mode, "status-then-wake-leader");
  assert.equal(r1.wake_deduped, false);
  assert.equal(r1.wake_via, "comment_trigger");
  assert.equal(r1.wake_comment_id, undefined);
  assert.deepEqual(state.statusWrites, ["no-start:todo"]);
  assert.equal(state.comments.length, 0);
  assert.equal(state.squadReads, 0);
  assert.equal(hasWakeEvent(state.meta[WAKE_LEDGER_KEY], key), true);
  const r2 = client.activateWithOwner(
    "issue-1",
    { ownerId: "squad-1", ownerType: "squad" },
    "按批准结论续跑。",
    key,
    { commentTriggered: true },
  );
  assert.equal(r2.wake_deduped, true);
  assert.deepEqual(state.statusWrites, ["no-start:todo"]);
  assert.equal(state.comments.length, 0);
});

test("activateWithOwner：commentTriggered=false（复用既有镜像）仍发【bot 激活】评论保底唤醒", () => {
  const state: FakeState = { meta: {}, comments: [], statusWrites: [], metadataWrites: 0, squadReads: 0 };
  const client = fakeWrapper(state);
  const key = approvalWakeKey(271562, "mirror-old");
  const r = client.activateWithOwner(
    "issue-1",
    { ownerId: "squad-1", ownerType: "squad" },
    "按批准结论续跑。",
    key,
    { commentTriggered: false },
  );
  assert.equal(r.wake_deduped, false);
  assert.equal(r.wake_via, "comment");
  assert.ok(r.wake_comment_id);
  assert.equal(state.comments.length, 1);
  assert.equal(state.squadReads, 1);
  assert.deepEqual(state.statusWrites, ["no-start:todo"]);
  assert.equal(hasWakeEvent(state.meta[WAKE_LEDGER_KEY], key), true);
});

test("activateWithOwner：commentTriggered 对非 Squad 持有（with-start）语义不变", () => {
  const state: FakeState = { meta: {}, comments: [], statusWrites: [], metadataWrites: 0 };
  const client = fakeWrapper(state);
  const key = approvalWakeKey(271562, "mirror-agent");
  const r = client.activateWithOwner(
    "issue-1",
    { ownerId: "eng-1", ownerType: "agent" },
    "续跑",
    key,
    { commentTriggered: true },
  );
  assert.equal(r.mode, "status-with-start");
  assert.equal(r.wake_deduped, false);
  assert.equal(r.wake_via, undefined);
  assert.deepEqual(state.statusWrites, ["with-start:todo"]);
  assert.equal(state.comments.length, 0);
  assert.equal(hasWakeEvent(state.meta[WAKE_LEDGER_KEY], key), true);
});
