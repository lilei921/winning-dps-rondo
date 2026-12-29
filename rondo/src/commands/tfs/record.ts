/** Human-triggered TFS requirement registration and delivery record; never invokes or changes Finalize. */
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { isDeepStrictEqual } from "node:util";
import { FailError, UnknownError } from "../../cli/errors.js";
import { markLeafExecuted } from "../../cli/output.js";
import { resolveIssueRef } from "../../clients/native-checkout.js";
import { MulticaClient, requireIssueMetadata, type IssueRecord } from "../../clients/multica.js";
import { resolveMulticaRuntime } from "../../clients/runtime-context.js";
import { TfsClient } from "../../tfs/client.js";
import { cmdQuery } from "../../tfs/api/query.js";
import { cmdPrGet, parseTfsPrWebUrl } from "../../tfs/api/pr.js";
import { updateRequirementAnalysis, ANALYSIS_FIELD, toHtml, cmdWorkItemCreate, cmdWorkItemSetState, cmdWorkItemLinkCommits, WorkItemCreateRejected, normalizeCreateFields, type CreateFields } from "../../tfs/api/workitem.js";
import { verifiedRepo, prChangedCommits, verifiedChangedCommit, commitTaskOwners, hasExactArtifactLink, type VerifiedRepo } from "../../tfs/api/commit-facts.js";
import { parseCommitArtifact, commitKey } from "../../tfs/api/commit-identity.js";
import { registeredPrs } from "../pr/facts.js";
import { validateRequirementTaskPlan, ensurePlannedDeliveryTasks, findExistingPlannedTasks, type RequirementTaskPlan } from "./requirement-tasks.js";
import { RECORD_PLAN, recordIdentity, recordIdentities } from "./record-identity.js";
import { REQUIREMENT_TAGS, TASK_TAGS, deliveryFields, ensureDeliveryTags } from "./delivery-tags.js";

interface WorkItem {
  id: number; rev?: number; type?: string | null; title?: string | null; project?: string | null;
  parentId?: number | null; state?: string | null; url?: string;
  originalEstimate?: number | null; remainingWork?: number | null; completedWork?: number | null;
  fields?: Record<string, unknown>; childIds?: number[]; artifactLinks?: string[];
}
interface RecordPlan extends RequirementTaskPlan {
  type: "需求"; title: string; description?: string;
  project: string; pr_urls: string[]; commit_urls: string[];
  fields?: CreateFields; task_fields?: CreateFields;
}
interface Available { repo_key: string; sha: string; repo: VerifiedRepo; message: string; changed_paths: string[] }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new FailError("补录计划必须是对象");
  return value as Record<string, unknown>;
}
function str(value: unknown, name: string, max = 255): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new FailError(name + " 缺失或过长");
  return value.trim();
}
export function assertRecordIssue(issue: IssueRecord, requirement = false): void {
  const md = requireIssueMetadata(issue);
  if (requirement) {
    if (!["backlog","todo","in_progress","analysis_review","blocked","in_review","done"].includes(issue.status ?? "")) {
      throw new FailError("当前 Issue 状态不支持需求登记");
    }
  } else if (issue.status !== "in_review" && issue.status !== "done") throw new FailError("仅补录待审核或已完成的独立 Issue（in_review/done）");
  if (md.source === "tfs" || md["finalize.pending"] || md["delivery.tfs_written"]) throw new FailError("正式 TFS 交付由现有流程负责，不进行事后补录");
  if (md.source !== undefined && md.source !== "issue") throw new FailError("Issue source 不属于已确认的直接 Issue 来源，不自动覆盖");
  if (md["tfs.type"] !== undefined && md["tfs.type"] !== "需求") throw new FailError("仅支持 TFS 需求补录");
  if (md["tfs.id"] && !md[RECORD_PLAN]) throw new FailError("Issue 已关联其他 TFS 工作项，不自动认领或覆盖");
}
function recordFields(p: Record<string, unknown>, project: string, existing?: WorkItem): Omit<RecordPlan, "tasks" | "pr_urls" | "commit_urls"> {
  if (p.type !== undefined && p.type !== "需求") throw new FailError("仅支持 TFS 需求补录，type 必须为需求");
  if (p.project !== undefined && p.project !== project) throw new FailError("补录项目必须与 TFS_PROJECT 一致");
  const title = str(existing ? existing.title : p.title, "title");
  if (/[\r\n]/.test(title)) throw new FailError("标题不得换行");
  const task_fields = normalizeCreateFields(p.task_fields);
  const common = {type:"需求" as const, title, project, ...(task_fields && {task_fields})};
  const fields = normalizeCreateFields(p.fields);
  if (existing) {
    const support = fieldValue(existing.fields, requirementTypeField) === "支持单";
    if (fieldValue(fields, requirementTypeField) === "支持单" && !support) throw new FailError("已有需求未登记为支持单");
    return {...common, ...(support && {fields:{[requirementTypeField]:"支持单"}})};
  }
  return {...common, description:str(p.description, "description", 20000), ...(fields && {fields})};
}
const requirementTypeField = "Microsoft.VSTS.CMMI.RequirementType";
const disciplineField = "Microsoft.VSTS.Common.Discipline";
function fieldValue(fields: Record<string, unknown> | undefined, key: string): unknown {
  return Object.entries(fields ?? {}).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1];
}
// Only the exact empty TFS template from validation/workitem/221943.json is safe to replace.
const emptyAnalysis = "<b>一 需求描述</b><br>背景描述[概述背景及需要解决的问题或目的]：<br><br><b>二 需求分析</b><br>1修改版本：<br>2模块[DLL、函数]：<br>3功能分析<br>功能描述[按模块详细描述改造功能点]:<br>";

