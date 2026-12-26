import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  analysisSourceBranch,
  manifestRepoUrl,
  metadataRepoKeys,
  planDeliveryNextCheckouts,
  planRequiredCheckouts,
  readRunManifestForCheckouts,
  safeCheckoutUrl,
  safeCheckoutRef,
} from "./required-checkouts.js";

const ROOT_URL = "https://git.example.invalid/org/winning_pro.git";
const BIZ_URL = "https://git.example.invalid/org/biz-one.git";

function writeManifest(dir: string, resources: unknown[] = [
  { id: "res-root", resource_type: "github_repo", resource_ref: { url: ROOT_URL, ref: "dev" } },
  { id: "res-biz", resource_type: "github_repo", resource_ref: { url: BIZ_URL, ref: "main" } },
]): string {
  mkdirSync(join(dir, ".multica", "project"), { recursive: true });
  const manifestPath = join(dir, ".multica", "project", "resources.json");
  writeFileSync(manifestPath, JSON.stringify({ project_id: "p1", resources }), "utf8");
  return manifestPath;
}

test("safeCheckoutUrl：凭据/查询/片段/hash 一律拒绝；scp 形 SSH 允许；无凭据 URL 通过", () => {
  assert.equal(safeCheckoutUrl(ROOT_URL), ROOT_URL);
  assert.equal(safeCheckoutUrl("http://host/org/repo.git"), "http://host/org/repo.git");
  assert.equal(safeCheckoutUrl("ssh://git@host/org/repo.git"), "ssh://git@host/org/repo.git");
  assert.equal(safeCheckoutUrl("git@host:org/repo.git"), "git@host:org/repo.git");
  assert.equal(safeCheckoutUrl("https://user:secret@host/repo.git"), null);
  assert.equal(safeCheckoutUrl("https://user@host/repo.git"), null);
  assert.equal(safeCheckoutUrl("https://host/repo.git?token=secret"), null);
  assert.equal(safeCheckoutUrl("https://host/repo.git#frag"), null);
  assert.equal(safeCheckoutUrl("file:///tmp/x"), null);
  assert.equal(safeCheckoutUrl(" https://host/x.git "), "https://host/x.git");
  assert.equal(safeCheckoutUrl("https://host/a b.git"), null);
  assert.equal(safeCheckoutUrl(42), null);
});

test("manifestRepoUrl：按 basename 唯一匹配；歧义/凭据 URL/无匹配 → null", () => {
  const resources = [
    { id: "r", resource_type: "github_repo", resource_ref: { url: ROOT_URL } },
    { id: "b", resource_type: "github_repo", resource_ref: { url: BIZ_URL } },
  ];
  assert.equal(manifestRepoUrl(resources, "winning_pro"), ROOT_URL);
  assert.equal(manifestRepoUrl(resources, "biz-one"), BIZ_URL);
  assert.equal(manifestRepoUrl(resources, "unknown"), null);
  const dup = [
    { id: "1", resource_type: "github_repo", resource_ref: { url: "https://a/x/repo.git" } },
    { id: "2", resource_type: "github_repo", resource_ref: { url: "https://b/y/repo.git" } },
  ];
  assert.equal(manifestRepoUrl(dup, "repo"), null);
  const secret = [{ id: "s", resource_type: "github_repo", resource_ref: { url: "https://u:p@host/x/repo.git" } }];
  assert.equal(manifestRepoUrl(secret, "repo"), null);
});

test("planRequiredCheckouts：已检出/缺检/URL 不可用三态；next_commands 无凭据可执行", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-checkouts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = writeManifest(dir);
  mkdirSync(join(dir, "winning_pro", ".git"), { recursive: true });
  const snapshot = readRunManifestForCheckouts(dir);
  assert.equal(snapshot.manifestPath, manifestPath);
  assert.equal(snapshot.workDir, dir);
  assert.equal(snapshot.resources.length, 2);

  const plan = planRequiredCheckouts({
    specs: [
      { repo_key: "root", role: "root", repo_path: "winning_pro", checkout_path: join(dir, "winning_pro"), ref: "dev" },
      { repo_key: "biz", role: "business", repo_path: "biz-one", checkout_path: join(dir, "biz-one"), ref: null },
      { repo_key: "ghost", role: "business", repo_path: "ghost", checkout_path: join(dir, "ghost"), ref: "x" },
    ],
    resources: snapshot.resources,
    manifestPath,
  });
  const [root, biz, ghost] = plan.required_checkouts;
  assert.equal(root.present, true);
  assert.equal(root.repo_url, ROOT_URL);
  assert.equal(root.next_command, null);
  assert.equal("unresolved_reason" in root, false);
  assert.equal(biz.present, false);
  assert.equal(biz.repo_url, BIZ_URL);
  assert.equal(biz.next_command, `multica repo checkout ${BIZ_URL}`);
  assert.equal(biz.ref, null);
  assert.equal(ghost.present, false);
  assert.equal(ghost.repo_url, null);
  assert.equal(ghost.next_command, null);
  assert.equal(ghost.unresolved_reason, "repo_url_unavailable");
  assert.deepEqual(plan.next_commands, [`multica repo checkout ${BIZ_URL}`]);
  assert.equal(plan.missing.length, 2);
  assert.equal(plan.missing[0].repo_key, "biz");
});

