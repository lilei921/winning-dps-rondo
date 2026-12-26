import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

import { UnknownError } from "../cli/errors.js";
import {
  RootRepoError,
  absInputPath,
  repoBasenameFromUrl,
  rootRepoErrorFields,
} from "./runtime-paths.js";

test("absInputPath：相对路径按 cwd 绝对化、去空白、空值为空串", () => {
  assert.equal(absInputPath(""), "");
  assert.equal(absInputPath("   "), "");
  assert.equal(absInputPath(undefined), "");
  assert.equal(absInputPath("docs/../repo-registry.json"), resolve("repo-registry.json"));
  const absolute = resolve("C:/tmp/x/repo-registry.json");
  assert.equal(absInputPath(` ${absolute} `), absolute);
});

test("RootRepoError：结构化 code/next_command 且为 UnknownError（exit 3 语义不变）", () => {
  const err = new RootRepoError("missing_root_repo", "根仓未检出", "multica repo checkout url --ref ref");
  assert.ok(err instanceof UnknownError);
  assert.equal(err.code, "missing_root_repo");
  assert.equal(err.nextCommand, "multica repo checkout url --ref ref");
  assert.deepEqual(rootRepoErrorFields(err), {
    code: "missing_root_repo",
    next_command: "multica repo checkout url --ref ref",
  });
  const noNext = new RootRepoError("invalid_root_repo", "不是 Git 仓");
  assert.deepEqual(rootRepoErrorFields(noNext), { code: "invalid_root_repo" });
  assert.deepEqual(rootRepoErrorFields(new UnknownError("普通未知")), {});
  assert.deepEqual(rootRepoErrorFields(new Error("x")), {});
});

test("repoBasenameFromUrl：.git 后缀/百分号编码/scp 形态", () => {
  assert.equal(repoBasenameFromUrl("https://tfs.example.com/Proj/_git/winning-dps-df-dataintegration"), "winning-dps-df-dataintegration");
  assert.equal(repoBasenameFromUrl("https://tfs.example.com/Proj/_git/Repo.git"), "Repo");
  assert.equal(repoBasenameFromUrl("git@host:Proj/repo-name.git"), "repo-name");
  assert.equal(repoBasenameFromUrl("https://host/a/%E8%A7%84%E6%A0%BC%E6%A0%B9%E4%BB%93.git"), "规格根仓");
});
