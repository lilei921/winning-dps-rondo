import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  agentEnvStorePath,
  loadAgentEnvStore,
  resolveAgentEnv,
  validateAgentEnvSpec,
} from "./agent-env.js";

// ---------- validateAgentEnvSpec ----------

test("env 缺段 = 通过（零变化兼容）", () => {
  assert.deepEqual(validateAgentEnvSpec("a", undefined), []);
});

test("合法引用形态全过：shared / secret:<名>", () => {
  assert.deepEqual(
    validateAgentEnvSpec("a", { TFS_URL: "shared", TFS_PAT: "secret:tfs_sync_pat", X: "secret:p@97" }),
    [],
  );
});

test("非法形态逐项列明：非对象/坏键名/字面量值/坏 secret 名", () => {
  assert.deepEqual(validateAgentEnvSpec("a", "nope"), [
    'agent a 的 env 必须是对象（键 → "shared" | "secret:<名>"）',
  ]);
  const problems = validateAgentEnvSpec("a", {
    "1BAD": "shared",
    "TFS_PAT": "x7bm明文值",
    "K": "secret:",
    "K2": "secret:bad name",
  });
  assert.equal(problems.length, 4);
  assert.ok(problems[0].includes("非法键名"));
  assert.ok(problems[1].includes("拒绝仓内字面量值"));
  assert.ok(problems[2].includes("非法 secret 引用名"));
  assert.ok(problems[3].includes("非法 secret 引用名"));
});

// ---------- resolveAgentEnv ----------

const store = {
  shared: { TFS_URL: "http://tfs.example/tfs" },
  secrets: { tfs_sync_pat: "PAT-SECRET-VALUE" },
};

test("resolve：shared/secret 引用解析为完整键值 map", () => {
  assert.deepEqual(
    resolveAgentEnv("a", { TFS_URL: "shared", TFS_PAT: "secret:tfs_sync_pat" }, store),
    { TFS_URL: "http://tfs.example/tfs", TFS_PAT: "PAT-SECRET-VALUE" },
  );
});

test("resolve：缺引用报错只出键名/引用名，永不含值", () => {
  assert.throws(
    () => resolveAgentEnv("a", { MISSING: "shared" }, store),
    /env\.MISSING 引用 shared，但 secret store 的 shared 段缺该键/,
  );
  assert.throws(
    () => resolveAgentEnv("a", { TFS_PAT: "secret:ghost" }, store),
    /secret:ghost.*secrets 段缺该条目/,
  );
  // 错误消息不得携带 store 里的任何值
  try {
    resolveAgentEnv("a", { MISSING: "shared", TFS_PAT: "secret:ghost" }, store);
    assert.fail("应当抛错");
  } catch (exc) {
    const msg = String(exc);
    assert.ok(!msg.includes("PAT-SECRET-VALUE") && !msg.includes("http://tfs.example"));
  }
});

// ---------- resolveAgentEnv 工作区分键（v1.3：scope = 工作区 slug） ----------

const scopedStore = {
  shared: { TFS_URL: "http://tfs.example/tfs", "TFS_COLLECTION@ws-bot": "COLL-BOT", TFS_COLLECTION: "COLL-DEFAULT" },
  secrets: { "tfs_pat@ws-bot": "PAT-BOT", "tfs_pat@ws-human": "PAT-HUMAN", tfs_pat: "PAT-DEFAULT" },
};

test("resolve+scope：'名@slug' 优先于裸名（secret 与 shared 同规则）", () => {
  assert.deepEqual(
    resolveAgentEnv("a", { TFS_URL: "shared", TFS_COLLECTION: "shared", TFS_PAT: "secret:tfs_pat" }, scopedStore, "ws-bot"),
    { TFS_URL: "http://tfs.example/tfs", TFS_COLLECTION: "COLL-BOT", TFS_PAT: "PAT-BOT" },
  );
  assert.equal(
    resolveAgentEnv("a", { TFS_PAT: "secret:tfs_pat" }, scopedStore, "ws-human").TFS_PAT,
    "PAT-HUMAN",
  );
});

test("resolve：无 scoped 键回落裸名；不传 scope 行为与旧版一致", () => {
  assert.equal(
    resolveAgentEnv("a", { TFS_PAT: "secret:tfs_pat" }, scopedStore, "ws-other").TFS_PAT,
    "PAT-DEFAULT",
  );
  assert.equal(resolveAgentEnv("a", { TFS_PAT: "secret:tfs_pat" }, scopedStore).TFS_PAT, "PAT-DEFAULT");
});

test("resolve+scope：两级都缺时报错列明已查键名（不出值）", () => {
  assert.throws(
    () => resolveAgentEnv("a", { TFS_PAT: "secret:ghost" }, scopedStore, "ws-bot"),
    /已查 ghost@ws-bot 与 ghost/,
  );
});

// ---------- derived:git_tfs_identity（2026-12-09，272813 修复：agent Run 内手敲 git 也带 bot 身份） ----------

