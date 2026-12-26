/** 分析来源只保存 Git 指针；读取方始终固定 commit，不追随分支或本地工作树。 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { FailError, UnknownError } from "../../cli/errors.js";
import { TfsClient } from "../../tfs/client.js";

export interface AnalysisSource {
  repo_url: string;
  branch: string;
  commit: string;
  change_ref: string;
}

/**
 * 规范化分析来源仓库地址（返回字符串；TFS HTTP(S) 归一化为 href，SSH 原样保留）。
 * 接受两类形态：
 *  1. TFS Git HTTP(S)：无凭据、无查询参数、路径含 `_git/<repo>`（经 REST API 读工件）；
 *  2. SSH Git：`git@host:path/repo.git`（scp 形）或 `ssh://git@host/path/repo.git`
 *     —— 规格根仓可为 gitee 等非 TFS 托管，此时经 git 对象库读固定版本工件。
 * 地址不得含凭据，避免把认证信息写进 metadata 或日志。
 */
export function repositoryUrl(raw: unknown): string {
  try {
    if (typeof raw !== "string" || !raw || /[\s\\]/.test(raw)) throw new Error();
    // scp 形 SSH： [user@]host:path/repo.git（冒号后不得再跟 /，避免吞 Windows 盘符/URL）
    const scp = raw.match(/^([A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^/].*)$/);
    if (scp) {
      const path = scp[3];
      if (!path.endsWith(".git") || path.split("/").some((p) => !p)) throw new Error();
      return raw;
    }
    if (raw.startsWith("ssh://")) {
      const url = new URL(raw);
      if (url.password || url.search || url.hash) throw new Error();
      const segments = url.pathname.split("/").slice(1);
      if (!url.pathname.endsWith(".git") || segments.some((p) => !p)) throw new Error();
      return raw;
    }
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    url.pathname = url.pathname.replace(/\/+$/, "");
    const parts = url.pathname.split("/");
    if (parts.length < 5 || parts.at(-2) !== "_git" || parts.slice(1).some(p => !p || /[/\\?#%]/.test(decodeURIComponent(p)))) throw new Error();
    return url.href;
  } catch {
    // 不输出原始 URL，避免把意外携带的认证信息写进日志。
    throw new UnknownError("分析来源 repo_url 必须是无凭据的 TFS Git HTTP(S) 地址或 SSH Git 地址（如 git@host:path/repo.git）");
  }
}

/** TFS HTTP(S) `_git/<repo>` 形态判定；非 TFS（如 gitee SSH）返回 null，走 git 对象库读取。 */
export function tfsGitHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    url.pathname = url.pathname.replace(/\/+$/, "");
    const parts = url.pathname.split("/");
    if (parts.length < 5 || parts.at(-2) !== "_git") return null;
    return url;
  } catch {
    return null;
  }
}

export function parseAnalysisSource(raw: unknown, changeRef?: string): AnalysisSource {
  let value: unknown;
  try { value = typeof raw === "string" ? JSON.parse(raw) : raw; }
  catch { throw new UnknownError("analysis.source 不是合法 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnknownError("缺少有效 analysis.source，须重新提交分析审核");
  const s = value as Record<string, unknown>;
  const url = repositoryUrl(s.repo_url);
  if (typeof s.branch !== "string" || !s.branch.trim() || /[\s\x00-\x1f]/.test(s.branch) ||
      typeof s.commit !== "string" || !/^[0-9a-f]{40}$/.test(s.commit) ||
      typeof s.change_ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s.change_ref) ||
      (changeRef !== undefined && s.change_ref !== changeRef)) {
    throw new UnknownError("analysis.source 分支、完整 commit 或 Change 身份非法/不一致");
  }
  return { repo_url: url, branch: s.branch, commit: s.commit, change_ref: s.change_ref };
}

export function readAnalysisSource(md: Record<string, unknown>): AnalysisSource {
  if (typeof md["analysis.change_ref"] !== "string" || !md["analysis.change_ref"]) throw new UnknownError("缺少 analysis.change_ref");
  return parseAnalysisSource(md["analysis.source"], md["analysis.change_ref"] as string);
}

/** 分支名用于审计，仓库 + commit + Change 才是批准内容的身份。 */
export function sameAnalysisSource(a: AnalysisSource, b: AnalysisSource): boolean {
  return a.repo_url === b.repo_url && a.commit === b.commit && a.change_ref === b.change_ref;
}

export function analysisArtifactPath(source: AnalysisSource, file: string): string {
  if (!file || /[\\%?#\x00-\x1f]/.test(file) || file.split("/").some(p => !p || p === "." || p === "..")) {
    throw new FailError("--file 必须是当前 Change 内的相对文件路径，不得穿越目录");
  }
  return `/openspec/changes/${source.change_ref}/${file}`;
}

export interface AnalysisArtifact { source: AnalysisSource; path: string; object_id: string; content: string; sha256: string }

/**
 * 读取固定 commit 的工件。TFS HTTP(S) 来源走 REST API（原有路径，不经本地工作树）；
 * 非 TFS 来源（如 gitee SSH 规格根仓）改经 git 对象库读取——以 rootRepo 检出中
 * 该 commit 的入库 blob 为准（commit 已由 complete 推送/重放来源固定，对象内容与
 * 远端一致），同样不读取当前工作树文件。
 */
export async function readAnalysisArtifact(source: AnalysisSource, file: string, rootRepo?: string): Promise<AnalysisArtifact> {
  const path = analysisArtifactPath(source, file);
  const repo = tfsGitHttpUrl(source.repo_url);
  if (!repo) return readGitArtifact(source, path, rootRepo);
  let client: TfsClient;
  let configured: URL;
  try {
    client = new TfsClient();
    configured = new URL(client.config.serverUrl);
  } catch {
    throw new UnknownError("TFS 凭据或服务配置无效，无法读取规范");
  }
  const parts = repo.pathname.split("/");
  const collectionBase = parts.slice(0, -4).join("/");
  const configuredBase = configured.pathname.replace(/\/+$/, "").split("/").slice(0, -1).join("/");
  if (repo.origin !== configured.origin || collectionBase.toLowerCase() !== configuredBase.toLowerCase()) {
    throw new UnknownError("analysis.source 与配置的 TFS 服务不一致，拒绝发送凭据");
  }
  const url = new URL(repo.href);
  url.pathname = parts.slice(0, -2).join("/") + "/_apis/git/repositories/" + parts.at(-1) + "/items";
  for (const [key, value] of Object.entries({ path, includeContent: "true", "versionDescriptor.versionType": "commit", "versionDescriptor.version": source.commit, "api-version": "4.1" })) url.searchParams.set(key, value);
  let response;
  try { response = await client.rawRequest(url.href, "GET"); }
  catch { throw new UnknownError("TFS 规范读取失败（连接或超时），未回退本地文件"); }
  if (response.statusCode === 404) throw new FailError("指定 commit 下的规范文件不存在或不可见");
  if (response.statusCode !== 200) throw new UnknownError(`TFS 规范读取 HTTP ${response.statusCode}，未回退其他版本`);
  let item;
  try { item = JSON.parse(response.body); }
  catch { throw new UnknownError("TFS 规范响应不是合法 JSON"); }
  if (!item || typeof item !== "object" || Array.isArray(item) || item.commitId !== source.commit || item.path !== path || item.isFolder || typeof item.content !== "string" || !/^[0-9a-f]{40}$/.test(item.objectId)) {
    throw new UnknownError("TFS 规范响应的 commit、路径或正文不匹配");
  }
  return { source, path, object_id: item.objectId, content: item.content, sha256: createHash("sha256").update(item.content).digest("hex") };
}

/** 非 TFS 来源：从根仓检出的 git 对象库读固定 commit 的 blob（git 路径相对，无前导 /）。 */
function readGitArtifact(source: AnalysisSource, path: string, rootRepo?: string): AnalysisArtifact {
  if (!rootRepo) {
    throw new UnknownError("非 TFS Git 来源（如 gitee SSH）读取固定版本工件需要根仓检出路径");
  }
  const rel = path.replace(/^\//, "");
  const run = (args: string[]) => spawnSync("git", args, { cwd: rootRepo, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" });
  const tree = run(["ls-tree", source.commit, "--", rel]);
  const entry = tree.status === 0 ? tree.stdout.trim().split(/\r?\n/).find((l) => l.endsWith(`\t${rel}`)) : undefined;
  const objectId = entry?.split(/\s+/)[2];
  if (!objectId || entry!.split(/\s+/)[1] !== "blob") {
    throw new FailError("指定 commit 下的规范文件不存在或不可见");
  }
  const content = run(["cat-file", "-p", `${source.commit}:${rel}`]);
  if (content.status !== 0) throw new UnknownError("固定版本工件读取失败（git cat-file）");
  return { source, path, object_id: objectId, content: content.stdout,
           sha256: createHash("sha256").update(content.stdout).digest("hex") };
}

/** 只识别原生 checkbox 编号，不解释任务语义；重复编号不是可派发契约。 */
export function locateTaskRefs(text: string, refs: string[]): string[] {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(/^\s*- \[[ xX]\]\s+(\S+)/gm)) {
    const ref = match[1].replace(/\.$/, "");
    counts.set(ref, (counts.get(ref) ?? 0) + 1);
  }
  const duplicate = [...counts].filter(([, count]) => count > 1).map(([ref]) => ref);
  if (duplicate.length) throw new FailError(`tasks.md 原生任务编号重复: ${duplicate.join(", ")}`);
  return refs.filter(ref => !counts.has(ref));
}
