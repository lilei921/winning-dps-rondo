import test from "node:test";
import assert from "node:assert/strict";

import { PreconditionError } from "./facts.js";
import { UnknownError } from "../../cli/errors.js";
import {
  guardPersonalAdmission,
  type PersonalAdmissionDeps,
  type PersonalAdmissionInput,
  type PersonalWorkItemState,
} from "./personal-admission.js";

const OWNER = "lintao(林涛) <WINNING\\lintao>";
const INPUT: PersonalAdmissionInput = { tfsId: "100", owner: OWNER, dryRun: false };

function fixture(initial: Partial<PersonalWorkItemState> = {}) {
  const state: PersonalWorkItemState = {
    tags: ["AI-AUTO-DEV"],
    assignedTo: "WINNING\\lintao",
    ...initial,
  };
  const calls: string[] = [];
  let comments = 0;
  const deps: PersonalAdmissionDeps = {
    readWorkItem: async (id) => {
      calls.push(`read:${id}`);
      return { tags: [...state.tags], assignedTo: state.assignedTo };
    },
    resolvePatOwner: async () => {
      calls.push("pat");
      return OWNER;
    },
    removeTags: async (_id, tags) => {
      calls.push(`tags:${tags.join(",")}`);
      const removing = new Set(tags.map((tag) => tag.toLowerCase()));
      state.tags = state.tags.filter((tag) => !removing.has(tag.toLowerCase()));
    },
    setAssignee: async (_id, owner) => {
      calls.push(`assignee:${owner}`);
      state.assignedTo = owner;
    },
    addComment: async (_id, text) => {
      comments += 1;
      calls.push(`comment:${text.includes("【bot 现场交接】接管")}`);
    },
  };
  return { state, calls, deps, commentCount: () => comments };
}

test("个人准入：无持有标且 AssignedTo 双向匹配 owner，零写且不解析 PAT", async () => {
  const h = fixture();
  const result = await guardPersonalAdmission(INPUT, h.deps);
  assert.equal(result.status, "clear");
  assert.deepEqual(h.calls, ["read:100"]);
  assert.equal(h.commentCount(), 0);
});

test("个人准入：running 在位按摘标、改派、评论、回读固定顺序接管", async () => {
  const h = fixture({ tags: ["AI-AUTO-DEV", "multica:running"], assignedTo: "AI003" });
  const result = await guardPersonalAdmission(INPUT, h.deps);
  assert.equal(result.status, "taken_over");
  assert.deepEqual(result.tags_removed, ["multica:running"]);
  assert.equal(result.reassigned, true);
  assert.equal(result.comment_added, true);
  assert.deepEqual(h.calls, [
    "read:100", "pat", "tags:multica:running", `assignee:${OWNER}`, "comment:true", "read:100",
  ]);
  assert.deepEqual(h.state.tags, ["AI-AUTO-DEV"]);
  assert.equal(h.state.assignedTo, OWNER);
});

test("个人准入：无 running 但负责人残留时重新核验身份并续接改派", async () => {
  const h = fixture({ assignedTo: "AI003" });
  const result = await guardPersonalAdmission(INPUT, h.deps);
  assert.equal(result.status, "taken_over");
  assert.deepEqual(result.tags_removed, []);
  assert.equal(result.reassigned, true);
  assert.deepEqual(h.calls, ["read:100", "pat", `assignee:${OWNER}`, "comment:true", "read:100"]);
});

test("个人准入：dry-run 可预演接管但 TFS 零写", async () => {
  const h = fixture({ tags: ["multica:running", "multica:review", "multica:pr_review"], assignedTo: "AI003" });
  const result = await guardPersonalAdmission({ ...INPUT, dryRun: true }, h.deps);
  assert.equal(result.status, "planned");
  assert.deepEqual(result.tags_removed, ["multica:running", "multica:review", "multica:pr_review"]);
  assert.deepEqual(h.calls, ["read:100", "pat"]);
  assert.deepEqual(h.state.tags, ["multica:running", "multica:review", "multica:pr_review"]);
  assert.equal(h.state.assignedTo, "AI003");
  assert.equal(h.commentCount(), 0);
});