async function supplementAnalysis(api: TfsClient, parent: WorkItem, html: string, project: string): Promise<WorkItem> {
  const current = fieldValue(parent.fields, ANALYSIS_FIELD);
  if (!["已建议","活动","已分析"].includes(parent.state ?? "")) throw new FailError("当前需求状态不允许补充方案");
  if (current != null && String(current).trim() && current !== emptyAnalysis) throw new FailError("已有不同需求分析，不自动覆盖");
  if (!parent.rev || !Number.isSafeInteger(parent.rev)) throw new UnknownError("需求版本未确认");
  await updateRequirementAnalysis(api, parent.id, parent.rev, html);
  const after = await byId(parent.id, project);
  if (after.state !== parent.state) throw new UnknownError("补充方案期间需求状态变化：" + parent.id);
  return after;
}

function isSupportRecord(plan: Pick<RecordPlan, "fields" | "task_fields">): boolean {
  const support = fieldValue(plan.fields, requirementTypeField) === "支持单";
  const discipline = fieldValue(plan.task_fields, disciplineField) === "环境搭建/现场支持";
  if (support !== discipline) throw new FailError("现场支持业务分类不一致：需求类型与任务专业必须同时匹配");
  return support;
}
function assertSupportField(item: WorkItem, field: string, expected: string): void {
  if (fieldValue(item.fields, field) !== expected) throw new UnknownError("现场支持业务分类未回读确认: " + item.id + " / " + field);
}
function assertSupportDelivery(support: boolean, prUrls: string[], commitUrls: string[]): void {
  if (support && (prUrls.length || commitUrls.length)) throw new FailError("现场支持补录不得包含 PR 或 Commit 交付成果");
}
function assertSupportTask(task: WorkItem): void {
  assertSupportField(task, disciplineField, "环境搭建/现场支持");
  if (!Array.isArray(task.artifactLinks)) throw new UnknownError("任务 Commit 关联未确认: " + task.id);
  if (task.artifactLinks.length) throw new FailError("任务含计划外 Commit: " + task.id);
}
function completeRecordPlan(p: Record<string, unknown>, fields: ReturnType<typeof recordFields>, available: Available[], knownUrls: string[], directUrls: string[], support: boolean): RecordPlan {
  const tasks = validateRequirementTaskPlan(p, null, available, support ? "none" : "required").tasks;
  if (tasks.some(t => fields.title.length + 3 + t.summary.length > 255)) throw new FailError("父项与任务拼接标题超过 255 字符");
  return {...fields, pr_urls: knownUrls, commit_urls: directUrls, tasks};
}
export function normalizeRecordPlan(value: unknown, project: string, available: Available[], knownUrls: string[], directUrls: string[] = []): RecordPlan {
  const p=object(value);
  const fields = recordFields(p,project);
  const support = isSupportRecord(fields);
  if (support) assertSupportDelivery(support,readUrls(p,knownUrls),[...readDirectUrls(p.commit_urls),...directUrls]);
  return completeRecordPlan(p,fields,available,knownUrls,directUrls,support);
}
async function query(wiql: string, project: string): Promise<WorkItem[]> {
  const rows = await cmdQuery({wiql, project});
  if (!Array.isArray(rows) || rows.some(w => !Number.isSafeInteger(w?.id) || w.id <= 0)) throw new UnknownError("TFS 查询结果身份不可确认");
  return rows as WorkItem[];
}
async function byId(id: number, project: string): Promise<WorkItem> {
  const found = await query("SELECT [System.Id] FROM WorkItems WHERE [System.Id] = " + id, project);
  if (found.length !== 1 || found[0].id !== id) throw new UnknownError("TFS 工作项身份不可确认: " + id);
  return found[0];
}
async function findParent(identity: string, project: string): Promise<WorkItem | undefined> {
  const rows = await query("SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] NOT IN ('任务','Task') AND [System.Description] CONTAINS '" + identity + "'", project);
  const hits = rows.filter(w => recordIdentities(w.fields).includes(identity));
  if (hits.length > 1) throw new FailError("补录父工作项身份重复");
  if (rows.length !== hits.length) throw new UnknownError("补录描述身份查询出现非精确匹配");
  const parent = hits[0];
  if (parent && (parent.project !== project || parent.parentId !== null || parent.type !== "需求")) throw new FailError("已有补录父项类型、项目或层级冲突");
  return parent;
}
function assertParent(parent: WorkItem, plan: ReturnType<typeof recordFields>, identity: string, linked: boolean): void {
  if (parent.type !== plan.type || parent.title !== plan.title || parent.project !== plan.project ||
      parent.parentId !== null || (!linked && !recordIdentities(parent.fields).includes(identity))) throw new FailError("已有补录父项与已登记计划冲突");
}

