import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  DEFAULT_ONLINE_TIMEOUT_MS,
  MAX_ONLINE_TIMEOUT_MS,
  artifactPomPath,
  classifyPreflight,
  findMissingArtifacts,
  parseJavaVersion,
  parseMavenVersion,
  parsePomRequirements,
  recommendCommand,
  resolveLocalRepository,
  resolvePreflightKind,
} from "./preflight.js";

test("resolvePreflightKind：显式 kind 优先，否则只按 registry repo_type 路由", () => {
  assert.equal(resolvePreflightKind(null, "web", "frontend"), "frontend");
  assert.equal(resolvePreflightKind(null, "web", undefined), "backend");
  assert.equal(resolvePreflightKind(null, "web", "application"), "backend");
  assert.equal(resolvePreflightKind(null, "root", "frontend"), "backend");
  assert.equal(resolvePreflightKind("backend", "web", "frontend"), "backend");
  assert.equal(resolvePreflightKind("frontend", "legacy", undefined), "frontend");
});

test("classifyPreflight：检出/环境/缺失依赖状态优先级", () => {
  const base = {
    checkoutPresent: true,
    pomPresent: true,
    javaAvailable: true,
    mavenAvailable: true,
    localRepoPresent: true,
    missingCount: 0,
  };
  assert.equal(classifyPreflight({ ...base, checkoutPresent: false }), "repo_not_checked_out");
  assert.equal(classifyPreflight({ ...base, pomPresent: false }), "missing_env");
  assert.equal(classifyPreflight({ ...base, javaAvailable: false }), "missing_env");
  assert.equal(classifyPreflight({ ...base, mavenAvailable: false }), "missing_env");
  assert.equal(classifyPreflight({ ...base, localRepoPresent: false }), "missing_env");
  assert.equal(classifyPreflight({ ...base, missingCount: 2 }), "needs_online");
  assert.equal(classifyPreflight(base), "offline_ready");
});

test("recommendCommand：离线优先、在线有界超时、缺环境不执行命令", () => {
  const offline = recommendCommand("offline_ready", DEFAULT_ONLINE_TIMEOUT_MS);
  assert.equal(offline.command, "mvn -o -DskipTests compile");
  assert.match(offline.note, /120000ms/);
  const online = recommendCommand("needs_online", 30_000);
  assert.equal(online.command, "mvn -DskipTests compile");
  assert.match(online.note, /≤30000ms/);
  assert.equal(recommendCommand("missing_env", DEFAULT_ONLINE_TIMEOUT_MS).command, null);
  assert.equal(recommendCommand("repo_not_checked_out", DEFAULT_ONLINE_TIMEOUT_MS).command, null);
  assert.ok(DEFAULT_ONLINE_TIMEOUT_MS <= MAX_ONLINE_TIMEOUT_MS);
});

test("parsePomRequirements：parent + 直接依赖；跳过属性占位与 dependencyManagement", () => {
  const xml = `<?xml version="1.0"?>
<project>
  <!-- <dependencies>commented</dependencies> -->
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>2.7.18</version>
  </parent>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>com.example</groupId>
        <artifactId>managed-bom</artifactId>
        <version>1.0.0</version>
      </dependency>
      <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-dependencies</artifactId>
        <version>2.7.18</version>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.30</version>
    </dependency>
    <dependency>
      <groupId>\${project.groupId}</groupId>
      <artifactId>skip-placeholder</artifactId>
      <version>1.0</version>
    </dependency>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>generated</artifactId>
      <version>\${revision}</version>
    </dependency>
  </dependencies>
</project>`;
  const reqs = parsePomRequirements(xml);
  assert.deepEqual(reqs, [
    { kind: "parent", groupId: "org.springframework.boot", artifactId: "spring-boot-starter-parent", version: "2.7.18" },
    { kind: "dependency", groupId: "org.projectlombok", artifactId: "lombok", version: "1.18.30" },
  ]);
});

test("artifactPomPath / findMissingArtifacts：按本地仓库布局判定在位", () => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-preflight-"));
  try {
    const reqs = [
      { kind: "dependency" as const, groupId: "com.example", artifactId: "present", version: "1.0.0" },
      { kind: "dependency" as const, groupId: "com.example", artifactId: "missing", version: "2.0.0" },
    ];
    const presentPom = artifactPomPath(dir, reqs[0]);
    assert.ok(presentPom.endsWith(join("com", "example", "present", "1.0.0", "present-1.0.0.pom")));
    mkdirSync(join(dir, "com", "example", "present", "1.0.0"), { recursive: true });
    writeFileSync(presentPom, "<project/>");
    const missing = findMissingArtifacts(reqs, dir);
    assert.equal(missing.length, 1);
    assert.equal(missing[0].artifactId, "missing");
    assert.ok(missing[0].expected_pom.includes(join("missing", "2.0.0", "missing-2.0.0.pom")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveLocalRepository：settings.xml 优先，展开 home 变量/相对路径，缺省 ~/.m2/repository", () => {
  const home = process.platform === "win32" ? "C:\\Users\\tester" : "/home/tester";
  assert.deepEqual(resolveLocalRepository(null, home), { path: join(home, ".m2", "repository"), fromSettings: false });
  assert.equal(
    resolveLocalRepository("<settings><localRepository>D:/m2/repo</localRepository></settings>", home).path,
    resolve("D:/m2/repo"),
  );
  assert.equal(resolveLocalRepository("<settings><localRepository>${user.home}/.m2/custom</localRepository></settings>", home).path, join(home, ".m2", "custom"));
  assert.equal(resolveLocalRepository("<settings><localRepository>repo-local</localRepository></settings>", home).path, join(home, "repo-local"));
  assert.equal(resolveLocalRepository("<settings></settings>", home).fromSettings, false);
});

test("parseJavaVersion / parseMavenVersion", () => {
  assert.equal(parseJavaVersion('openjdk version "1.8.0_392"'), "1.8.0_392");
  assert.equal(parseJavaVersion('java version "17.0.9" 2023-10-17 LTS'), "17.0.9");
  assert.equal(parseJavaVersion("no version here"), null);
  assert.equal(parseMavenVersion("Apache Maven 3.9.6 (bc0240f3c744dd6b6ec2920b3cd08dcc295161ae)"), "3.9.6");
  assert.equal(parseMavenVersion("command not found"), null);
});
