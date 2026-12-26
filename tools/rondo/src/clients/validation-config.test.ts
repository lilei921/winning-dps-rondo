import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_ONLINE_WARMUP_TIMEOUT_MS,
  MAX_ONLINE_WARMUP_TIMEOUT_MS,
  isSecretLikeEnvName,
  onlineWarmupDigest,
  parseValidationOverlay,
  resolveOnlineWarmupRegistration,
  resolveValidationRegistration,
  validationBriefProjection,
  validationRegistrationDigest,
  type ValidationRegistration,
} from "./validation-config.js";

const REPO = "app";
const KNOWN = new Set([REPO, "web"]);

function registration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    argv: ["node", "scripts/check.mjs"],
    timeout_ms: 30_000,
    env: { NODE_OPTIONS: "--openssl-legacy-provider" },
    toolchain: [{ name: "node", argv: ["node", "--version"] }],
    fingerprint_env: ["JAVA_HOME"],
    ...overrides,
  };
}

test("parseValidationOverlay：undefined → 空表（缺省零变化）", () => {
  assert.deepEqual(parseValidationOverlay(undefined, KNOWN), {});
});

test("parseValidationOverlay：合法 overlay 规范化并排序", () => {
  const out = parseValidationOverlay({ app: { test: registration(), build: registration() } }, KNOWN);
  assert.deepEqual(Object.keys(out.app!), ["build", "test"]);
  assert.equal(out.app!.build!.timeout_ms, 30_000);
  assert.deepEqual(out.app!.build!.env, { NODE_OPTIONS: "--openssl-legacy-provider" });
});

test("parseValidationOverlay：digest 稳定且对 argv/env/预算/工具链/指纹变量敏感", () => {
  const parsed = parseValidationOverlay({ app: { build: registration() } }, KNOWN);
  const reg = parsed.app!.build!;
  const base = validationRegistrationDigest(REPO, "build", reg);
  assert.equal(validationRegistrationDigest(REPO, "build", { ...reg, env: { ...reg.env } }), base);
  assert.notEqual(validationRegistrationDigest(REPO, "build", { ...reg, argv: ["node", "scripts/other.mjs"] }), base);
  assert.notEqual(validationRegistrationDigest(REPO, "build", { ...reg, timeout_ms: 30_001 }), base);
  assert.notEqual(validationRegistrationDigest(REPO, "build", { ...reg, fingerprint_env: [] }), base);
  assert.notEqual(validationRegistrationDigest("web", "build", reg), base);
});

test("parseValidationOverlay：未知 repo/check/字段/空检查直接拒绝", () => {
  assert.throws(() => parseValidationOverlay({ nope: { build: registration() } }, KNOWN), /未知仓库/);
  assert.throws(() => parseValidationOverlay({ app: { deploy: registration() } }, KNOWN), /未知检查类型/);
  assert.throws(() => parseValidationOverlay({ app: { build: registration({ extra: 1 }) } }, KNOWN), /未知字段/);
  assert.throws(() => parseValidationOverlay({ app: {} }, KNOWN), /至少登记一个检查/);
  assert.throws(() => parseValidationOverlay({ app: { build: { argv: [] } } }, KNOWN), /argv/);
});

test("parseValidationOverlay：shell 包装、动态占位符、秘密参数和 URL userinfo 被拒绝", () => {
  const bad = [
    ["sh", "-c", "npm run build"],
    ["bash", "-lc", "npm run build"],
    ["cmd", "/c", "npm run build"],
    ["powershell", "-Command", "npm run build"],
    ["node", "{{script}}"],
    ["node", "${SCRIPT}"],
    ["node", "$(script)"],
    ["node", "--token", "abc"],
    ["node", "--password=hunter2"],
    ["node", "https://user:pass@example.com/repo.git"],
    ["node", "Bearer abcdefghijklmnop"],
    ["node", "line\nbreak"],
  ];
  for (const argv of bad) {
    assert.throws(
      () => parseValidationOverlay({ app: { build: registration({ argv }) } }, KNOWN),
      /Unknown|argv|shell|占位符|凭据|秘密|控制/,
      `应拒绝 argv=${JSON.stringify(argv)}`,
    );
  }
  // 正常静态参数不误伤
  assert.doesNotThrow(() => parseValidationOverlay({ app: { build: registration({ argv: ["npm", "run", "build", "--", "--mode", "production"] }) } }, KNOWN));
});

test("parseValidationOverlay：timeout_ms 必须显式正整数且在范围内", () => {
  for (const t of [undefined, 0, -1, 999, 3_600_001, 1.5, "30000", null]) {
    assert.throws(
      () => parseValidationOverlay({ app: { build: registration({ timeout_ms: t }) } }, KNOWN),
      /timeout_ms/,
      `应拒绝 timeout_ms=${String(t)}`,
    );
  }
});

