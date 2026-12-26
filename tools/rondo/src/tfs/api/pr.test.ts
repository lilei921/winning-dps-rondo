import test from "node:test";
import assert from "node:assert/strict";
import { FailError, UnknownError } from "../client.js";
import { classifyPrCreateReadback, confirmPrCreate, samePrArtifactUrl, type PrCreateIdentity } from "./pr.js";

const identity: PrCreateIdentity = {
  repoId: "repo-guid",
  sourceRef: "feat-1",
  targetRef: "main",
  title: "fix: DL-02",
};

const pr = (id: number, title = identity.title, source = "feat-1", target = "main") => ({
  pullRequestId: id,
  title,
  sourceRefName: `refs/heads/${source}`,
  targetRefName: `refs/heads/${target}`,
});

test("classifyPrCreateReadback：按 source+target+title 精确匹配，CLI 短分支形态同样识别", () => {
  const raw = classifyPrCreateReadback(identity, [pr(7)]);
  assert.equal(raw.status, "matched");
  if (raw.status === "matched") assert.equal(raw.pr.pullRequestId, 7);

  const cli = classifyPrCreateReadback(identity, [
    { id: 9, sourceBranch: "feat-1", targetBranch: "main", title: identity.title, url: "http://x/pr/9" },
  ]);
  assert.equal(cli.status, "matched");
  if (cli.status === "matched") assert.equal(cli.pr.id, 9);
});

test("classifyPrCreateReadback：无同分支/不同 title/多个同 title 分别为 absent/conflict", () => {
  assert.equal(classifyPrCreateReadback(identity, []).status, "absent");
  assert.equal(classifyPrCreateReadback(identity, [pr(1, "fix: DL-02", "other")]).status, "absent");
  assert.equal(classifyPrCreateReadback(identity, [pr(1, "fix: DL-02")]).status, "matched");
  assert.equal(classifyPrCreateReadback(identity, [pr(1, "x", "feat-1")]).status, "conflict");
  const mismatch = classifyPrCreateReadback(identity, [pr(1, "other title")]);
  assert.equal(mismatch.status, "conflict");
  assert.match((mismatch as { reason: string }).reason, /title 不匹配/);
  const multiple = classifyPrCreateReadback(identity, [pr(1), pr(2)]);
  assert.equal(multiple.status, "conflict");
  assert.match((multiple as { reason: string }).reason, /无法唯一认领/);
});

test("confirmPrCreate：happy path 恰好一次写、零回读/零重建", async () => {
  let creates = 0, reads = 0, rebuilds = 0;
  const out = await confirmPrCreate({
    identity,
    create: async () => { creates++; return pr(1); },
    readback: async () => { reads++; return []; },
    rebuild: () => { rebuilds++; },
    log: () => {},
  });
  assert.equal(out.pr.pullRequestId, 1);
  assert.equal(out.recovered, false);
  assert.deepEqual({ creates, reads, rebuilds }, { creates: 1, reads: 0, rebuilds: 0 });
});

test("confirmPrCreate：瞬态失败后回读已生效 → 复用已有 PR，不重试写", async () => {
  let creates = 0;
  const out = await confirmPrCreate({
    identity,
    create: async () => { creates++; throw new UnknownError("TFS 请求超时（45s）"); },
    readback: async () => [pr(8)],
    rebuild: () => {},
    log: () => {},
  });
  assert.equal(creates, 1);
  assert.equal(out.recovered, true);
  assert.equal(out.pr.pullRequestId, 8);
});

test("confirmPrCreate：回读确认无 PR 后仅重试一次写", async () => {
  let creates = 0, reads = 0;
  const out = await confirmPrCreate({
    identity,
    create: async () => {
      creates++;
      if (creates === 1) throw new UnknownError("socket hang up");
      return pr(2);
    },
    readback: async () => { reads++; return []; },
    rebuild: () => {},
    log: () => {},
  });
  assert.equal(creates, 2);
  assert.equal(reads, 1);
  assert.equal(out.pr.pullRequestId, 2);
  assert.equal(out.recovered, false);
});

test("confirmPrCreate：首次回读身份冲突 → UNKNOWN，不重试创建", async () => {
  let creates = 0;
  await assert.rejects(
    confirmPrCreate({
      identity,
      create: async () => { creates++; throw new UnknownError("TFS 请求超时（45s）"); },
      readback: async () => [pr(1, "different title")],
      rebuild: () => {},
      log: () => {},
    }),
    (e) => e instanceof UnknownError && e.message.includes("[write-unconfirmed]") && e.message.includes("title 不匹配"),
  );
  assert.equal(creates, 1);
});

test("confirmPrCreate：回读失败 → UNKNOWN，不因读失败而重试写", async () => {
  let creates = 0;
  await assert.rejects(
    confirmPrCreate({
      identity,
      create: async () => { creates++; throw new UnknownError("ETIMEDOUT"); },
      readback: async () => { throw new UnknownError("TFS 连接失败：socket hang up"); },
      rebuild: () => {},
      log: () => {},
    }),
    (e) => e instanceof UnknownError && e.message.includes("[write-unconfirmed]") && e.message.includes("回读"),
  );
  assert.equal(creates, 1);
});

test("confirmPrCreate：两次写都瞬态丢失且回读仍无 PR → 有界停止 UNKNOWN", async () => {
  let creates = 0, reads = 0;
  await assert.rejects(
    confirmPrCreate({
      identity,
      create: async () => { creates++; throw new UnknownError("TFS 请求超时（45s）"); },
      readback: async () => { reads++; return []; },
      rebuild: () => {},
      log: () => {},
    }),
    (e) => e instanceof UnknownError && e.message.includes("[write-unconfirmed]") && e.message.includes("重试后"),
  );
  assert.equal(creates, 2);
  assert.equal(reads, 2);
});

test("confirmPrCreate：重试响应丢失后第二次回读命中 → 恢复，不建第三个", async () => {
  let creates = 0, reads = 0;
  const out = await confirmPrCreate({
    identity,
    create: async () => { creates++; throw new UnknownError("ECONNRESET"); },
    readback: async () => { reads++; return reads === 1 ? [] : [pr(3)]; },
    rebuild: () => {},
    log: () => {},
  });
  assert.equal(creates, 2);
  assert.equal(reads, 2);
  assert.equal(out.recovered, true);
  assert.equal(out.pr.pullRequestId, 3);
});

test("confirmPrCreate：非瞬态错误不触发回读/重试", async () => {
  let creates = 0, reads = 0;
  await assert.rejects(
    confirmPrCreate({
      identity,
      create: async () => { creates++; throw new FailError("HTTP 400"); },
      readback: async () => { reads++; return []; },
      rebuild: () => {},
      log: () => {},
    }),
    (e) => e instanceof FailError && e.message === "HTTP 400",
  );
  assert.deepEqual({ creates, reads }, { creates: 1, reads: 0 });
});

test("samePrArtifactUrl：容忍 URL 编码与大小写差异", () => {
  const expected = "vstfs:///Git/PullRequestId/ABC%2FREPO%2F12";
  assert.equal(samePrArtifactUrl("vstfs:///Git/PullRequestId/abc%2frepo%2f12", expected), true);
  assert.equal(samePrArtifactUrl("vstfs:///Git/PullRequestId/ABC/REPO/12", expected), true);
  assert.equal(samePrArtifactUrl("vstfs:///Git/PullRequestId/ABC%2FREPO%2F13", expected), false);
});
