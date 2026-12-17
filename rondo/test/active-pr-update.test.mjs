import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const tfs = new URL("../dist/tfs/client.js", import.meta.url);
const server = "http://tfs.test/tfs/C";
const url = server + "/P/_git/biz";
const rootUrl = server + "/P/_git/winning-platform-monorepo";
const read = file => JSON.parse(readFileSync(file, "utf8"));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const git = (cwd, ...args) => execFileSync("git", args, {cwd, encoding:"utf8", stdio:["ignore","pipe","pipe"]}).trim();

test("active PR: validate before fast-forward, resume a partial update without replacing the PR", t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rondo-update-")));
  const mock = join(dir, "mock-multica.cjs");
  writeFileSync(mock, readFileSync(new URL("./mock-multica.cjs", import.meta.url)), {mode:0o755});
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const root = join(dir, "winning-platform-monorepo"), biz = join(dir, "biz"), remote = join(dir,"remote.git");
  const state = join(dir,"state.json"), live = join(dir,"live.json");
  for (const [path,origin] of [[root,rootUrl],[biz,url]]) {
    mkdirSync(path);
    git(path,"init","-b","agent/engineer/123456abcdef");
    git(path,"remote","add","origin",origin);
    git(path,"config","user.name","fixture");
    git(path,"config","user.email","fixture@example.test");
  }
  mkdirSync(join(root,"openspec/changes/change"),{recursive:true});
  writeFileSync(join(root,"AGENTS.md"),"rules");
  writeFileSync(join(root,"openspec/changes/change/.openspec.yaml"),"x-repositories: [biz]");
  git(root,"add","."); git(root,"commit","-m","scope");
  const source = {repo_url:rootUrl,branch:"main",commit:git(root,"rev-parse","HEAD"),change_ref:"change"};
  git(biz,"commit","--allow-empty","-m","old");
  const old = git(biz,"rev-parse","HEAD");
  git(dir,"init","--bare",remote);
  const ref = "refs/heads/feature/12";
  git(biz,"push",remote,"HEAD:"+ref);
  git(biz,"commit","--allow-empty","-m","new");
  const sha = git(biz,"rev-parse","HEAD");
  const head = () => git(remote,"rev-parse",ref);
  const prior = {repo_key:"biz",repo_url:url,pr_id:42,pr_url:url+"/pullrequest/42",title:"old",
    description:"old",source_branch:"feature/12",target_branch:"main",candidate_commit:old,
    local_validation:{result:"PASS",exit_code:0,candidate_commit:old},code_review:{result:"PASS",candidate_commit:old}};
  const sibling = {repo_key:"other",candidate_commit:"other"};
  const metadata = {"tfs.type":"需求","tfs.id":"12","analysis.source":JSON.stringify(source),
    "analysis.gate.result":"PASS",pr:JSON.stringify([prior,sibling]),
    "analysis.human_approval":JSON.stringify({decision:"approved",by:"member",at:"2026-12-10T00:00:00Z",
      source,comment_ref:"ok",verify_agent_required:true})};
  write(state,{issues:{i:{id:"i",identifier:"I-1",project_id:"p",metadata,status:"in_progress"}},
    agents:{a:{id:"a",name:"Engineer"}},comments:{i:[{id:"ok",content:"approved"}]},
    runs:{i:[{id:"task",issue_id:"i",agent_id:"a",workspace_id:"ws",status:"running"}]}});
  const records = () => JSON.parse(read(state).issues.i.metadata.pr);
  mkdirSync(join(dir,".multica/project"),{recursive:true});
  write(join(dir,".multica/daemon_task_context.json"),{managed_by:"multica-daemon-task",issue_id:"i",agent_id:"a"});
  write(join(dir,".multica/project/resources.json"),{project_id:"p",resources:[url,rootUrl].map(url=>({
    resource_type:"github_repo",resource_ref:{url,ref:"main"}}))});
  const transport = join(dir,"git.cjs");
  writeFileSync(transport,`#!/usr/bin/env node
const args=process.argv.slice(2);
if (["push","ls-remote"].includes(args[0])) args[1]=process.env.LOCAL_REMOTE;
process.exit(require("node:child_process").spawnSync("git",args,{stdio:"inherit"}).status ?? 1);
`,{mode:0o755});
  const api = join(dir,"api.mjs");
  const guid = "12345678-1234-1234-1234-123456789abc";
  const original = {repository:{id:guid},pullRequestId:42,sourceRefName:ref,targetRefName:"refs/heads/main",
    title:"old",description:"old",status:"active"};
  write(live,original);
  writeFileSync(api,`
import {TfsClient} from "${tfs.href}";
import {readFileSync,writeFileSync} from "node:fs";
const id="${guid}", file=process.env.LIVE_PR;
TfsClient.prototype.getGitApi=async()=>({getRepository:async()=>({id,name:"biz",project:{id,name:"P"}})});
TfsClient.prototype.rawRequest=async(url,method,body)=>{
 const reply=x=>({statusCode:200,body:JSON.stringify(x)});
 if(url.includes("/workitems/12?") && method==="GET")
   return reply({id:12,relations:process.env.NO_LINK ? [] : [{rel:"ArtifactLink",url:"vstfs:///Git/PullRequestId/"+id+"%2F"+id+"%2F42"}]});
 if(!url.endsWith("/pullRequests/42?api-version=4.1")) throw Error("unexpected URL");
 const pr=JSON.parse(readFileSync(file,"utf8"));
 if(method==="GET") return reply(pr);
 if(method!=="PATCH" || process.env.REJECT_PATCH) throw Error("unavailable");
 writeFileSync(file,JSON.stringify({...pr,...JSON.parse(body)}));
 throw Error("response lost after successful PATCH");
};
`);
  const run = (code=0,env={},expected=old) => spawnSync(process.execPath,["--import",api,cli,
    "pr","prepare","--issue","I-1","--repo","biz","--root-repo",root,"--candidate-commit",sha,
    "--facts","-","--title","new",...(expected===null?[]:["--update-pr","42","--expected-commit",expected])],{
    env:{...process.env,MULTICA_CLI_PATH:mock,MULTICA_SERVER_URL:"http://multica.test",MULTICA_TASK_ID:"task",
      MULTICA_AGENT_ID:"a",MULTICA_WORKSPACE_ID:"ws",MULTICA_TOKEN:"fixture",MULTICA_DAEMON_PORT:"1",
      TFS_SERVER_URL:server,TFS_PAT:"fixture",MOCK_STATE:state,LIVE_PR:live,LOCAL_REMOTE:remote,
      RONDO_GIT_EXECUTABLE:transport,...env},encoding:"utf8",timeout:30000,
    input:JSON.stringify({candidate_commit:sha,validation:{summary:"check",command:[process.execPath,"-e","process.exit("+code+")"]},
      code_review:{result:"PASS",summary:"new review",candidate_commit:env.REVIEW_SHA??sha,findings:[]},blockers:[],description:"new description"})});
  assert.match(run(0,{},null).stdout,/--update-pr 42/);
  assert.match(run(0,{},sha).stdout,/预期旧/);
  assert.match(run(0,{REVIEW_SHA:old}).stdout,/指向其他 Candidate/);
  assert.match(run(1).stdout,/Validation 失败/);
  assert.match(run(0,{NO_LINK:"yes"}).stdout,/缺少 Work Item 关联/);
  write(live,{...original,description:"updated by reviewer"});
  assert.match(run().stdout,/其他人修改/);
  write(live,{...original,targetRefName:"refs/heads/other"});
  assert.match(run().stdout,/分支变化/);
  write(live,{...original,status:"completed"});
  assert.match(run().stdout,/active/);
  assert.equal(head(),old);
  assert.deepEqual(records(),[prior,sibling]);
  write(live,original);
  git(biz,"switch","-c","other",old);
  git(biz,"commit","--allow-empty","-m","other");
  git(biz,"push",remote,"HEAD:"+ref);
  git(biz,"switch","-");
  assert.match(run().stdout,/远端 Candidate 不等于/);
  git(remote,"update-ref",ref,old);
  const partial=run(0,{REJECT_PATCH:"yes"});
  assert.equal(partial.status,3,partial.stdout+partial.stderr);
  assert.equal(head(),sha);
  assert.deepEqual(records(),[prior,sibling]);
  const retry=run();
  assert.equal(retry.status,0,retry.stdout+retry.stderr);
  assert.deepEqual(read(live),{...original,title:"new",description:"new description"});
  const saved=records().find(r=>r.repo_key==="biz");
  assert.deepEqual(records().find(r=>r.repo_key==="other"),sibling);
  assert.equal(saved.pr_id,42);
  assert.equal(saved.pr_url,prior.pr_url);
  assert.equal(saved.candidate_commit,sha);
  assert.equal(saved.description,read(live).description);
  assert.deepEqual(saved.local_validation,{result:"PASS",exit_code:0});
  assert.deepEqual(saved.code_review,{result:"PASS"});
});