test("parseValidationOverlay：env/fingerprint_env 拒绝秘密命名变量，允许 PATH", () => {
  assert.equal(isSecretLikeEnvName("GITHUB_TOKEN"), true);
  assert.equal(isSecretLikeEnvName("TFS_PAT"), true);
  assert.equal(isSecretLikeEnvName("NPM_PASSWORD"), true);
  assert.equal(isSecretLikeEnvName("API_KEY"), true);
  assert.equal(isSecretLikeEnvName("PATH"), false);
  assert.equal(isSecretLikeEnvName("JAVA_HOME"), false);
  assert.equal(isSecretLikeEnvName("NODE_OPTIONS"), false);
  assert.throws(() => parseValidationOverlay({ app: { build: registration({ env: { GITHUB_TOKEN: "x" } }) } }, KNOWN), /秘密类变量/);
  assert.throws(() => parseValidationOverlay({ app: { build: registration({ fingerprint_env: ["TFS_PAT"] }) } }, KNOWN), /秘密类变量/);
  assert.throws(() => parseValidationOverlay({ app: { build: registration({ fingerprint_env: ["PATH", "PATH"] }) } }, KNOWN), /重复/);
  assert.throws(() => parseValidationOverlay({ app: { build: registration({ env: { PATH: "a\nb" } }) } }, KNOWN), /单行/);
});

test("parseValidationOverlay：toolchain 至少一个合法探针且名字唯一", () => {
  assert.throws(() => parseValidationOverlay({ app: { build: registration({ toolchain: [] }) } }, KNOWN), /toolchain/);
  assert.throws(() => parseValidationOverlay({ app: { build: registration({ toolchain: undefined }) } }, KNOWN), /toolchain/);
  assert.throws(
    () => parseValidationOverlay({ app: { build: registration({ toolchain: [{ name: "node", argv: ["node", "-v"] }, { name: "node", argv: ["node", "--version"] }] }) } }, KNOWN),
    /重复/,
  );
  assert.throws(
    () => parseValidationOverlay({ app: { build: registration({ toolchain: [{ name: "node", argv: ["sh", "-c", "node -v"] }] }) } }, KNOWN),
    /shell/,
  );
  assert.throws(
    () => parseValidationOverlay({ app: { build: registration({ toolchain: [{ name: "node", argv: ["node", "--version"], timeout_ms: 1 }] }) } }, KNOWN),
    /未知字段/,
  );
});

test("resolveValidationRegistration：未登记/非法/合法三分", () => {
  const missing = resolveValidationRegistration({ repo_path: "app" }, REPO, "build");
  assert.equal(missing.ok, false);
  assert.equal(!missing.ok && missing.code, "validation_not_registered");

  const unknownCheck = resolveValidationRegistration({ validation: { build: registration() } }, REPO, "compile");
  assert.equal(!unknownCheck.ok && unknownCheck.code, "validation_not_registered");

  const invalid = resolveValidationRegistration({ validation: { build: registration({ env: { TFS_PAT: "x" } }) } }, REPO, "build");
  assert.equal(!invalid.ok && invalid.code, "validation_config_invalid");

  const ok = resolveValidationRegistration({ validation: { build: registration() } }, REPO, "build");
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.digest, validationRegistrationDigest(REPO, "build", ok.registration as ValidationRegistration));
  }
});

test("parseValidationOverlay：online_warmup 默认 120s、继承检查 env/toolchain/fingerprint_env，摘要敏感", () => {
  const raw = registration({
    env: { NODE_OPTIONS: "--max-old-space-size=2048" },
    fingerprint_env: ["JAVA_HOME"],
    online_warmup: { argv: ["mvn", "-B", "-DskipTests", "dependency:go-offline"] },
  });
  const parsed = parseValidationOverlay({ app: { build: raw } }, KNOWN);
  const reg = parsed.app!.build!;
  const warmup = reg.online_warmup!;
  assert.equal(warmup.timeout_ms, DEFAULT_ONLINE_WARMUP_TIMEOUT_MS);
  assert.deepEqual(warmup.env, { NODE_OPTIONS: "--max-old-space-size=2048" });
  assert.deepEqual(warmup.fingerprint_env, ["JAVA_HOME"]);
  assert.equal(warmup.toolchain.length, 1);
  const baseDigest = validationRegistrationDigest(REPO, "build", { ...reg, online_warmup: undefined });
  const digest = validationRegistrationDigest(REPO, "build", reg);
  assert.notEqual(digest, baseDigest);
  assert.equal(onlineWarmupDigest(REPO, "build", warmup), warmupDigestFor(reg));
  const changed = parseValidationOverlay({
    app: { build: { ...raw, online_warmup: { argv: ["mvn", "-DskipTests", "compile"], timeout_ms: 60_000 } } },
  }, KNOWN);
  assert.notEqual(
    validationRegistrationDigest(REPO, "build", changed.app!.build!),
    digest,
  );
  assert.notEqual(
    onlineWarmupDigest(REPO, "build", changed.app!.build!.online_warmup!),
    warmupDigestFor(reg),
  );
});

function warmupDigestFor(reg: ValidationRegistration): string {
  return onlineWarmupDigest(REPO, "build", reg.online_warmup!);
}

