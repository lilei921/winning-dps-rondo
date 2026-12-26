import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  desiredResourceRepos,
  desiredWorkspaceRepoUrls,
  loadRepoContext,
  validateDeliveryOverlay,
  type RepoContext,
} from "./repo-context.js";
import { resolveMulticaRoot } from "./repo-root.js";

const MONOREPO_ROOT = resolveMulticaRoot().monorepoRoot;
const REAL_CONTEXT = join(MONOREPO_ROOT, "docs", "config", "repo-context.yaml");

function writeContext(yamlText: string): string {
  const dir = mkdtempSync(join(tmpdir(), "repo-context-"));
  const path = join(dir, "repo-context.yaml");
  writeFileSync(path, yamlText);
  return path;
}

const MINIMAL_0_7 = `
version: 0.7.0
repos:
  - repo_id: root
    repo_type: root-workspace
    repo_path: .
    repo_url: https://example.com/spec/root.git
    responsibility: 规格根
    keywords: [root]
    not_responsible_for: [业务]
  - repo_id: app
    repo_type: backend
    repo_path: app-server
    repo_url: https://example.com/app/server.git
    target_branch: dev
    responsibility: 后端
    keywords: [app]
    not_responsible_for: [前端]
    tfs_project: PRJ
`;

test("真实 repo-context.yaml 解析：version/root/业务仓字段齐全", () => {
  const ctx = loadRepoContext(REAL_CONTEXT);
  assert.equal(ctx.version, "0.7.0");
  assert.equal(ctx.root?.repoId, "root");
  assert.equal(ctx.root?.targetBranch, "multica_pro");
  assert.ok(ctx.repos.length >= 20, `业务仓数量异常: ${ctx.repos.length}`);
  const common = ctx.repos.find((r) => r.repoId === "common");
  assert.ok(common);
  assert.equal(common.repoPath, "winning-dps-df-common");
  assert.equal(common.targetBranch, "dev");
  assert.ok(common.repoUrl.includes("winning-dps-df-common"));
  assert.ok(!ctx.repos.some((r) => r.repoType === "root-workspace"), "root 不得混入业务仓清单");
});

test("version 闸门：0.6.0 兼容 / 未知版本拒绝 / 缺 version 拒绝", () => {
  const v06 = loadRepoContext(writeContext(MINIMAL_0_7.replace("version: 0.7.0", "version: 0.6.0")));
  assert.equal(v06.version, "0.6.0");
  assert.throws(
    () => loadRepoContext(writeContext(MINIMAL_0_7.replace("version: 0.7.0", "version: 0.9.0"))),
    /已知兼容集合/,
  );
  assert.throws(
    () => loadRepoContext(writeContext(MINIMAL_0_7.replace("version: 0.7.0\n", ""))),
    /缺 version 字段/,
  );
});

test("结构校验：重复 repo_id / 双 root / 非法 repo_path / 缺数组字段 / 非法 repo_type / 零业务仓", () => {
  assert.throws(
    () => loadRepoContext(writeContext(MINIMAL_0_7.replace("repo_id: app", "repo_id: root"))),
    /重复 repo_id/,
  );
  assert.throws(
    () => loadRepoContext(writeContext(MINIMAL_0_7.replace("repo_id: app", "repo_id: root2").replace("repo_type: backend", "repo_type: root-workspace"))),
    /root-workspace/,
  );
  assert.throws(
    () => loadRepoContext(writeContext(MINIMAL_0_7.replace("repo_path: app-server", "repo_path: a/b"))),
    /basename/,
  );
  assert.throws(
    () => loadRepoContext(writeContext(MINIMAL_0_7.replace("    keywords: [app]\n", ""))),
    /字符串数组/,
  );
  assert.throws(
    () => loadRepoContext(writeContext(MINIMAL_0_7.replace("repo_type: backend", "repo_type: middleend"))),
    /repo_type 非法/,
  );
  const onlyRoot = MINIMAL_0_7.slice(0, MINIMAL_0_7.indexOf("  - repo_id: app"));
  assert.throws(() => loadRepoContext(writeContext(onlyRoot)), /未登记任何非 root 仓库/);
});

test("0.6.0 业务仓无 target_branch 解析为 undefined（走回落链）", () => {
  const ctx = loadRepoContext(writeContext(MINIMAL_0_7.replace("version: 0.7.0", "version: 0.6.0").replace("    target_branch: dev\n", "")));
  const app = ctx.repos.find((r) => r.repoId === "app");
  assert.ok(app);
  assert.equal(app.targetBranch, undefined);
});

test("validateDeliveryOverlay：空值收窄 / 陈旧键 / 非法字段 / 合法收窄", () => {
  const ids = new Set(["app"]);
  assert.deepEqual(validateDeliveryOverlay(undefined, ids), {});
  assert.deepEqual(validateDeliveryOverlay(null, ids), {});
  assert.throws(() => validateDeliveryOverlay({ ghost: {} }, ids), /陈旧 repo_key/);
  assert.throws(() => validateDeliveryOverlay({ app: { tfs_repo: "x" } }, ids), /不允许/);
  assert.deepEqual(validateDeliveryOverlay({ app: { default_target_branch: "release" } }, ids), {
    app: { defaultTargetBranch: "release" },
  });
});