test("planRequiredCheckouts：清单缺失 → unresolved_reason=run_manifest_or_resource_missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-checkouts-empty-"));
  try {
    const snapshot = readRunManifestForCheckouts(dir);
    assert.equal(snapshot.manifestPath, null);
    assert.deepEqual(snapshot.resources, []);
    const plan = planRequiredCheckouts({
      specs: [{ repo_key: "root", role: "root", repo_path: "x", checkout_path: join(dir, "x"), ref: "agent/a" }],
      resources: snapshot.resources,
      manifestPath: snapshot.manifestPath,
    });
    const entry = plan.required_checkouts[0];
    assert.equal(entry.present, false);
    assert.equal(entry.repo_url, null);
    assert.equal(entry.next_command, null);
    assert.equal(entry.unresolved_reason, "run_manifest_or_resource_missing");
    assert.deepEqual(plan.next_commands, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readRunManifestForCheckouts：从子目录向上探测；非法 JSON 容错为空资源", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-checkouts-walk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeManifest(dir);
  const deep = join(dir, "a", "b");
  mkdirSync(deep, { recursive: true });
  const found = readRunManifestForCheckouts(deep);
  assert.equal(found.workDir, dir);
  assert.equal(found.resources.length, 2);

  const bad = mkdtempSync(join(tmpdir(), "rondo-checkouts-bad-"));
  t.after(() => rmSync(bad, { recursive: true, force: true }));
  mkdirSync(join(bad, ".multica", "project"), { recursive: true });
  writeFileSync(join(bad, ".multica", "project", "resources.json"), "{bad", "utf8");
  const parsedBad = readRunManifestForCheckouts(bad);
  assert.deepEqual(parsedBad.resources, []);
  assert.equal(parsedBad.workDir, bad);
});

test("analysisSourceBranch / metadataRepoKeys：best-effort 解析，非法返回空", () => {
  assert.equal(analysisSourceBranch({ "analysis.source": JSON.stringify({ branch: "agent/analyst/x" }) }), "agent/analyst/x");
  assert.equal(analysisSourceBranch({ "analysis.source": "{}" }), null);
  assert.equal(analysisSourceBranch({ "analysis.source": "{bad" }), null);
  assert.equal(analysisSourceBranch(null), null);
  assert.deepEqual(metadataRepoKeys(JSON.stringify([{ repo_key: "r1" }, { repo_key: "r1" }, { repo_key: "r2" }, {}])), ["r1", "r2"]);
  assert.deepEqual(metadataRepoKeys("[]"), []);
  assert.deepEqual(metadataRepoKeys("{bad"), []);
  assert.deepEqual(metadataRepoKeys(undefined), []);
});

test("planDeliveryNextCheckouts：动作映射（wait_human 空 / merge_approved 根仓带 ref / finalize 含业务仓）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rondo-next-checkouts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeManifest(dir);
  const cfg = { spec_root_repo: "winning_pro", registry: { biz1: { repo_path: "biz-one" } } };
  const metadata = {
    "analysis.source": JSON.stringify({ branch: "agent/analyst/t1" }),
    current_pr: JSON.stringify([{ repo_key: "biz1" }]),
  };

  const wait = planDeliveryNextCheckouts({ action: "wait_human", metadata, cfg, startDir: dir });
  assert.deepEqual(wait.required_checkouts, []);
  assert.deepEqual(wait.next_commands, []);

  const merge = planDeliveryNextCheckouts({ action: "merge_approved", metadata, cfg, startDir: dir });
  assert.equal(merge.required_checkouts.length, 1);
  assert.equal(merge.required_checkouts[0].repo_key, "root");
  assert.equal(merge.required_checkouts[0].ref, "agent/analyst/t1");
  assert.equal(merge.required_checkouts[0].present, false);
  assert.equal(merge.required_checkouts[0].next_command, `multica repo checkout ${ROOT_URL} --ref agent/analyst/t1`);
  assert.deepEqual(merge.next_commands, [`multica repo checkout ${ROOT_URL} --ref agent/analyst/t1`]);

  const fin = planDeliveryNextCheckouts({ action: "finalize", metadata, cfg, startDir: dir });
  assert.equal(fin.required_checkouts.length, 2);
  const biz = fin.required_checkouts.find((e) => e.repo_key === "biz1");
  assert.ok(biz);
  assert.equal(biz.role, "business");
  assert.equal(biz.repo_url, BIZ_URL);
  assert.equal(biz.next_command, `multica repo checkout ${BIZ_URL}`);
  assert.equal(fin.next_commands.includes(`multica repo checkout ${ROOT_URL} --ref agent/analyst/t1`), true);
  assert.equal(fin.next_commands.includes(`multica repo checkout ${BIZ_URL}`), true);
});


test("safeCheckoutRef / planRequiredCheckouts：非法 ref 不进入可粘贴命令（fail-closed invalid_ref）", () => {
  assert.equal(safeCheckoutRef("agent/analyst/t1"), "agent/analyst/t1");
  assert.equal(safeCheckoutRef("feat/123+fix"), "feat/123+fix");
  for (const bad of ["", "a b", "--upload-pack=x", "x;rm -rf /", "x$(id)", "x\ny", "x|y"]) {
    assert.equal(safeCheckoutRef(bad), null, JSON.stringify(bad));
  }
  const plan = planRequiredCheckouts({
    specs: [{ repo_key: "root", role: "root", repo_path: "winning_pro", checkout_path: join(tmpdir(), "nope-vplan-root"), ref: "x;rm -rf /" }],
    resources: [{ id: "res-root", resource_type: "github_repo", resource_ref: { url: ROOT_URL } }],
  });
  const e = plan.required_checkouts[0];
  assert.equal(e.ref, null);
  assert.equal(e.next_command, null);
  assert.equal(e.unresolved_reason, "invalid_ref");
  assert.deepEqual(plan.next_commands, []);
});