test("个人准入：缺 owner 或非法 tfs.id 前置 FAIL 且零读零写", async () => {
  const h = fixture({ tags: ["multica:running"] });
  await assert.rejects(
    () => guardPersonalAdmission({ ...INPUT, owner: " " }, h.deps),
    (exc) => exc instanceof PreconditionError && /tfs.assignee/.test(exc.message),
  );
  await assert.rejects(
    () => guardPersonalAdmission({ ...INPUT, tfsId: "not-a-number" }, h.deps),
    (exc) => exc instanceof PreconditionError && /数字 ID/.test(exc.message),
  );
  assert.deepEqual(h.calls, []);
});

test("个人准入：PAT 属主与 owner 不符 FAIL，不能摘标或改派", async () => {
  const h = fixture({ tags: ["multica:running"], assignedTo: "AI003" });
  h.deps.resolvePatOwner = async () => {
    h.calls.push("pat");
    return "someone(其他人) <WINNING\\someone>";
  };
  await assert.rejects(
    () => guardPersonalAdmission(INPUT, h.deps),
    (exc) => exc instanceof PreconditionError && /不一致/.test(exc.message),
  );
  assert.deepEqual(h.calls, ["read:100", "pat"]);
  assert.deepEqual(h.state.tags, ["multica:running"]);
  assert.equal(h.state.assignedTo, "AI003");
});

test("个人准入：工作项读取与 PAT 解析不确定均 UNKNOWN 且零写", async () => {
  const readFailure = fixture({ tags: ["multica:running"] });
  readFailure.deps.readWorkItem = async () => { throw new Error("read unavailable"); };
  await assert.rejects(
    () => guardPersonalAdmission(INPUT, readFailure.deps),
    (exc) => exc instanceof UnknownError && /读取 TFS/.test(exc.message),
  );

  const patFailure = fixture({ tags: ["multica:running"] });
  patFailure.deps.resolvePatOwner = async () => { throw new Error("identity unavailable"); };
  await assert.rejects(
    () => guardPersonalAdmission(INPUT, patFailure.deps),
    (exc) => exc instanceof UnknownError && /PAT 属主/.test(exc.message),
  );
  assert.equal(patFailure.commentCount(), 0);
  assert.deepEqual(patFailure.state.tags, ["multica:running"]);
});

test("个人准入：改派失败立即停止，不写评论也不宣称成功", async () => {
  const h = fixture({ tags: ["multica:running"], assignedTo: "AI003" });
  h.deps.setAssignee = async () => {
    h.calls.push("assignee:failed");
    throw new Error("write unavailable");
  };
  await assert.rejects(
    () => guardPersonalAdmission(INPUT, h.deps),
    (exc) => exc instanceof UnknownError && /改派/.test(exc.message),
  );
  assert.equal(h.commentCount(), 0);
  assert.deepEqual(h.calls, ["read:100", "pat", "tags:multica:running", "assignee:failed"]);
});

test("个人准入：最终回读仍有持有标或负责人不符均 UNKNOWN", async () => {
  const tagLeft = fixture({ tags: ["multica:running"], assignedTo: "AI003" });
  tagLeft.deps.readWorkItem = async () => ({ tags: ["multica:running"], assignedTo: OWNER });
  await assert.rejects(
    () => guardPersonalAdmission(INPUT, tagLeft.deps),
    (exc) => exc instanceof UnknownError && /回读不一致/.test(exc.message),
  );

  const wrongOwner = fixture({ assignedTo: "AI003" });
  wrongOwner.deps.readWorkItem = async () => ({ tags: [], assignedTo: "AI003" });
  // 首次读取即发现负责人残留；强制最终回读保持错误值，验证不以写入调用代替确认。
  let reads = 0;
  wrongOwner.deps.readWorkItem = async () => {
    reads += 1;
    return reads === 1 ? { tags: [], assignedTo: "AI003" } : { tags: [], assignedTo: "WINNING\\other" };
  };
  await assert.rejects(
    () => guardPersonalAdmission(INPUT, wrongOwner.deps),
    (exc) => exc instanceof UnknownError && /回读不一致/.test(exc.message),
  );
});