function readPlan(raw?: string): unknown {
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { throw new UnknownError("已登记补录计划不可读"); }
}
function readUrls(p: Record<string, unknown>, registered: string[]): string[] {
  const urls = p.pr_urls ?? [];
  if (!Array.isArray(urls) || urls.length > 20 || urls.some(u => typeof u !== "string" || !u.trim())) throw new FailError("pr_urls 必须为 PR URL 数组");
  return [...new Set([...registered, ...urls as string[]])].sort();
}
function readDirectUrls(value: unknown): string[] {
  const urls = value ?? [];
  if (!Array.isArray(urls) || urls.length > 50 || urls.some(u=>typeof u!=="string" || !u.trim())) throw new FailError("commit_urls 必须为 Commit URL 数组");
  return [...new Set(urls as string[])].sort();
}
export function parseDirectCommitUrl(value:string, collection:string) {
  try {
    const url=new URL(value);
    const match=url.pathname.match(/\/commit\/([0-9a-f]{40})\/?$/i);
    if (!match) return null;
    url.pathname=url.pathname.slice(0,match.index)+"/pullrequest/1";
    const loc=parseTfsPrWebUrl(url.href,collection);
    return loc ? {project:loc.project,repository:loc.repository,sha:match[1].toLowerCase()} : null;
  } catch { return null; }
}
async function inspectCommits(api: TfsClient, urls: string[], directUrls: string[]): Promise<Available[]> {
  const out: Available[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    const loc = parseTfsPrWebUrl(url, api.config.serverUrl);
    if (!loc) throw new FailError("PR 不属于当前 TFS Collection: " + url);
    const repo = await verifiedRepo(api, loc.project, loc.repository);
    const pr = await cmdPrGet({repo: repo.repoId, project: repo.project, id: loc.prId}) as {id?: number; status?: string};
    if (pr.id !== loc.prId || pr.status !== "completed") throw new FailError("PR 尚未确认完成: " + url);
    for (const c of await prChangedCommits(api, repo, loc.prId)) {
      const key = commitKey({...repo, sha:c.sha});
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({repo_key:repo.repo, repo, ...c});
    }
  }
  for (const url of directUrls) {
    const loc=parseDirectCommitUrl(url,api.config.serverUrl);
    if (!loc) throw new FailError("Commit 不属于当前 TFS Collection 或非完整 SHA: "+url);
    const repo=await verifiedRepo(api,loc.project,loc.repository);
    const key=commitKey({...repo,sha:loc.sha});
    if (seen.has(key)) continue;
    const c=await verifiedChangedCommit(api,repo,loc.sha);
    seen.add(key);
    out.push({repo_key:repo.repo,repo,...c});
  }
  // repo_key must name exactly one real repository within this plan.
  const names = new Map<string,string>();
  for (const c of out) {
    const id = c.repo.projectId + "/" + c.repo.repoId;
    if (names.has(c.repo_key) && names.get(c.repo_key) !== id) throw new FailError("PR 仓库名称冲突");
    names.set(c.repo_key,id);
  }
  return out;
}
/** Read the current PAT account from TFS; do not infer or validate personnel mappings. */
async function currentPatAccount(api: TfsClient): Promise<string> {
  const res = await api.rawRequest(api.config.serverUrl + "/_apis/connectionData", "GET");
  if (res.statusCode !== 200) throw new UnknownError("无法读取当前 TFS PAT 账号: HTTP " + res.statusCode);
  const user = JSON.parse(res.body).authenticatedUser;
  const accountOf = (identity: any): string | undefined => {
    if (typeof identity?.uniqueName === "string" && identity.uniqueName.trim()) return identity.uniqueName;
    const account = identity?.properties?.Account?.$value;
    const domain = identity?.properties?.Domain?.$value;
    if (typeof account === "string" && account.trim()) {
      if (account.includes("\\") || account.includes("@")) return account;
      if (typeof domain === "string" && domain.trim()) return domain + "\\" + account;
    }
    return undefined;
  };
  const account = accountOf(user);
  if (account) return account;
  if (typeof user?.id === "string" && user.id) {
    const url = api.config.serverUrl + "/_apis/identities?identityIds=" + encodeURIComponent(user.id) + "&api-version=4.1";
    const detail = await api.rawRequest(url, "GET");
    if (detail.statusCode === 200) {
      const resolved = accountOf(JSON.parse(detail.body).value?.[0]);
      if (resolved) return resolved;
    }
  }
  throw new UnknownError("TFS 未返回当前 PAT 对应的账号，无法指派");
}