test("parseValidationOverlay：online_warmup 严格校验上限、未知字段、shell/秘密", () => {
  const base = registration();
  const withWarmup = (online_warmup: unknown) => ({ ...base, online_warmup });
  assert.doesNotThrow(() => parseValidationOverlay({
    app: { build: withWarmup({ argv: ["mvn", "-B", "dependency:go-offline"], timeout_ms: MAX_ONLINE_WARMUP_TIMEOUT_MS }) },
  }, KNOWN));
  for (const timeout_ms of [0, 999, MAX_ONLINE_WARMUP_TIMEOUT_MS + 1, 1.5, "120000", null]) {
    assert.throws(
      () => parseValidationOverlay({
        app: { build: withWarmup({ argv: ["mvn", "-B", "dependency:go-offline"], timeout_ms }) },
      }, KNOWN),
      /online_warmup\.timeout_ms/,
      `应拒绝 timeout_ms=${String(timeout_ms)}`,
    );
  }
  assert.throws(
    () => parseValidationOverlay({ app: { build: withWarmup({ argv: ["mvn", "go-offline"], extra: 1 }) } }, KNOWN),
    /online_warmup 未知字段/,
  );
  assert.throws(
    () => parseValidationOverlay({ app: { build: withWarmup({ argv: ["sh", "-c", "mvn go-offline"] }) } }, KNOWN),
    /shell/,
  );
  assert.throws(
    () => parseValidationOverlay({ app: { build: withWarmup({ argv: ["mvn", "--token", "x"] }) } }, KNOWN),
    /秘密/,
  );
  assert.throws(
    () => parseValidationOverlay({
      app: { build: withWarmup({ argv: ["mvn", "go-offline"], env: { GITHUB_TOKEN: "x" } }) },
    }, KNOWN),
    /秘密类变量/,
  );
  assert.throws(
    () => parseValidationOverlay({
      app: { build: withWarmup({ argv: ["mvn", "go-offline"], toolchain: [] }) },
    }, KNOWN),
    /toolchain/,
  );
});

test("resolveOnlineWarmupRegistration：缺登记/非法/合法三分，不回退自动执行", () => {
  assert.equal(resolveValidationRegistration({ validation: { build: registration() } }, REPO, "build").ok, true);
  const missing = resolveOnlineWarmupRegistration({ validation: { build: registration() } }, REPO, "build");
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "online_warmup_not_registered");
  const noValidation = resolveOnlineWarmupRegistration({ repo_path: "app" }, REPO, "build");
  assert.equal(noValidation.ok, false);
  if (!noValidation.ok) assert.equal(noValidation.code, "online_warmup_not_registered");
  const invalid = resolveOnlineWarmupRegistration({
    validation: { build: registration({ online_warmup: { argv: ["sh", "-c", "x"] } }) },
  }, REPO, "build");
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, "validation_config_invalid");
  const ok = resolveOnlineWarmupRegistration({
    validation: { build: registration({ online_warmup: { argv: ["mvn", "dependency:go-offline"] } }) },
  }, REPO, "build");
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.registration.timeout_ms, DEFAULT_ONLINE_WARMUP_TIMEOUT_MS);
    assert.equal(ok.digest, onlineWarmupDigest(REPO, "build", ok.registration));
  }
});

test("validationBriefProjection：仅已登记 online_warmup 才投影 warmup 命令", () => {
  const reference = "engineering/references/backend-local-validation.md";
  const projected = validationBriefProjection(
    "MULT-1",
    REPO,
    {
      validation: {
        build: registration({ online_warmup: { argv: ["mvn", "dependency:go-offline"] } }),
        test: registration(),
      },
    },
    reference,
  );
  assert.equal(projected.status, "registered");
  assert.deepEqual(projected.warmup_commands, {
    build: "rondo dev warmup --issue MULT-1 --repo app --check build",
  });
  assert.equal(projected.commands?.test, "rondo dev validate --issue MULT-1 --repo app --check test");
});

test("validationBriefProjection：未登记保留 reference；已登记给检查与命令；非法不给命令", () => {
  const reference = "engineering/references/backend-local-validation.md";
  assert.deepEqual(validationBriefProjection("MULT-1", REPO, { repo_path: "app" }, reference), {
    status: "not_registered",
    reference,
  });
  const registered = validationBriefProjection(
    "MULT-1",
    REPO,
    { validation: { test: registration(), build: registration() } },
    reference,
  );
  assert.deepEqual(registered, {
    status: "registered",
    reference,
    registered_checks: ["build", "test"],
    commands: {
      build: "rondo dev validate --issue MULT-1 --repo app --check build",
      test: "rondo dev validate --issue MULT-1 --repo app --check test",
    },
  });
  const invalid = validationBriefProjection("MULT-1", REPO, { validation: { build: registration({ argv: ["sh", "-c", "x"] }) } }, reference);
  assert.equal(invalid.status, "invalid");
  assert.deepEqual(invalid.commands, {});
  assert.match(invalid.reason ?? "", /shell/);
});