test("desiredResourceRepos：ref 优先级链与 remount 逐条对齐", () => {
  const ctx = loadRepoContext(writeContext(MINIMAL_0_7));
  const makeWarner = () => {
    const list: string[] = [];
    return { list, warn: (m: string) => void list.push(m) };
  };

  // root 有 target_branch 时按声明；业务仓 target_branch 优先于 overlay
  const ctxRootBranch: RepoContext = { ...ctx, root: { ...ctx.root!, targetBranch: "main" } };
  assert.deepEqual(desiredResourceRepos(ctxRootBranch, { app: { defaultTargetBranch: "release" } }, "dev", makeWarner().warn), [
    { repoId: "root", url: "https://example.com/spec/root.git", ref: "main" },
    { repoId: "app", url: "https://example.com/app/server.git", ref: "dev" },
  ]);

  // root 无 target_branch → master；业务仓无 target_branch 有 overlay → overlay，不 warn
  const noBranch = MINIMAL_0_7.replace("    target_branch: dev\n", "");
  const ctx2 = loadRepoContext(writeContext(noBranch));
  const w1 = makeWarner();
  assert.deepEqual(desiredResourceRepos(ctx2, { app: { defaultTargetBranch: "release" } }, "dev", w1.warn), [
    { repoId: "root", url: "https://example.com/spec/root.git", ref: "master" },
    { repoId: "app", url: "https://example.com/app/server.git", ref: "release" },
  ]);
  assert.deepEqual(w1.list, []);

  // 业务仓无 target_branch 且无 overlay → fallback + warn（remount 同款）
  const w2 = makeWarner();
  assert.deepEqual(desiredResourceRepos(ctx2, {}, "qa", w2.warn), [
    { repoId: "root", url: "https://example.com/spec/root.git", ref: "master" },
    { repoId: "app", url: "https://example.com/app/server.git", ref: "qa" },
  ]);
  assert.equal(w2.list.length, 1);
  assert.ok(w2.list[0].includes("app"));
});

test("desiredWorkspaceRepoUrls：全部 repo_url 含 root", () => {
  const ctx = loadRepoContext(writeContext(MINIMAL_0_7));
  assert.deepEqual(desiredWorkspaceRepoUrls(ctx), [
    "https://example.com/spec/root.git",
    "https://example.com/app/server.git",
  ]);
});

// 双侧一致性（方案 §4.2 守护 3）：TS 解析 vs repo_registry.py list 逐字段 diff；
// 开发环境有 python+pyyaml 时执行，CI/无 python 环境自动 skip。
test("双侧一致性：TS 解析与 repo_registry.py list 输出逐字段一致", (t) => {
  const probe = spawnSync("python", ["-c", "import yaml"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("python/pyyaml 不在场，跳过双侧一致性测试");
    return;
  }
  const toolPath = join(MONOREPO_ROOT, "tools", "repo_registry.py");
  const r = spawnSync("python", [toolPath, "--workspace", MONOREPO_ROOT, "list"], {
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `repo_registry.py 失败: ${r.stderr}`);
  const py = JSON.parse(r.stdout);
  assert.equal(py.contract_version, "repo-registry-result/v1");
  assert.equal(py.status, "ok");

  const ctx = loadRepoContext(REAL_CONTEXT);
  const tsAll = [...(ctx.root ? [ctx.root] : []), ...ctx.repos];
  assert.equal(py.repos.length, tsAll.length, "仓数量不一致");
  const tsById = new Map(tsAll.map((repo) => [repo.repoId, repo]));
  for (const pyRepo of py.repos) {
    const ts = tsById.get(pyRepo.repo_id);
    assert.ok(ts, `python 侧有 TS 侧无: ${pyRepo.repo_id}`);
    for (const [pyKey, tsKey] of [
      ["repo_path", "repoPath"], ["repo_url", "repoUrl"], ["repo_type", "repoType"],
      ["responsibility", "responsibility"], ["tfs_project", "tfsProject"],
      ["tfs_collection", "tfsCollection"], ["target_branch", "targetBranch"],
    ] as const) {
      assert.deepEqual(
        pyRepo[pyKey] ?? undefined,
        ts[tsKey],
        `${pyRepo.repo_id}.${pyKey} 双侧不一致`,
      );
    }
    assert.deepEqual(pyRepo.keywords, ts.keywords, `${pyRepo.repo_id}.keywords 双侧不一致`);
    assert.deepEqual(pyRepo.not_responsible_for, ts.notResponsibleFor, `${pyRepo.repo_id}.not_responsible_for 双侧不一致`);
  }
});

test("loadRepoContext 拒绝缺失文件与非法 YAML", () => {
  assert.throws(() => loadRepoContext(join(tmpdir(), "no-such-repo-context.yaml")), /不存在/);
  assert.throws(() => loadRepoContext(writeContext("repos: [unclosed")), /YAML/);
});
