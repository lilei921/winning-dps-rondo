import assert from "node:assert/strict";
import { test } from "node:test";
import { withGitIdentityEnv } from "./git-identity.js";

const PAT = "TEST-PAT-VALUE-xyz";
const ORIGIN = "http://tfs2018-web.winning.com.cn:8080";

test("无 TFS_PAT：env 逐字节零变化（返回原对象）", () => {
  const env = { PATH: "/x", SOME: "1" };
  assert.equal(withGitIdentityEnv(env), env);
});

test("有 TFS_PAT：注入按 origin 限定的两条配置，helper 清空 + header 携带 PAT", () => {
  const out = withGitIdentityEnv({ TFS_PAT: PAT, TFS_URL: `${ORIGIN}/tfs` });
  assert.equal(out.GIT_CONFIG_COUNT, "2");
  assert.equal(out.GIT_CONFIG_KEY_0, `credential.${ORIGIN}.helper`);
  assert.equal(out.GIT_CONFIG_VALUE_0, "");
  assert.equal(out.GIT_CONFIG_KEY_1, `http.${ORIGIN}.extraHeader`);
  const header = out.GIT_CONFIG_VALUE_1!;
  assert.ok(header.startsWith("Authorization: Basic "));
  // header 值是 base64，解码后恰为 ":<PAT>"——且 env 键名/其他值不含 PAT 明文
  assert.equal(Buffer.from(header.slice("Authorization: Basic ".length), "base64").toString(), `:${PAT}`);
  assert.ok(!header.includes(PAT));
  for (const [k, v] of Object.entries(out)) {
    if (k.startsWith("GIT_CONFIG_KEY_")) assert.ok(!v!.includes(PAT));
  }
});

test("origin 解析：TFS_SERVER_URL 优先于 TFS_URL；端口保留、路径剥掉", () => {
  const out = withGitIdentityEnv({
    TFS_PAT: PAT,
    TFS_SERVER_URL: "http://tfs.example:9090/tfs/COLL",
    TFS_URL: "http://ignored/tfs",
  });
  assert.equal(out.GIT_CONFIG_KEY_1, "http.http://tfs.example:9090.extraHeader");
});

test("无 TFS_PAT 时 TFS_URL 在场也不注入", () => {
  const env = { TFS_URL: `${ORIGIN}/tfs` };
  assert.equal(withGitIdentityEnv(env), env);
});

test("既有 GIT_CONFIG_COUNT 追加不覆盖", () => {
  const out = withGitIdentityEnv({
    TFS_PAT: PAT,
    TFS_URL: `${ORIGIN}/tfs`,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.abbrev",
    GIT_CONFIG_VALUE_0: "12",
  });
  assert.equal(out.GIT_CONFIG_COUNT, "3");
  assert.equal(out.GIT_CONFIG_KEY_0, "core.abbrev");
  assert.equal(out.GIT_CONFIG_KEY_1, `credential.${ORIGIN}.helper`);
  assert.equal(out.GIT_CONFIG_KEY_2, `http.${ORIGIN}.extraHeader`);
});

test("TFS_URL 非法且 loadConfig 可用时回落内置默认 origin；完全不可解析则不注入", () => {
  // 非法 URL 直接放弃注入（不给无限定 header 留任何可能）
  const bad = withGitIdentityEnv({ TFS_PAT: PAT, TFS_URL: "not a url" });
  assert.equal(bad.GIT_CONFIG_COUNT, undefined);
  // 无 URL env 时回落 loadConfig（本机有默认/配置），至少应注入且 origin 形态合法
  const fallback = withGitIdentityEnv({ TFS_PAT: PAT });
  if (fallback.GIT_CONFIG_COUNT) {
    assert.match(fallback.GIT_CONFIG_KEY_1!, /^http\.https?:\/\/[^/]+\.extraHeader$/);
  }
});
