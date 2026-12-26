import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deriveRepoSpecsFromEvidence, extractContractFiles } from "./finish.js";

const SHA_OLD = "a".repeat(40);
const SHA_HEAD = "b".repeat(40);
const SHA_OTHER = "c".repeat(40);

test("extractContractFiles：合法 sha256 files 映射原样返回", () => {
  const out = extractContractFiles({
    algorithm: "sha256",
    files: { "openspec/changes/x/proposal.md": "abc123", "tasks.md": "def456" },
  });
  assert.deepEqual(out, {
    algorithm: "sha256",
    files: { "openspec/changes/x/proposal.md": "abc123", "tasks.md": "def456" },
  });
});

test("extractContractFiles：PASS 但 data 缺失（非 verbose 丢投影场景）返回 null", () => {
  assert.equal(extractContractFiles(undefined), null);
  assert.equal(extractContractFiles(null), null);
  assert.equal(extractContractFiles("sha256"), null);
  assert.equal(extractContractFiles([]), null);
});

test("extractContractFiles：algorithm 非 sha256 / files 空或值非法返回 null", () => {
  assert.equal(extractContractFiles({ algorithm: "sha1", files: { a: "x" } }), null);
  assert.equal(extractContractFiles({ algorithm: "sha256", files: {} }), null);
  assert.equal(extractContractFiles({ algorithm: "sha256", files: [] }), null);
  assert.equal(extractContractFiles({ algorithm: "sha256" }), null);
  assert.equal(extractContractFiles({ algorithm: "sha256", files: { a: "" } }), null);
  assert.equal(extractContractFiles({ algorithm: "sha256", files: { a: 1 } }), null);
});

function derivationFixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "rondo-finish-derive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const descPath = join(dir, "pr-description-app.md");
  writeFileSync(descPath, "# PR\n\n正文\n", "utf8");
  const emptyDesc = join(dir, "empty.md");
  writeFileSync(emptyDesc, "", "utf8");
  return { dir, descPath, emptyDesc };
}

function baseInput(
  f: { dir: string; descPath: string },
  over: Partial<Parameters<typeof deriveRepoSpecsFromEvidence>[0]> = {},
): Parameters<typeof deriveRepoSpecsFromEvidence>[0] {
  return {
    evidence: {
      pr_preparation: { title: "feat: app 变更", description_ref: `file:${f.descPath}` },
      commits: [{ repo_path: "app", sha: SHA_HEAD, branch: "feat/9" }],
    },
    registry: { app: { repo_path: "app", default_target_branch: "dev" } },
    rootRepo: "C:\\work\\spec-root",
    openspecRoot: f.dir,
    issue: "MULT-9",
    changeRef: "c-9",
    resolveRemoteHead: () => ({ found: true, head: SHA_HEAD }),
    ...over,
  };
}

test("deriveRepoSpecsFromEvidence：单业务仓多 commit 时选远端 HEAD（非数组末位/时间戳），排除根仓 commit", (t) => {
  const f = derivationFixture(t);
  const seen: Array<{ checkout: string; branch: string }> = [];
  const input = baseInput(f, {
    evidence: {
      pr_preparation: { title: "feat: app 变更", description_ref: `file:${f.descPath}` },
      commits: [
        { repo_path: "C:\\work\\spec-root", sha: SHA_OTHER, branch: "master" },
        { repo_path: "app", sha: SHA_OLD, branch: "feat/9" },
        // 故意把 HEAD 放在数组中间且旧 commit 在后，证明不按数组顺序取"最新"
        { repo_path: "app", sha: SHA_HEAD, branch: "feat/9" },
        { repo_path: "app", sha: SHA_OTHER, branch: "feat/9" },
      ],
    },
    resolveRemoteHead: (checkout, branch) => {
      seen.push({ checkout, branch });
      return { found: true, head: SHA_HEAD };
    },
  });
  const out = deriveRepoSpecsFromEvidence(input);
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  assert.equal(out.specs.length, 1);
  assert.equal(out.specs[0].repo, "app");
  assert.equal(out.specs[0].candidate_commit, SHA_HEAD);
  assert.equal(out.specs[0].source_branch, "feat/9");
  assert.equal(out.specs[0].target_branch, "dev");
  assert.equal(out.specs[0].title, "feat: app 变更");
  assert.equal(out.specs[0].description, f.descPath);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].checkout, join("C:\\work", "app"));
  assert.equal(seen[0].branch, "feat/9");
});

