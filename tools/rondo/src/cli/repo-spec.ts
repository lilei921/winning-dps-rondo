/**
 * cli/repo-spec.ts — 复合命令的逐仓登记入参（--repos / --repos-file）。
 *
 * `--repos` 接受内联 JSON 数组或 JSON 文件路径，`--repos-file` 只接受 JSON 文件路径，条目形如：
 *   { "repo": "<repo_key>", "candidate_commit": "<40位SHA>", "title": "<PR 标题>",
 *     "source_branch": "…", "target_branch": "…", "description": "<md 路径>" }
 *
 * title 语义只能由 Engineer 提供（红线：复合命令不生成/改写 title）；
 * candidate_commit 必须是 40 位完整 SHA（pr_prep 物化校验锚点）。
 */

import { existsSync, readFileSync } from "node:fs";

export interface RepoPrepSpec {
  repo: string;
  candidate_commit: string;
  title: string;
  source_branch?: string;
  target_branch?: string;
  description?: string;
}

/** 输入错误的统一可操作提示（P2-2：不改校验语义，只补提示）。 */
export const REPO_SPEC_FILE_HINT =
  "长 JSON / 含 Windows 路径或反斜杠时改用 --repos-file <path>（文件模式避免 shell 转义）；candidate_commit 勿手改，取实际提交 SHA。";

function failWithHint(message: string): never {
  throw new Error(`${message}（提示：${REPO_SPEC_FILE_HINT}）`);
}

function validateSpecs(data: unknown): RepoPrepSpec[] {
  if (!Array.isArray(data)) failWithHint("仓登记必须是 JSON 数组");
  const out: RepoPrepSpec[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      failWithHint("仓登记条目必须是对象");
    }
    const entry = item as Partial<RepoPrepSpec>;
    if (typeof entry.repo !== "string" || !entry.repo.trim()) {
      failWithHint("仓登记条目缺少 repo");
    }
    if (typeof entry.candidate_commit !== "string" || !/^[0-9a-f]{40}$/i.test(entry.candidate_commit)) {
      failWithHint(`仓登记[${entry.repo}] candidate_commit 必须是 40 位完整 SHA`);
    }
    if (typeof entry.title !== "string" || !entry.title.trim()) {
      failWithHint(`仓登记[${entry.repo}] 缺少 title（title 语义只能由 Engineer 提供）`);
    }
    const key = entry.repo.trim();
    if (seen.has(key)) failWithHint(`仓登记含重复 repo: ${key}`);
    seen.add(key);
    out.push({
      repo: key,
      candidate_commit: entry.candidate_commit,
      title: entry.title,
      source_branch: typeof entry.source_branch === "string" ? entry.source_branch : undefined,
      target_branch: typeof entry.target_branch === "string" ? entry.target_branch : undefined,
      description: typeof entry.description === "string" ? entry.description : undefined,
    });
  }
  return out;
}

/** 读取并校验 JSON 文件（--repos-file 只走文件模式；文件缺失/非法 JSON/条目非法分别报错）。 */
export function parseRepoSpecsFile(path: string): RepoPrepSpec[] {
  const p = path.trim();
  if (!p) failWithHint("--repos-file 需要 JSON 文件路径");
  if (!existsSync(p)) failWithHint(`--repos-file 指定的文件不存在: ${p}`);
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(p, "utf8"));
  } catch (exc) {
    failWithHint(`--repos-file JSON 解析失败: ${exc instanceof Error ? exc.message : String(exc)}`);
  }
  return validateSpecs(data);
}

export function parseRepoSpecs(raw: string): RepoPrepSpec[] {
  const text = raw.trim();
  if (!text) failWithHint("--repos 为空");
  let data: unknown;
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      data = JSON.parse(text);
    } catch (exc) {
      failWithHint(`--repos JSON 解析失败: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
  } else {
    if (!existsSync(text)) failWithHint(`--repos 文件不存在: ${text}`);
    try {
      data = JSON.parse(readFileSync(text, "utf8"));
    } catch (exc) {
      failWithHint(`--repos JSON 文件解析失败: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
  }
  return validateSpecs(data);
}
