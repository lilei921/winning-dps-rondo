import { FailError, UnknownError } from "../../cli/errors.js";
import { assertTfsRepository, runAuthenticatedGit } from "../../clients/authenticated-git.js";
import { git } from "../../clients/git.js";
import { TfsClient } from "../../tfs/client.js";
import { verifiedRepo } from "../../tfs/api/commit-facts.js";
import { parseTfsPrWebUrl } from "../../tfs/api/pr.js";
import { ensurePrWorkItemLink } from "../../tfs/api/pr-link.js";
import { canonicalRepositoryIdentity } from "../delivery/evidence-repository.js";
import type { RegisteredPr, PrRecord } from "./facts.js";

type Candidate = Pick<PrRecord, "repo_key" | "repo_url" | "source_branch" | "target_branch" |
  "candidate_commit" | "title" | "description">;

/** Only advance an existing requirement PR after its new candidate passed validation. */
export async function updateActivePr(prior: RegisteredPr, next: Candidate, tfsId: number, path: string,
  authorize: () => Promise<void>, api = new TfsClient()) {
  const server = api.config.serverUrl;
  const location = parseTfsPrWebUrl(prior.pr_url, server);
  const parts = assertTfsRepository(next.repo_url, server).pathname.split("/").map(decodeURIComponent);
  if (!location || location.prId !== prior.pr_id ||
      location.project.toLowerCase() !== parts.at(-3)?.toLowerCase() ||
      location.repository.toLowerCase() !== parts.at(-1)?.toLowerCase() ||
      canonicalRepositoryIdentity(prior.repo_url) !== canonicalRepositoryIdentity(next.repo_url) ||
      prior.repo_key !== next.repo_key || prior.source_branch !== next.source_branch ||
      prior.target_branch !== next.target_branch) throw new FailError("已登记 PR 仓库、身份或分支不一致");

  const old = prior.candidate_commit, sha = next.candidate_commit;
  if (![old, sha].every(s => /^[0-9a-f]{40}$/.test(s)) || old === sha ||
      git(path, ["merge-base", "--is-ancestor", old, sha]).status !== 0)
    throw new FailError("追加提交必须从已登记 Candidate 快进");
  const repo = await verifiedRepo(api, location.project, location.repository);
  const url = server.replace(/\/+$/, "") + "/" + repo.projectId + "/_apis/git/repositories/" +
    repo.repoId + "/pullRequests/" + prior.pr_id + "?api-version=4.1";
  const ref = "refs/heads/" + next.source_branch;
  const readHead = () => {
    const result = runAuthenticatedGit(next.repo_url, ["ls-remote", next.repo_url, ref], path);
    if (result.status !== 0) throw new UnknownError("远端 Candidate 读取失败");
    const line = result.stdout.trim();
    if (line === sha + "\t" + ref) return sha;
    if (line === old + "\t" + ref) return old;
    throw new UnknownError("远端 Candidate 不等于预期旧提交或本次新提交");
  };
  const read = async () => {
    const res = await api.rawRequest(url, "GET");
    if (res.statusCode !== 200) throw new UnknownError("读取 PR 失败 HTTP " + res.statusCode);
    let pr;
    try { pr = JSON.parse(res.body); } catch { throw new UnknownError("PR 回读 JSON 非法"); }
    if (pr?.repository?.id !== repo.repoId || pr.pullRequestId !== prior.pr_id || pr.status !== "active" ||
        pr.sourceRefName !== ref || pr.targetRefName !== "refs/heads/" + next.target_branch)
      throw new FailError("TFS PR 已非 active 或身份、分支变化");
    const matches = (record: Candidate) => pr.title === record.title && pr.description === record.description;
    if (!matches(prior) && !matches(next)) throw new UnknownError("PR 标题或说明已被其他人修改，请先核实");
    return matches(next);
  };

  await ensurePrWorkItemLink(api, repo, prior.pr_id, tfsId, false);
  await authorize();
  await read();
  // A previous attempt can have pushed successfully but lost the response.
  if (readHead() === old) {
    try { runAuthenticatedGit(next.repo_url, ["push", next.repo_url, sha + ":" + ref], path); }
    catch (err) { if (!(err instanceof UnknownError)) throw err; }
    if (readHead() !== sha) throw new UnknownError("追加提交未回读确认，保留原登记");
  }
  if (!await read()) {
    try {
      await api.rawRequest(url, "PATCH", JSON.stringify({title:next.title, description:next.description}),
        {"Content-Type":"application/json"});
    } catch { /* Confirm the actual result after a lost response. */ }
    if (!await read()) throw new UnknownError("PR 说明更新未确认，请使用相同参数重试");
  }
  await ensurePrWorkItemLink(api, repo, prior.pr_id, tfsId, false);
  if (readHead() !== sha) throw new UnknownError("PR 更新期间远端 Candidate 变化");
}