test("deriveRepoSpecsFromEvidence：单 commit 且远端 HEAD 一致 → 派生成功", (t) => {
  const f = derivationFixture(t);
  const out = deriveRepoSpecsFromEvidence(baseInput(f));
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  assert.equal(out.specs[0].candidate_commit, SHA_HEAD);
});

test("deriveRepoSpecsFromEvidence：远端 HEAD 不在 evidence.commits[] → fail-closed（不猜最新）", (t) => {
  const f = derivationFixture(t);
  const out = deriveRepoSpecsFromEvidence(baseInput(f, {
    evidence: {
      pr_preparation: { title: "t", description_ref: `file:${f.descPath}` },
      commits: [{ repo_path: "app", sha: SHA_OLD, branch: "feat/9" }],
    },
    resolveRemoteHead: () => ({ found: true, head: SHA_HEAD }),
  }));
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, "evidence_remote_head_not_in_commits");
  assert.match(out.reason, /HEAD/);
  assert.match(out.reason, /--repos-file/);
});

test("deriveRepoSpecsFromEvidence：远端分支不存在 → fail-closed；查询失败 → UNKNOWN 标记", (t) => {
  const f = derivationFixture(t);
  const notFound = deriveRepoSpecsFromEvidence(baseInput(f, {
    resolveRemoteHead: () => ({ found: false, head: null }),
  }));
  assert.equal(notFound.ok, false);
  if (!notFound.ok) {
    assert.equal(notFound.code, "evidence_source_branch_not_found");
    assert.equal(notFound.unknown, undefined);
  }

  const unavailable = deriveRepoSpecsFromEvidence(baseInput(f, {
    resolveRemoteHead: () => { throw new Error("network down"); },
  }));
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) {
    assert.equal(unavailable.code, "evidence_remote_head_unavailable");
    assert.equal(unavailable.unknown, true);
    assert.match(unavailable.reason, /network down/);
  }
});

test("deriveRepoSpecsFromEvidence：同仓多 branch / 多业务仓 / 仅根仓 → 歧义 fail-closed", (t) => {
  const f = derivationFixture(t);
  let called = 0;
  const multiBranch = deriveRepoSpecsFromEvidence(baseInput(f, {
    evidence: {
      pr_preparation: { title: "t", description_ref: `file:${f.descPath}` },
      commits: [
        { repo_path: "app", sha: SHA_OLD, branch: "feat/9" },
        { repo_path: "app", sha: SHA_HEAD, branch: "feat/10" },
      ],
    },
    resolveRemoteHead: () => { called += 1; return { found: true, head: SHA_HEAD }; },
  }));
  assert.equal(multiBranch.ok, false);
  if (!multiBranch.ok) {
    assert.equal(multiBranch.code, "evidence_branches_ambiguous");
    assert.equal(multiBranch.unknown, undefined);
  }
  assert.equal(called, 0, "分支歧义时不得查询远端");

  const multiRepo = deriveRepoSpecsFromEvidence(baseInput(f, {
    registry: { app: { repo_path: "app" }, web: { repo_path: "web" } },
    evidence: {
      pr_preparation: { title: "t", description_ref: `file:${f.descPath}` },
      commits: [
        { repo_path: "app", sha: SHA_HEAD, branch: "feat/9" },
        { repo_path: "web", sha: SHA_OTHER, branch: "feat/9" },
      ],
    },
  }));
  assert.equal(multiRepo.ok, false);
  if (!multiRepo.ok) assert.equal(multiRepo.code, "evidence_repos_ambiguous");

  const rootOnly = deriveRepoSpecsFromEvidence(baseInput(f, {
    evidence: {
      pr_preparation: { title: "t", description_ref: `file:${f.descPath}` },
      commits: [{ repo_path: "C:\\work\\spec-root", sha: SHA_HEAD, branch: "master" }],
    },
  }));
  assert.equal(rootOnly.ok, false);
  if (!rootOnly.ok) assert.equal(rootOnly.code, "evidence_no_business_commit");
});

