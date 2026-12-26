import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function probe(dir, name, body) {
  if (process.platform === "win32") {
    writeFileSync(join(dir, `${name}.cmd`), `@echo off\r\n${body}\r\n`);
  } else {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  }
}

function snapshot(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [relative(dir, path), readFileSync(path, "utf8")];
    }).sort(([a], [b]) => a.localeCompare(b));
}

function fixture(t, { modules = true, repoType = "frontend" } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "rondo-preflight-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "spec-root");
  const web = join(dir, "web");
  const bin = join(dir, "bin");
  const config = join(dir, "registry.json");
  mkdirSync(root, { recursive: true });
  mkdirSync(web, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(web, "package.json"), JSON.stringify({
    packageManager: "pnpm@12.5.1", dependencies: { vue: "^2.6.14" },
  }));
  writeFileSync(join(web, "pnpm-lock.yaml"), [
    "lockfileVersion: '9.0'", "importers:", "  .:", "    dependencies:",
    "      vue:", "        specifier: ^2.6.14", "        version: 2.6.14", "",
  ].join("\n"));
  if (modules) {
    mkdirSync(join(web, "node_modules"), { recursive: true });
    writeFileSync(join(web, "node_modules", ".modules.yaml"), [
      "nodeLinker: isolated", "packageManager: pnpm@12.5.1", "pendingBuilds: []", "",
    ].join("\n"));
  }
  writeFileSync(config, JSON.stringify({
    runtime: { multica_cli: "unused" },
    registry: {
      web: { repo_path: "web", ...(repoType ? { repo_type: repoType } : {}) },
      legacy: { repo_path: "legacy" },
    },
  }));
  if (process.platform === "win32") {
    probe(bin, "node", "echo v22.0.0");
    probe(bin, "corepack", "echo 0.34.5");
    probe(bin, "pnpm", 'if "%~1"=="--version" echo 12.5.1\nif "%~1"=="store" echo %RONDO_TEST_STORE%');
    probe(bin, "java", 'echo openjdk version "17.0.9"');
    probe(bin, "mvn", "echo Apache Maven 3.9.6");
  } else {
    probe(bin, "node", "printf 'v22.0.0\\n'");
    probe(bin, "corepack", "printf '0.34.5\\n'");
    probe(bin, "pnpm", "if [ \"$1\" = \"--version\" ]; then printf '12.5.1\\n'; else printf '%s\\n' \"$RONDO_TEST_STORE\"; fi");
    probe(bin, "java", "printf 'openjdk version \"17.0.9\"\\n'");
    probe(bin, "mvn", "printf 'Apache Maven 3.9.6\\n'");
  }
  const run = args => spawnSync(process.execPath, [CLI, "dev", "preflight", ...args], {
    cwd: dir, encoding: "utf8", timeout: 20000,
    env: { ...process.env, PATH: bin + delimiter, RONDO_TEST_STORE: join(dir, "store") },
  });
  return { dir, root, web, config, run, args: ["--config", config, "--root-repo", root] };
}

test("dev schema/help：发布 kind 路由与 Brief 恢复字段", (t) => {
  const f = fixture(t);
  const help = f.run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--kind backend\|frontend/);
  assert.match(help.stdout, /dev-preflight-frontend\/v1/);
  const schema = spawnSync(process.execPath, [CLI, "dev", "schema", "--json"], { encoding: "utf8" });
  assert.equal(schema.status, 0, schema.stderr);
  const commands = JSON.parse(schema.stdout).commands;
  assert.equal(commands["dev preflight"].read_only, true);
  assert.match(commands["dev preflight"].routing, /repo_type=frontend/);
  assert.ok(commands["dev brief"].outputs.includes("recovery"));
  assert.ok(commands["dev brief"].outputs.includes("run_health"));
});

test("dev preflight CLI：repo_type=frontend 自动路由，ready 且临时目录零写入", (t) => {
  const f = fixture(t);
  const before = snapshot(f.dir);
  const r = f.run([...f.args, "--repo", "web"]);
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.schema_version, "dev-preflight-frontend/v1");
  assert.equal(out.status, "ready");
  assert.equal(out.read_only, true);
  assert.deepEqual(snapshot(f.dir), before);
});

test("dev preflight CLI：显式 --kind 优先，冷 worktree 返回 install_required", (t) => {
  const f = fixture(t, { modules: false, repoType: null });
  const r = f.run([...f.args, "--repo", "web", "--kind", "frontend"]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.schema_version, "dev-preflight-frontend/v1");
  assert.equal(out.status, "install_required");
});

test("dev preflight CLI：旧 registry 缺省保持 backend，非法 kind 返回 64", (t) => {
  const f = fixture(t);
  const backend = f.run([...f.args, "--repo", "legacy"]);
  assert.equal(backend.status, 0, backend.stderr);
  assert.equal(JSON.parse(backend.stdout).schema_version, "dev-preflight/v1");
  assert.equal(JSON.parse(backend.stdout).status, "missing_env");
  const invalid = f.run([...f.args, "--repo", "web", "--kind", "unknown"]);
  assert.equal(invalid.status, 64);
  assert.equal(invalid.stdout, "");
});

test("dev preflight CLI：环境错误与 UNKNOWN 保持独立退出语义", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.web, ".npmrc"), "node-linker=hoisted\n");
  const environment = f.run([...f.args, "--repo", "web"]);
  assert.equal(environment.status, 0, environment.stderr);
  assert.equal(JSON.parse(environment.stdout).status, "environment_not_ready");
  rmSync(join(f.web, ".npmrc"));
  rmSync(join(f.web, "node_modules", ".modules.yaml"));
  const unknown = f.run([...f.args, "--repo", "web"]);
  assert.equal(unknown.status, 3, unknown.stderr);
  assert.equal(JSON.parse(unknown.stdout).result, "UNKNOWN");
  assert.equal(JSON.parse(unknown.stdout).status, "unknown");
});