export async function executeRecord(issueRef: string, inspect: boolean, input?: unknown, extraUrls?: string[], extraCommits?: string[], requestedMode?: string) {
  const runtime = resolveMulticaRuntime(), multica = new MulticaClient(runtime), api = new TfsClient();
  const project = api.config.project;
  if (!project) throw new FailError("缺少 TFS_PROJECT");
  const issue = multica.getIssue(issueRef);
  requireIssueMetadata(issue);
  const md = issue.metadata!;
  const stored = readPlan(md[RECORD_PLAN]);
  const saved = stored ? object(stored) : undefined;
  const savedPlan = saved ? Object.fromEntries(Object.entries(saved).filter(([k])=>k!=="pending_create" && k!=="assigned_to")) : undefined;
  const submitted = input === undefined ? savedPlan : input;
  if (!inspect && submitted === undefined) throw new FailError("首次登记或补录需要 --plan <path>");
  const request = inspect ? undefined : object(submitted);
  const savedMode = saved && (saved.mode ?? "delivery");
  const recovering = !inspect && input === undefined;
  if (recovering && !requestedMode) throw new FailError("恢复须指定 --mode requirement 或 --mode delivery");
  if (input !== undefined && requestedMode !== undefined) throw new FailError("提交计划时请在计划内指定 mode");
  const defaultInspectMode = savedMode ?? (["in_review","done"].includes(issue.status ?? "") ? "delivery" : "requirement");
  const mode = requestedMode ?? (inspect ? defaultInspectMode : request?.mode);
  if (mode !== undefined && mode !== "requirement" && mode !== "delivery") throw new FailError("mode 仅支持 requirement 或 delivery");
  if (recovering && mode !== savedMode) throw new FailError("恢复模式与已登记计划不一致");
  if (mode === "requirement" && savedMode === "delivery") throw new FailError("已有成果补录计划，不切换为需求登记");
  const requirement = mode === "requirement";
  assertRecordIssue(issue, requirement);
  if (saved && saved.type !== "需求") throw new FailError("已登记计划不是需求补录，不自动修改");
  let pending = saved?.pending_create as number | undefined;
  if (pending !== undefined && (!Number.isSafeInteger(pending) || pending < 0 ||
      (saved?.mode === "requirement" ? pending !== 0 : !Array.isArray(saved?.tasks) || pending > saved.tasks.length))) {
    throw new UnknownError("补录创建恢复标记非法");
  }
  if (request?.type !== undefined && request.type !== "需求") throw new FailError("仅支持 TFS 需求补录");
  const tag = recordIdentity(runtime.multica_server_url!, runtime.workspace_id!, issue.id);
  const linkedId = md["tfs.id"];
  if (linkedId && (!/^\d+$/.test(linkedId) || !Number.isSafeInteger(Number(linkedId)) || Number(linkedId) <= 0)) throw new FailError("Issue TFS 关联 ID 非法");
  const linked = Boolean(linkedId && md.source === "issue" && saved);
  if (linkedId && !linked) throw new FailError("Issue TFS 关联未确认独立来源");
  let parent = linkedId ? await byId(Number(linkedId), project) : await findParent(tag, project);
  if (parent && (parent.project !== project || parent.parentId !== null || parent.type !== "需求" || (!linked && !recordIdentities(parent.fields).includes(tag)))) throw new FailError("Issue TFS 关联与补录父项冲突");
  const registeredParent = saved?.mode === "requirement" && saved.parent_id !== undefined;
  if (saved?.mode === "requirement" && (saved.project !== project ||
      (registeredParent && (!linked || pending !== undefined || saved.parent_id !== parent?.id ||
        md["tfs.url"] !== parent?.url || md["tfs.type"] !== "需求")))) {
    throw new FailError("已登记需求与当前 TFS 关联不一致");
  }
  const fixed = Boolean(savedPlan && !registeredParent && (parent || pending !== undefined || linkedId));
  const inspection = async (pr_urls: string[] = [], commit_urls: string[] = [], available: Available[] = []) => ({
    result:"PASS", issue, issue_status:issue.status, comments:multica.listComments(issue.id), project,
    parent:parent ?? null, saved_plan:savedPlan ?? null, pending_create:pending ?? null, pr_urls, commit_urls,
    commits:await Promise.all(available.map(async c => ({...c, owners:await commitTaskOwners(api,c.repo,c.sha)}))),
  });
  if (inspect && requirement) {
    if (extraUrls?.length || extraCommits?.length) throw new FailError("需求登记不接受 PR 或 Commit");
    return inspection();
  }
  if (!inspect && parent && !saved) throw new FailError("发现补录父项但本 Issue 无已登记计划，需人工核对");
  if (!inspect && !parent && pending !== undefined) throw new UnknownError("存在未确认创建请求，未查到父项；人工核实前禁止再次创建");
  let checkPr = false;
  const assertFresh = () => {
    const latest = multica.getIssue(issue.id);
    assertRecordIssue(latest, requirement);
    if (latest.id !== issue.id || latest.metadata?.source !== md.source || (checkPr && latest.metadata?.pr !== md.pr) ||
        (latest.metadata?.[RECORD_PLAN] ?? "") !== (md[RECORD_PLAN] ?? "") ||
        ["tfs.id","tfs.type","tfs.url"].some(key=>latest.metadata?.[key] !== md[key])) throw new UnknownError("补录期间 Issue 身份或关联变化");
    return latest;
  };
  const savePlan = (plan: object, next?: number) => {
    assertFresh();
    const value=JSON.stringify({...plan,...(next === undefined ? {} : {pending_create:next})});
    if (md[RECORD_PLAN] !== value) { multica.setMetadata(issue.id,RECORD_PLAN,value); md[RECORD_PLAN]=value; }
    pending=next;
    assertFresh();
  };
  const parentBody = (description: string, urls: string[] = []) =>
    [description, "Multica Issue: " + (issue.identifier ?? issueRef), "Multica Issue ID: " + issue.id, tag, ...urls].join("\n\n");
  // Both paths persist the same identity before POST and confirm the entire association before clearing pending.
  const ensureParent = async (plan: ReturnType<typeof recordFields>, assignedTo?: string, urls: string[] = [], support = false) => {
    if (!parent) {
      if (!plan.description) throw new FailError("创建需求必须提供 description");
      const dir = mkdtempSync(join(tmpdir(),"rondo-record-"));
      try {
        const file = join(dir,"parent.md");
        writeFileSync(file,parentBody(plan.description,urls),"utf8");
        savePlan(plan,0);
        let created: {id?:number};
        try { created = await cmdWorkItemCreate({type:plan.type,title:plan.title,project,descriptionFile:file,assignedTo,autoFillDates:!requirement,fields:deliveryFields(plan.fields, REQUIREMENT_TAGS)}) as {id?:number}; }
        catch(error) { if (error instanceof WorkItemCreateRejected || error instanceof FailError) savePlan(plan); throw error; }
        if (!Number.isSafeInteger(created.id) || created.id! <= 0) throw new UnknownError("父项创建响应未返回有效 ID");
        parent = await byId(created.id!,project);
      } finally { rmSync(dir,{recursive:true,force:true}); }
    }
    assertParent(parent,plan,tag,linked);
    if (support) assertSupportField(parent, requirementTypeField, "支持单");
    // Register the confirmed origin and relationship; never change the delivery flags.
    const association={source:"issue","tfs.id":String(parent.id),"tfs.type":plan.type,"tfs.url":parent.url ?? ""};
    for (const [key,value] of Object.entries(association)) {
      if (!value) throw new UnknownError("TFS 父项缺少 URL");
      if (md[key] && md[key] !== value) throw new FailError("Issue TFS 关联字段冲突: "+key);
    }
    for (const [key,value] of Object.entries(association)) {
      assertFresh();
      if (md[key] !== value) { multica.setMetadata(issue.id,key,value); md[key] = value; }
    }
    assertFresh();
    return parent;
  };

  if (requirement && request) {
    if (input !== undefined && Object.keys(request).some(k => !["mode","title","description","fields","type","project"].includes(k))) {
      throw new FailError("需求登记仅接受需求字段，不接受任务、工时、PR 或 Commit");
    }
    const plan = registeredParent ? undefined : {mode:"requirement", ...recordFields(request,project)};
    const fields = plan ? plan.fields : normalizeCreateFields(request.fields);
    const analysis = fieldValue(fields, ANALYSIS_FIELD);
    if (analysis !== undefined && (typeof analysis !== "string" || !analysis.trim())) throw new FailError("需求分析须为非空 HTML");
    if (plan) {
      if (fixed && !isDeepStrictEqual(savedPlan,plan)) throw new FailError("请先恢复已有需求登记计划");
      if (Buffer.byteLength(JSON.stringify({...plan,pending_create:0})) > 8192) throw new FailError("需求登记计划超过 8KB，请精简方案并引用原文");
      if (!fixed) savePlan(plan);
      parent = await ensureParent(plan,parent ? undefined : await currentPatAccount(api));
      // 已关联但登记目标未确认时，只清除创建标记，恢复仍需完整计划。
      if (pending === 0) savePlan(plan);
      if (parent.state !== "已建议") throw new UnknownError("需求已关联，但初始状态不是已建议：" + parent.id + " / " + parent.state);
    } else {
      if (!parent || (request.project !== undefined && request.project !== project)) throw new FailError("需求类型或项目不匹配");
      if (request.title !== undefined && str(request.title,"title") !== parent.title) throw new FailError("不支持修改已有需求标题");
      if (request.description !== undefined) {
        const body = await toHtml(parentBody(str(request.description,"description",20000)));
        if (body.trim() !== String(parent.fields?.["System.Description"] ?? "").trim()) throw new FailError("不支持修改已有需求正文");
      }
      for (const [name,value] of Object.entries(fields ?? {})) {
        if (name.toLowerCase() !== ANALYSIS_FIELD.toLowerCase() && fieldValue(parent.fields,name) !== value) {
          throw new FailError("不支持修改已有需求字段：" + name);
        }
      }
    }
    if (typeof analysis === "string" && fieldValue(parent.fields, ANALYSIS_FIELD) !== analysis) {
      if (registeredParent || fixed) {
        assertFresh();
        parent = await supplementAnalysis(api, parent, analysis, project);
      }
      if (fieldValue(parent.fields, ANALYSIS_FIELD) !== analysis) throw new UnknownError("需求已关联，但方案未回读确认：" + parent.id);
    }
    if (plan) savePlan({mode:"requirement",type:"需求",project,parent_id:parent.id});
    return {result:"PASS",mode:"requirement",issue:issue.identifier ?? issue.id,
      parent:{id:parent.id,url:parent.url,state:parent.state}, tasks:[],issue_status:assertFresh().status};
  }

  if (saved?.mode === "requirement" && !registeredParent) throw new FailError("请先恢复需求登记，再补录成果");
  if (registeredParent && !inspect && request?.mode !== "delivery") throw new FailError("补录已登记需求的成果须明确指定 mode=delivery");
  if (registeredParent && !inspect && (parent?.childIds?.length !== 0 || !["已建议","活动","已分析"].includes(parent.state ?? ""))) {
    throw new FailError("已登记需求已有子项或状态不允许补录，请人工核对");
  }
  // 后补任务时父项已存在。只固定任务所需的父项事实，恢复时沿用已固定的计划。
  const existing = (registeredParent || (linked && savedPlan?.description === undefined)) ? parent : undefined;
  const submittedFields = request && recordFields(request,project,existing);
  if (inspect && fixed && (extraUrls?.length || extraCommits?.length)) throw new FailError("已有固定补录计划，不再追加 PR 或 Commit");
  const sourcePlan = inspect ? (fixed ? savedPlan! : {...savedPlan, pr_urls:extraUrls ?? savedPlan?.pr_urls, commit_urls:extraCommits ?? savedPlan?.commit_urls}) : object(submitted);
  const fields = inspect && fixed ? recordFields(sourcePlan,project,existing) : submittedFields;
  const support = fields !== undefined && isSupportRecord(fields);
  checkPr = !fixed || support;
  const registered = checkPr ? registeredPrs(md.pr).map(p => p.pr_url) : [];
  const urls = readUrls(sourcePlan,fixed ? [] : registered);
  const directUrls = readDirectUrls(sourcePlan.commit_urls);
  assertSupportDelivery(support,[...urls,...registered],directUrls);
  const available = await inspectCommits(api, urls, directUrls);
  if (inspect) return inspection(urls,directUrls,available);
  const plan = completeRecordPlan(sourcePlan,fields!,available,urls,directUrls,support);
  const serialized = JSON.stringify(plan);
  if (fixed && savedPlan && !isDeepStrictEqual(savedPlan, plan)) {
    // Only shared task business fields may be corrected before the first child exists, with no unknown POST.
    const withoutTaskFields = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([k]) => k !== "task_fields"));
    if (!linked || pending !== undefined || !Array.isArray(parent?.childIds) || parent.childIds.length !== 0 ||
        isSupportRecord(recordFields(savedPlan,project,existing)) !== support ||
        !isDeepStrictEqual(withoutTaskFields(savedPlan), withoutTaskFields({...plan}))) {
      throw new FailError("已登记且存在写入的补录计划不同，不自动覆盖");
    }
  }
  const selected = plan.tasks.map(t => t.commits.map(c => available.find(a => a.repo_key === c.repo_key && a.sha === c.sha)!));
  let assignedTo: string | undefined;
  const adapter = {
    tfsQuery: (wiql:string, _what:string) => query(wiql, project),
    tfsCreateTask: async (o:{title:string;parent:number;project?:string|null;descriptionFile:string;estimate?:number}) => {
      assertFresh();
      return await cmdWorkItemCreate({...o,project:o.project ?? project,type:"任务",assignedTo,fields:deliveryFields(plan.task_fields, TASK_TAGS)}) as WorkItem;
    },
  };
  if (support && parent) assertSupportField(parent, requirementTypeField, "支持单");
  const validateTask = support ? assertSupportTask : undefined;
  const priorIds = parent ? await findExistingPlannedTasks(adapter,tag,null,parent.id,plan,validateTask) : plan.tasks.map(()=>null);
  // Before any creation, verify all selected commits are unowned or already owned by the exact planned child.
  for (let i=0;i<selected.length;i++) for (const c of selected[i]) {
    const owners = await commitTaskOwners(api,c.repo,c.sha);
    if (owners.some(id => id !== priorIds[i]) || owners.length > 1) throw new FailError("Commit 已归属其他 TFS Task: " + c.sha);
  }
  if (pending !== undefined) {
    if (pending === 0 ? !parent : !priorIds[pending-1]) throw new UnknownError("存在未确认创建请求，稳定身份尚未回读；禁止重复 POST");
    if (parent) assertParent(parent,plan,tag,linked);
  }
  // Resolve the current PAT account only when a new work item will be created.
  if (!parent || priorIds.some(id=>id===null)) assignedTo = await currentPatAccount(api);
  assertFresh();
  if (pending !== undefined || md[RECORD_PLAN] !== serialized) savePlan(plan,pending === 0 ? 0 : undefined);
  parent = await ensureParent(plan,assignedTo,[...urls,...directUrls],support);
  if (pending === 0) savePlan(plan);
  const materialized = await ensurePlannedDeliveryTasks(adapter,tag,null,parent.id,plan,{beforeCreate:i=>savePlan(plan,i+1),afterCreate:()=>savePlan(plan),rejected:()=>savePlan(plan),validateTask});
  for (let i=0;i<materialized.ids.length;i++) {
    const id = materialized.ids[i], task = plan.tasks[i], commits=selected[i];
    const hours=task.completed_hours ?? task.estimate_hours;
    const before = await byId(id,project);
    if (support) assertSupportField(before, disciplineField, "环境搭建/现场支持");
    if (before.parentId !== parent.id || !["已建议","活动","已解决","已关闭"].includes(before.state ?? "") || before.originalEstimate !== task.estimate_hours || !Array.isArray(before.artifactLinks) ||
        (before.completedWork != null && before.completedWork !== 0 && before.completedWork !== hours) ||
        (before.remainingWork != null && before.remainingWork !== 0 && before.remainingWork !== task.estimate_hours) ||
        (before.state === "已关闭" && (before.completedWork !== hours || before.remainingWork !== 0))) throw new FailError("已有任务工时或父项冲突: "+id);
    const expected = new Set(commits.map(c=>commitKey({...c.repo,sha:c.sha})));
    for (const url of before.artifactLinks) {
      const link = parseCommitArtifact(url);
      if (!link || !expected.has(commitKey(link))) throw new FailError("任务含计划外 Commit: "+id);
    }
    for (const c of commits) {
      assertFresh();
      await cmdWorkItemLinkCommits({id,repo:c.repo.repoId,project:c.repo.project,shas:[c.sha]});
    }
    assertFresh();
    if (before.state !== "已关闭") await cmdWorkItemSetState({id,state:"已关闭",...(task.completed_hours === undefined ? {completeWithEstimate:true} : {completedHours:hours}),project});
    const after = await byId(id,project);
    if (support) assertSupportField(after, disciplineField, "环境搭建/现场支持");
    if (after.state !== "已关闭" || after.originalEstimate !== task.estimate_hours ||
        after.completedWork !== hours || after.remainingWork !== 0) throw new UnknownError("任务工时或状态未确认: "+id);
    if (!Array.isArray(after.artifactLinks) || after.artifactLinks.some(url=>{const link=parseCommitArtifact(url);return !link || !expected.has(commitKey(link));}) || commits.some(c=>!hasExactArtifactLink(after.artifactLinks,{...c.repo,sha:c.sha}))) throw new UnknownError("任务 Commit 关联未确认: "+id);
  }
  assertFresh();
  const target = "已解决";
  const current = await byId(parent.id,project);
  if (support) assertSupportField(current, requirementTypeField, "支持单");
  if (current.state !== target && !["已验证","已关闭"].includes(current.state ?? "")) {
    if (!["已建议","活动","已分析"].includes(current.state ?? "")) throw new FailError("父项当前状态不允许自动推进");
    await cmdWorkItemSetState({id:parent.id,state:target,project});
  }
  const finalParent = await byId(parent.id,project);
  if (support) assertSupportField(finalParent, requirementTypeField, "支持单");
  if (![target,"已验证","已关闭"].includes(finalParent.state ?? "")) throw new UnknownError("TFS 父项状态未确认");
  await ensureDeliveryTags([parent.id], REQUIREMENT_TAGS);
  await ensureDeliveryTags(materialized.ids, TASK_TAGS);
  const finalIssue = assertFresh();
  return {result:"PASS",issue:issue.identifier ?? issue.id,parent:{id:parent.id,url:parent.url,state:finalParent.state},tasks:materialized.ids.map((id,i)=>({id,summary:plan.tasks[i].summary,estimate_hours:plan.tasks[i].estimate_hours,completed_hours:plan.tasks[i].completed_hours ?? plan.tasks[i].estimate_hours,hours_basis:plan.tasks[i].completed_hours === undefined ? "estimated" : "actual"})),issue_status:finalIssue.status};
}
export function registerTfsRecord(group:Command): void {
  group.command("record").description("为独立 Issue 登记 TFS 需求或补录工作成果")
    .option("--issue <key-or-id>","默认当前 Issue")
    .option("--inspect","只读检查")
    .option("--mode <mode>","检查或恢复指定模式的计划：requirement 或 delivery")
    .option("--pr-url <url>","补充待核验 PR URL（可重复）",(v:string,prev:string[])=>[...prev,v],[])
    .option("--commit-url <url>","补充直接交付 Commit URL（可重复）",(v:string,prev:string[])=>[...prev,v],[])
    .option("--plan <path>","补录计划 JSON")
    .addHelpText("after", `
需求登记先执行 --inspect --mode requirement 只读检查。提交以下计划仅创建或复用需求，初始状态已建议。
{"mode":"requirement","title":"需求标题","description":"业务诉求","fields":{"Winning.Demand.Analysis":"<p>可选的已确认方案</p>"}}
已有需求仅可补充空白需求分析。后续补录指定 mode=delivery，仅提供任务及适用的交付信息，沿用父项。
补录计划 JSON 示例（替换为实际研发成果）：
{
  "title": "需求标题",
  "description": "真实研发成果",
  "fields": { "System.Tags": "AI-ANALYSIS; Ai处理", "RaD.Center": "实际研发中心" },
  "task_fields": { "System.Tags": "AI-CODING; Ai处理" },
  "pr_urls": [],
  "commit_urls": [
    "http://tfs.example/tfs/Collection/Project/_git/Repo/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  ],
  "tasks": [
    {
      "summary": "研发任务总结",
      "description": "实际工作内容",
      "estimate_hours": 2,
      "commits": [
        {
          "repo_key": "Repo",
          "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        }
      ]
    }
  ]
}

成果补录执行 --inspect --mode delivery，使用返回的 pr_urls / commit_urls 及 commits 中的 repo_key、完整 sha 生成计划。
代码研发计划仅使用 owners 为空的业务 Commit，每项任务至少关联一个 Commit，同一 Commit 不重复分配。
现场支持：fields 中 Microsoft.VSTS.CMMI.RequirementType=支持单，task_fields 中 Microsoft.VSTS.Common.Discipline=环境搭建/现场支持；两者同时匹配，不提供 PR/Commit，任务 commits 可省略。固定现场支持计划与后来登记的 PR 冲突时，Inspect 和执行均停止，不改变分类或计划。
pr_urls、commit_urls 按需提供；已登记 PR 自动纳入首次计划。
estimate_hours 为正数；completed_hours 可选，有明确实际工时时填写，否则按估算回填。
fields 为需求附加字段，task_fields 为所有子任务附加字段（TFS Reference Name → JSON 标量）；按实际配置填值，日期使用明确日期，不覆盖 CLI 管理的标题、正文、状态、人员、工时及关系字段。
恢复已有计划使用 --mode requirement 或 --mode delivery，必须与原计划一致。
`)
    .action(async (args:{issue?:string;mode?:string;inspect?:boolean;plan?:string;prUrl:string[];commitUrl:string[]})=>{
      markLeafExecuted();
      try {
        if ((args.plan && (args.inspect || args.mode !== undefined)) || (!args.inspect && (args.prUrl.length || args.commitUrl.length))) throw new FailError("使用 --inspect [--mode <mode>]、--plan <path> 或 --mode <mode> 恢复");
        if (!args.inspect && !args.plan && !args.mode) throw new FailError("恢复须指定 --mode requirement 或 --mode delivery");
        const input=args.plan ? JSON.parse(readFileSync(args.plan,"utf8")) : undefined;
        const result=await executeRecord(resolveIssueRef(args.issue),Boolean(args.inspect),input,args.prUrl.length?args.prUrl:undefined,args.commitUrl.length?args.commitUrl:undefined,args.mode);
        process.stdout.write(JSON.stringify(result,null,2)+"\n");
      } catch(e) {
        const failed=e instanceof FailError;
        process.stdout.write(JSON.stringify({result:failed?"FAIL":"UNKNOWN",reason:e instanceof Error?e.message:String(e)},null,2)+"\n");
        process.exitCode=failed?2:3;
      }
    });
}