test("deriveRepoSpecsFromEvidence：未登记仓 / 缺 title / 缺 description / 空描述 / required=false 均 fail-closed", (t) => {
  const f = derivationFixture(t);
  const cases: Array<[Parameters<typeof deriveRepoSpecsFromEvidence>[0], string]> = [
    [baseInput(f, {
      evidence: {
        pr_preparation: { title: "t", description_ref: `file:${f.descPath}` },
        commits: [{ repo_path: "other", sha: SHA_HEAD, branch: "feat/9" }],
      },
    }), "evidence_commit_unknown_repo"],
    [baseInput(f, {
      evidence: {
        pr_preparation: { title: "  ", description_ref: `file:${f.descPath}` },
        commits: [{ repo_path: "app", sha: SHA_HEAD, branch: "feat/9" }],
      },
    }), "evidence_pr_title_missing"],
    [baseInput(f, {
      evidence: {
        pr_preparation: { title: "t" },
        commits: [{ repo_path: "app", sha: SHA_HEAD, branch: "feat/9" }],
      },
    }), "evidence_pr_description_missing"],
    [baseInput(f, {
      evidence: {
        pr_preparation: { title: "t", description_ref: `file:${f.emptyDesc}` },
        commits: [{ repo_path: "app", sha: SHA_HEAD, branch: "feat/9" }],
      },
    }), "description_file_empty"],
    [baseInput(f, {
      evidence: {
        pr_preparation: { required: false, title: "t", description_ref: `file:${f.descPath}` },
        commits: [{ repo_path: "app", sha: SHA_HEAD, branch: "feat/9" }],
      },
    }), "evidence_pr_not_required"],
  ];
  for (const [input, code] of cases) {
    const out = deriveRepoSpecsFromEvidence(input);
    assert.equal(out.ok, false, `expected fail ${code}`);
    if (!out.ok) {
      assert.equal(out.code, code);
      assert.match(out.reason, /--repos-file|--repos/, `${code} reason 应含文件模式提示`);
    }
  }
});

test("deriveRepoSpecsFromEvidence：SHA 非 40 位 / branch 缺失 / commits 为空 → fail-closed", (t) => {
  const f = derivationFixture(t);
  const shortSha = deriveRepoSpecsFromEvidence(baseInput(f, {
    evidence: {
      pr_preparation: { title: "t", description_ref: `file:${f.descPath}` },
      commits: [{ repo_path: "app", sha: "abc123", branch: "feat/9" }],
    },
  }));
  assert.equal(shortSha.ok, false);
  if (!shortSha.ok) assert.equal(shortSha.code, "evidence_commit_sha_invalid");

  const noBranch = deriveRepoSpecsFromEvidence(baseInput(f, {
    evidence: {
      pr_preparation: { title: "t", description_ref: `file:${f.descPath}` },
      commits: [{ repo_path: "app", sha: SHA_HEAD }],
    },
  }));
  assert.equal(noBranch.ok, false);
  if (!noBranch.ok) assert.equal(noBranch.code, "evidence_commit_branch_missing");

  const noCommits = deriveRepoSpecsFromEvidence(baseInput(f, {
    evidence: { pr_preparation: { title: "t", description_ref: `file:${f.descPath}` }, commits: [] },
  }));
  assert.equal(noCommits.ok, false);
  if (!noCommits.ok) assert.equal(noCommits.code, "evidence_commits_missing");
});