const ORIGIN = "http://tfs.example:8080";
const basic = (pat: string) => `Authorization: Basic ${Buffer.from(`:${pat}`, "utf8").toString("base64")}`;

test("validate derived：哨兵键 + derived 引用合法；挂错键/未知名/哨兵键配普通引用均拒绝", () => {
  assert.deepEqual(validateAgentEnvSpec("a", { GIT_CONFIG_TFS_IDENTITY: "derived:git_tfs_identity" }), []);
  const wrongKey = validateAgentEnvSpec("a", { OTHER_KEY: "derived:git_tfs_identity" });
  assert.equal(wrongKey.length, 1);
  assert.ok(wrongKey[0].includes("只能挂在哨兵键"));
  const unknown = validateAgentEnvSpec("a", { GIT_CONFIG_TFS_IDENTITY: "derived:nope" });
  assert.equal(unknown.length, 1);
  assert.ok(unknown[0].includes("未知 derived 引用名"));
  for (const ref of ["shared", "secret:tfs_pat"]) {
    const ps = validateAgentEnvSpec("a", { GIT_CONFIG_TFS_IDENTITY: ref });
    assert.equal(ps.length, 1);
    assert.ok(ps[0].includes("derived 哨兵键"), `ref=${ref} 应被拒绝`);
  }
});

test("resolve derived：哨兵键展开为 GIT_CONFIG_* 五键，自身不进 env", () => {
  const out = resolveAgentEnv(
    "a",
    { TFS_PAT: "secret:tfs_pat", GIT_CONFIG_TFS_IDENTITY: "derived:git_tfs_identity" },
    { shared: { TFS_URL: `${ORIGIN}/tfs` }, secrets: { tfs_pat: "PAT-X" } },
  );
  assert.equal(out.GIT_CONFIG_COUNT, "2");
  assert.equal(out.GIT_CONFIG_KEY_0, `credential.${ORIGIN}.helper`);
  assert.equal(out.GIT_CONFIG_VALUE_0, "");
  assert.equal(out.GIT_CONFIG_KEY_1, `http.${ORIGIN}.extraHeader`);
  assert.equal(out.GIT_CONFIG_VALUE_1, basic("PAT-X"));
  assert.equal(out.TFS_PAT, "PAT-X", "同 spec 的普通引用不受影响");
  assert.ok(!("GIT_CONFIG_TFS_IDENTITY" in out), "哨兵键不得泄漏进 env");
});

test("resolve derived+scope：tfs_pat@slug 优先，不同工作区派生不同身份", () => {
  const bot = resolveAgentEnv("a", { GIT_CONFIG_TFS_IDENTITY: "derived:git_tfs_identity" }, scopedStore, "ws-bot");
  const human = resolveAgentEnv("a", { GIT_CONFIG_TFS_IDENTITY: "derived:git_tfs_identity" }, scopedStore, "ws-human");
  assert.equal(bot.GIT_CONFIG_VALUE_1, basic("PAT-BOT"));
  assert.equal(human.GIT_CONFIG_VALUE_1, basic("PAT-HUMAN"));
});

test("resolve derived：缺 TFS_URL / URL 非法 / 缺 tfs_pat → fail-closed（不出值）", () => {
  assert.throws(
    () => resolveAgentEnv("a", { GIT_CONFIG_TFS_IDENTITY: "derived:git_tfs_identity" }, { secrets: { tfs_pat: "P" } }),
    /需要 shared\.TFS_URL/,
  );
  assert.throws(
    () =>
      resolveAgentEnv(
        "a",
        { GIT_CONFIG_TFS_IDENTITY: "derived:git_tfs_identity" },
        { shared: { TFS_URL: "not a url" }, secrets: { tfs_pat: "P" } },
      ),
    /不是合法 URL/,
  );
  assert.throws(
    () =>
      resolveAgentEnv(
        "a",
        { GIT_CONFIG_TFS_IDENTITY: "derived:git_tfs_identity" },
        { shared: { TFS_URL: "http://tfs.example/tfs" } },
        "ws-bot",
      ),
    /需要 secrets\.tfs_pat.*已查 tfs_pat@ws-bot 与 tfs_pat/,
  );
});

// ---------- loadAgentEnvStore ----------

test("load：缺文件 / 坏 JSON / 坏结构 → UnknownError", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-env-"));
  try {
    assert.throws(() => loadAgentEnvStore(join(dir, "nope.json")), /不存在/);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{oops");
    assert.throws(() => loadAgentEnvStore(bad), /不是合法 JSON/);
    const badShape = join(dir, "shape.json");
    writeFileSync(badShape, '{"shared": []}');
    assert.throws(() => loadAgentEnvStore(badShape), /shared 段必须是对象/);
    const good = join(dir, "good.json");
    writeFileSync(good, '{"shared":{"A":"1"},"secrets":{"s":"v"}}');
    assert.deepEqual(loadAgentEnvStore(good), { shared: { A: "1" }, secrets: { s: "v" } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("默认路径在 home 的 .multica/secrets 下（仓外）", () => {
  assert.ok(agentEnvStorePath().includes(".multica"));
});
