import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { assertRecordIssue, normalizeRecordPlan, parseDirectCommitUrl, executeRecord } from "./record.js";
import { validateRequirementTaskPlan } from "./requirement-tasks.js";
import { MulticaClient, type IssueRecord } from "../../clients/multica.js";
import { TfsClient } from "../../tfs/client.js";
import { UnknownError } from "../../cli/errors.js";
import { recordIdentity, isRecordedTfsItem } from "./record-identity.js";
import { commitArtifactUrl } from "../../tfs/api/commit-identity.js";
const sha="a".repeat(40), sha2="b".repeat(40), repo={project:"P",repo:"R",projectId:"11111111-1111-1111-1111-111111111111",repoId:"22222222-2222-2222-2222-222222222222"};
const commitUrl=(id:string)=>"http://tfs.test/tfs/C/P/_git/R/commit/"+id;
const available=[{repo_key:"R",sha,repo,message:"",changed_paths:["a.ts"]}];
const input={type:"需求",title:"优化",description:"已实现",tasks:[{summary:"实现",description:"真实研发内容",estimate_hours:2,commits:[{repo_key:"R",sha}]}]};
test("record accepts in_review and done independent issues only",()=>{
  for(const status of ["in_review","done"]) {
    assert.doesNotThrow(()=>assertRecordIssue({id:"i",status,metadata:{}}));
    assert.doesNotThrow(()=>assertRecordIssue({id:"i",status,metadata:{source:"issue"}}));
    for(const metadata of [{source:"other"},{source:"tfs"},{"finalize.pending":"{}"},{"delivery.tfs_written":"true"},{"tfs.id":"42"}] as Record<string,string>[]) assert.throws(()=>assertRecordIssue({id:"i",status,metadata}));
  }
  for(const status of ["todo","in_progress","cancelled"]) assert.throws(()=>assertRecordIssue({id:"i",status,metadata:{}}));
});
test("record tasks require real exclusive commits without mandatory OpenSpec or a 4h cap",()=>{
  const plan=normalizeRecordPlan(input,"P",available,[]);
  assert.equal(plan.tasks[0].estimate_hours,2);
  const {type: _type,...withoutType}=input;
  assert.deepEqual(normalizeRecordPlan(withoutType,"P",available,[]),plan);
  assert.deepEqual(plan.tasks[0].source_refs,[]);
  assert.throws(()=>normalizeRecordPlan(input,"P",[],[]));
  assert.throws(()=>normalizeRecordPlan({...input,tasks:[{summary:"调查",description:"核实数据",estimate_hours:8,completed_hours:6}]},"P",available,[]),/独占业务 Commit/);
  assert.equal(normalizeRecordPlan({...input,tasks:[{...input.tasks[0],estimate_hours:8,completed_hours:6}]},"P",available,[]).tasks[0].completed_hours,6);
  assert.throws(()=>normalizeRecordPlan({...input,tasks:[input.tasks[0],{...input.tasks[0],summary:"other"}]},"P",[...available,{...available[0],sha:sha2}],[]),/重复分配/);
  assert.equal("assigned_to" in normalizeRecordPlan({...input,assigned_to:"wrong"},"P",available,[]),false);
  assert.throws(()=>normalizeRecordPlan({...input,tasks:[]},"P",available,[]));
  assert.throws(()=>normalizeRecordPlan({...input,tasks:[input.tasks[0],{...input.tasks[0],summary:"other"}]},"P",available,[]));
  assert.throws(()=>normalizeRecordPlan({...input,type:"Bug",tasks:[]},"P",[],[]),/仅支持 TFS 需求补录/);
  assert.throws(()=>normalizeRecordPlan({...input,type:"Bug"},"P",available,[]),/仅支持 TFS 需求补录/);
  assert.equal(normalizeRecordPlan({...input,tasks:[{...input.tasks[0],completed_hours:3}]},"P",available,[]).tasks[0].completed_hours,3);
});
test("stable description identity excludes reverse sync without using business tags",()=>{
  const a=recordIdentity("https://host/","w","i");
  assert.equal(a,recordIdentity("https://host","w","i"));
  assert.notEqual(a,recordIdentity("https://host","other","i"));
  assert.equal(isRecordedTfsItem({"System.Description":"<p>Multica Issue: I-1</p><p>Multica Issue ID: i</p><p>"+a+"</p>","System.Tags":"AI-ANALYSIS"}),true);
  assert.equal(isRecordedTfsItem({"System.Tags":"Multica-Record; "+a}),false);
  assert.equal(isRecordedTfsItem({"System.Description":a}),false);
  assert.equal(isRecordedTfsItem({"System.Description":"Multica Issue: I-1\nMultica Issue ID: i\n"+a+"0"}),false);
  assert.equal(isRecordedTfsItem({"System.Description":"Multica Issue: I-1\nMultica Issue ID: i\n其他业务正文\n"+a}),false);
  assert.equal(isRecordedTfsItem({"System.Description":"<div>Multica Issue: I-1</div><div>Multica Issue ID: i</div><div>"+a+"</div>"}),true);
});

test("direct commit URL requires exact collection and full SHA",()=>{
  const base="http://tfs:8080/tfs/C";
  assert.deepEqual(parseDirectCommitUrl(base+"/P/_git/R/commit/"+sha,base),{project:"P",repository:"R",sha});
  assert.equal(parseDirectCommitUrl(base+"/P/_git/R/commit/123",base),null);
  assert.equal(parseDirectCommitUrl("http://other/P/_git/R/commit/"+sha,base),null);
});

const recordInput={title:"数据排查",description:"排查现场数据问题",commit_urls:[commitUrl(sha),commitUrl(sha2)],
  tasks:[{summary:"核查数据",description:"比对原始记录",estimate_hours:8,completed_hours:6,commits:[{repo_key:"R",sha}]},
         {summary:"验证结果",description:"复核口径",estimate_hours:2,commits:[{repo_key:"R",sha:sha2}]}]};
const estimateKey="Microsoft.VSTS.Scheduling.OriginalEstimate";
const remainingKey="Microsoft.VSTS.Scheduling.RemainingWork";
const completedKey="Microsoft.VSTS.Scheduling.CompletedWork";

function mockRecord(t: TestContext) {
  const env={TFS_PAT:"fixture",TFS_PROJECT:"P",TFS_SERVER_URL:"http://tfs.test/tfs/C",MULTICA_SERVER_URL:"https://multica.test",MULTICA_WORKSPACE_ID:"w"};
  const original=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(()=>{ for(const [k,v] of Object.entries(original)) {if(v===undefined) delete process.env[k]; else process.env[k]=v;} });
  const issue: IssueRecord={id:"i",identifier:"I-1",status:"done",assignee_id:"engineer",metadata:{}};
  type FakeItem={id:number;rev?:number;fields:Record<string,any>;relations:Array<{rel:string;url:string}>};
  const items:FakeItem[]=[];
  const hidden=new Set<number>();
  const staleReverse=new Set<string>();
  let attempts=0, patches=0, queries=0, identityReads=0, failure:"before-parent"|"lost-parent"|"lost-task"|"reject-parent"|"reject-task"|"before-association"|"normalize-fields"|"wrong-field"|"wrong-discipline"|"state"|"date"|"revision"|"drop-analysis"|undefined;
  t.mock.method(MulticaClient.prototype,"getIssue",()=>structuredClone(issue));
  t.mock.method(MulticaClient.prototype,"listComments",()=>[]);
  t.mock.method(MulticaClient.prototype,"setMetadata",(_id:string,k:string,v:string)=>{
    if(k==="tfs.record_plan" && failure==="before-parent" && JSON.parse(v).pending_create===0){
      failure=undefined; throw new UnknownError("中断于创建标记写入前");
    }
    if (k==="tfs.id" && failure==="before-association") { failure=undefined; throw new UnknownError("中断于关联写入前"); }
    issue.metadata![k]=v;
  });
  const visible=()=>items.filter(x=>!hidden.has(x.id));
  t.mock.method(TfsClient.prototype,"getWitApi",async()=>({
    queryByWiql:async({query}:{query:string})=>{
      queries++;
      const ids=query.match(/\bIN \(([\d,]+)\)/)?.[1]?.split(",").map(Number);
      const id=query.match(/\[System.Id\] = (\d+)/)?.[1];
      const identity=query.match(/\[System.Description\] CONTAINS '([^']+)'/)?.[1];
      return {workItems:visible().filter(x=>ids?ids.includes(x.id):id?x.id===Number(id):identity?String(x.fields["System.Description"]??"").includes(identity)&&(!query.includes("[System.WorkItemType] NOT IN")||!["任务","Task"].includes(x.fields["System.WorkItemType"])):false).map(x=>({id:x.id}))};
    },
    getWorkItem:async(id:number)=>structuredClone(items.find(x=>x.id===id)),
  }));
  t.mock.method(TfsClient.prototype,"getGitApi",async()=>({getRepository:async()=>({name:repo.repo,id:repo.repoId,project:{name:repo.project,id:repo.projectId}})}));
  t.mock.method(TfsClient.prototype,"rawRequest",async(raw:string,method:string,body:string|null=null)=>{
    const u=new URL(raw), path=u.pathname;
    if(method==="GET" && path.endsWith("/_apis/connectionData")){
      identityReads++;
      return {statusCode:200,body:JSON.stringify({authenticatedUser:{properties:{Domain:{$value:"WINNING"},Account:{$value:"li_lei"}}}})};
    }
    if(method==="GET" && path.includes("/_apis/git/repositories/")){
      const commit=path.match(/\/commits\/([a-f0-9]{40})/)?.[1];
      if(path.endsWith("/changes")) return {statusCode:200,body:JSON.stringify({changes:[{item:{path:"/a.ts"}}]})};
      if(commit) return {statusCode:200,body:JSON.stringify({commitId:commit,comment:"delivery"})};
      const requested=u.searchParams.get("searchCriteria.fromCommitId");
      const owners=staleReverse.has(requested ?? "") ? [] : items.filter(x=>x.relations.some(r=>r.rel==="ArtifactLink"&&r.url.endsWith("%2F"+requested))).map(x=>({id:x.id}));
      return {statusCode:200,body:JSON.stringify({value:[{commitId:requested,workItems:owners}]})};
    }
    if(method==="GET" && /\/_apis\/wit\/workitems\/\d+$/.test(path)){
      return {statusCode:200,body:JSON.stringify(items.find(x=>x.id===Number(path.split("/").at(-1))))};
    }
    if(method==="GET" && u.searchParams.has("ids")){
      const ids=u.searchParams.get("ids")!.split(",").map(Number);
      return {statusCode:200,body:JSON.stringify({value:visible().filter(x=>ids.includes(x.id)).map(x=>({...x,relations:x.relations.filter(rel=>!hidden.has(Number(rel.url.split("/").at(-1))))}))})};
    }
    const doc=JSON.parse(body??"[]");
    if(method==="POST"){
      attempts++;
      if (failure==="date") return {statusCode:400,body:JSON.stringify({fieldReferenceName:"Microsoft.VSTS.Scheduling.FinishDate",fieldStatusFlags:"required"})};
      const type=decodeURIComponent(path.split("$").at(-1)!);
      if((failure==="reject-parent"&&type==="需求")||(failure==="reject-task"&&type==="任务")){failure=undefined;return {statusCode:400,body:"invalid required field"};}
      const item:FakeItem={id:100+items.length,rev:1,fields:{"System.WorkItemType":type,"System.TeamProject":"P","System.State":"已建议"},relations:[]};
      for(const op of doc){
        if(op.path.startsWith("/fields/"))item.fields[op.path.slice(8)]=op.value;
        else if(op.path==="/relations/-")item.relations.push(op.value);
      }
      if (failure==="normalize-fields" && type==="需求") {
        failure=undefined;
        item.fields["Microsoft.VSTS.Common.Priority"]=1;
        item.fields["Microsoft.VSTS.Scheduling.FinishDate"]="2026-12-08T00:00:00Z";
        item.fields["System.Tags"]="Ai处理; AI-ANALYSIS";
      }
      if (failure==="wrong-field" && type==="需求") {
        failure=undefined;
        item.fields["RaD.Center"]="其他中心";
      }
      if (failure==="wrong-discipline" && type==="任务") {
        failure=undefined;
        item.fields["Microsoft.VSTS.Common.Discipline"]="其他";
      }
      if (failure==="drop-analysis") delete item.fields["Winning.Demand.Analysis"];
      if(failure==="state") item.fields["System.State"]="活动";
      items.push(item);
      const parentId=Number(item.relations[0]?.url.split("/").at(-1));
      const parent=items.find(x=>x.id===parentId);
      if(parent)parent.relations.push({rel:"System.LinkTypes.Hierarchy-Forward",url:"http://tfs.test/wi/"+item.id});
      if((failure==="lost-parent"&&type==="需求")||(failure==="lost-task"&&type==="任务")){
        failure=undefined;hidden.add(item.id);throw new UnknownError("POST 结果未知");
      }
      return {statusCode:200,body:JSON.stringify(item)};
    }
    if(method==="PATCH"){
      patches++;
      const item=items.find(x=>x.id===Number(path.split("/").at(-1)))!;
      if (doc.some((op:any)=>op.path==="/fields/Winning.Demand.Analysis")) {
        assert.deepEqual(doc[0],{op:"test",path:"/rev",value:item.rev});
        assert.equal(doc.length,2);
        if (failure==="revision") return {statusCode:409,body:"revision conflict"};
      }
      for(const op of doc){
        if(op.path.startsWith("/fields/"))item.fields[op.path.slice(8)]=op.value;
        else if(op.path==="/relations/-")item.relations.push(op.value);
      }
      return {statusCode:200,body:JSON.stringify(item)};
    }
    throw new Error("unexpected "+method+" "+raw);
  });
  return {issue,items,hidden,staleReverse,get attempts(){return attempts},get patches(){return patches},get queries(){return queries},get identityReads(){return identityReads},fail:(value:typeof failure)=>{failure=value;},saved:()=>JSON.parse(issue.metadata!["tfs.record_plan"])};
}
function recover(mode: "requirement" | "delivery") {
  return executeRecord("i",false,undefined,undefined,undefined,mode);
}
test("真实 record 执行闭环：PAT 指派、Commit 独占、实际/估算工时及重复执行",async t=>{
  const f=mockRecord(t);
  const result=await executeRecord("i",false,{...recordInput,assigned_to:"WINNING\\lilei"});
  assert.equal(result.result,"PASS");
  assert.equal(f.issue.metadata!.source,"issue");
  assert.equal(f.issue.metadata!["tfs.id"],"100");
  assert.equal(f.issue.metadata!["tfs.type"],"需求");
  assert.equal(f.saved().type,"需求");
  assert.equal(f.issue.status,"done");
  assert.equal(f.issue.assignee_id,"engineer");
  assert.equal(f.items.length,3);
  assert.equal(f.items[0].fields["System.Tags"],"AI-ANALYSIS; Ai处理");
  assert.ok(f.items.slice(1).every(x=>x.fields["System.Tags"]==="AI-CODING; Ai处理"));
  assert.ok(f.items.every(x=>x.fields["System.AssignedTo"]==="WINNING\\li_lei"));
  assert.equal(f.identityReads,1);
  assert.equal("assigned_to" in f.saved(),false);
  assert.equal(f.items[1].relations.filter(x=>x.rel==="ArtifactLink").length,1);
  assert.equal(f.items[2].relations.filter(x=>x.rel==="ArtifactLink").length,1);
  assert.equal(f.items[0].fields["System.State"],"已解决");
  assert.equal(f.items[1].fields[estimateKey],8);
  assert.equal(f.items[1].fields[completedKey],6);
  assert.equal(f.items[2].fields[completedKey],2);
  assert.equal(f.items[1].fields[remainingKey],0);
  assert.match(f.items[1].fields["System.Description"],/比对原始记录/);
  assert.equal(f.saved().pending_create,undefined);
  const patches=f.patches;
  await recover("delivery");
  assert.equal(f.attempts,3);
  assert.equal(f.patches,patches);
  assert.equal(f.identityReads,1);
  f.items[1].fields[completedKey]=7;
  await assert.rejects(recover("delivery"),/工时/);
  assert.equal(f.items[1].fields[completedKey],7);
});
test("已保存计划但未发起父项创建：无需清计划即可恢复",async t=>{
  const f=mockRecord(t); f.fail("before-parent");
  await assert.rejects(executeRecord("i",false,recordInput),/中断/);
  assert.equal(f.attempts,0);assert.equal(f.saved().pending_create,undefined);
  await recover("delivery");assert.equal(f.attempts,3);
});
test("明确拒绝父项创建：清除创建标记、允许修正计划",async t=>{
  const f=mockRecord(t);f.fail("reject-parent");
  await assert.rejects(executeRecord("i",false,recordInput),/明确拒绝/);
  assert.equal(f.saved().pending_create,undefined);
  assert.equal(f.items.length,0);
  await executeRecord("i",false,{...recordInput,title:"修正后标题"});
  assert.equal(f.items[0].fields["System.Title"],"修正后标题");
});
for(const kind of ["lost-parent","lost-task"] as const) test("未知创建："+kind+" 未回读前不重发，确认后恢复",async t=>{
  const f=mockRecord(t);f.fail(kind);
  await assert.rejects(executeRecord("i",false,recordInput),/POST 结果未知/);
  assert.equal(f.saved().pending_create,kind==="lost-parent"?0:1);
  const attempts=f.attempts;
  await assert.rejects(recover("delivery"),/禁止/);
  assert.equal(f.attempts,attempts);
  f.hidden.clear();
  const result=await recover("delivery");
  assert.equal(result.result,"PASS");
  assert.equal(f.attempts,3);
  assert.equal(f.items.length,3);
  assert.equal(f.saved().pending_create,undefined);
});

test("record rejects Bug plans and existing Bug associations without external writes",async t=>{
  const f=mockRecord(t);
  await assert.rejects(executeRecord("i",false,{...recordInput,type:"Bug"}),/仅支持 TFS 需求补录/);
  assert.deepEqual(f.issue.metadata,{});
  f.issue.metadata!["tfs.record_plan"]=JSON.stringify({...recordInput,type:"Bug"});
  await assert.rejects(recover("delivery"),/不是需求补录/);
  await assert.rejects(executeRecord("i",true),/不是需求补录/);
  f.issue.metadata!["tfs.type"]="Bug";
  await assert.rejects(executeRecord("i",false,recordInput),/仅支持 TFS 需求补录/);
  assert.equal(f.attempts,0);assert.equal(f.patches,0);
  assert.equal(f.queries,0);
});

test("record rejects an existing Bug parent with a record identity without creating a requirement",async t=>{
  const f=mockRecord(t);
  const tag=recordIdentity("https://multica.test","w","i");
  f.items.push({id:100,fields:{"System.WorkItemType":"Bug","System.TeamProject":"P","System.Description":"Multica Issue: I-1\nMultica Issue ID: i\n"+tag},relations:[]});
  await assert.rejects(executeRecord("i",false,recordInput),/已有补录父项类型、项目或层级冲突/);
  assert.equal(f.attempts,0);assert.equal(f.patches,0);
  assert.deepEqual(f.issue.metadata,{});
});

test("缺少 Commit 或 Task 数量超出 Commit 时不创建工作项、不登记计划",async t=>{
  const f=mockRecord(t);
  await assert.rejects(executeRecord("i",false,{...recordInput,commit_urls:[]}),/Commit 数量/);
  await assert.rejects(executeRecord("i",false,{...recordInput,commit_urls:[commitUrl(sha)]}),/Commit 数量/);
  await assert.rejects(executeRecord("i",false,{...recordInput,tasks:[{...recordInput.tasks[0],commits:[]}]}),/独占业务 Commit/);
  assert.equal(f.attempts,0);
  assert.equal(f.patches,0);
  assert.equal(f.identityReads,0);
  assert.deepEqual(f.issue.metadata,{});
});

test("LEI-72：一个 Commit 对应一个任务，恢复不重新指派已有工作项",async t=>{
  const f=mockRecord(t);
  const plan={...recordInput,commit_urls:[commitUrl(sha)],tasks:[{...recordInput.tasks[0],estimate_hours:8}]};
  await executeRecord("i",false,plan);
  assert.equal(f.items.length,2);
  assert.equal(f.items[1].relations.filter(x=>x.rel==="ArtifactLink").length,1);
  f.items[1].fields["System.AssignedTo"]="other";
  const patches=f.patches;
  await recover("delivery");
  assert.equal(f.items[1].fields["System.AssignedTo"],"other");
  assert.equal(f.patches,patches);
  assert.equal(f.identityReads,1);
});

test("in_review Issue 可补录并恢复，CLI 返回实际状态且不推进 Issue",async t=>{
  const f=mockRecord(t);
  f.issue.status="in_review";
  const inspect=await executeRecord("i",true,undefined,undefined,recordInput.commit_urls);
  assert.equal(inspect.result,"PASS");
  assert.equal(f.attempts,0);
  const result=await executeRecord("i",false,recordInput);
  assert.equal(result.result,"PASS");
  assert.equal(result.issue_status,"in_review");
  assert.equal(f.issue.status,"in_review");
  assert.equal(f.items.length,3);
  const patches=f.patches;
  f.issue.status="done";
  const recovered=await recover("delivery");
  assert.equal(recovered.issue_status,"done");
  assert.equal(f.attempts,3);
  assert.equal(f.patches,patches);
});

test("Commit 正向写入成功但反向归属未确认：恢复不得绕过 link-commits",async t=>{
  const f=mockRecord(t);
  f.staleReverse.add(sha);
  const plan={...recordInput,commit_urls:[commitUrl(sha)],tasks:[recordInput.tasks[0]]};
  await assert.rejects(executeRecord("i",false,plan),UnknownError);
  assert.equal(f.items.length,2);
  assert.equal(f.items[1].relations.filter(r=>r.rel==="ArtifactLink").length,1);
  assert.notEqual(f.items[1].fields["System.State"],"已关闭");
  assert.notEqual(f.items[0].fields["System.State"],"已解决");
  const patches=f.patches;
  await assert.rejects(recover("delivery"),UnknownError);
  assert.equal(f.patches,patches);
  assert.notEqual(f.items[1].fields["System.State"],"已关闭");
  assert.notEqual(f.items[0].fields["System.State"],"已解决");
  f.staleReverse.clear();
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.items[1].relations.filter(r=>r.rel==="ArtifactLink").length,1);
  assert.equal(f.items[1].fields["System.State"],"已关闭");
  assert.equal(f.items[0].fields["System.State"],"已解决");
  assert.equal(f.attempts,2);
});

test("已有合法计划仅含旧 assigned_to 字段可恢复，空 Commit 计划仍拒绝",async t=>{
  const f=mockRecord(t);
  await executeRecord("i",false,recordInput);
  f.issue.metadata!["tfs.record_plan"]=JSON.stringify({...f.saved(),assigned_to:"obsolete"});
  const patches=f.patches;
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal("assigned_to" in f.saved(),false);
  assert.equal(f.attempts,3);
  assert.equal(f.patches,patches);
  const old=f.saved();
  old.tasks[0].commits=[];
  f.issue.metadata!["tfs.record_plan"]=JSON.stringify({...old,assigned_to:"obsolete"});
  await assert.rejects(recover("delivery"),/独占业务 Commit/);
  assert.equal(f.attempts,3);
  assert.equal(f.patches,patches);
});

test("Commit 已归属其他 Task 时无补录写入",async t=>{
  const f=mockRecord(t);
  f.items.push({id:999,fields:{"System.WorkItemType":"任务","System.TeamProject":"P"},relations:[{rel:"ArtifactLink",url:commitArtifactUrl({...repo,sha})}]});
  await assert.rejects(executeRecord("i",false,recordInput),/其他 TFS Task/);
  assert.equal(f.attempts,0);
  assert.equal(f.patches,0);
  assert.equal(f.identityReads,0);
  assert.deepEqual(f.issue.metadata,{});
});

test("固定计划恢复不自动纳入后来登记的 PR，也不允许追加成果",async t=>{
  const f=mockRecord(t);
  f.issue.status="in_review";
  await executeRecord("i",false,recordInput);
  const saved=f.saved(), patches=f.patches;
  const newPr="http://tfs.test/tfs/C/P/_git/R/pullrequest/123";
  f.issue.metadata!.pr=JSON.stringify([{repo_key:"R",pr_id:123,pr_url:newPr}]);
  const inspected=await executeRecord("i",true);
  assert.ok("pr_urls" in inspected && "commit_urls" in inspected);
  assert.deepEqual(inspected.pr_urls,[]);
  assert.deepEqual(inspected.commit_urls,saved.commit_urls);
  await assert.rejects(executeRecord("i",true,undefined,[newPr]),/固定补录计划/);
  assert.equal((await recover("delivery")).result,"PASS");
  assert.deepEqual(f.saved(),saved);
  assert.equal(f.attempts,3);
  assert.equal(f.patches,patches);
});


test("record passes business fields to the parent and every task; preserves fixed plan",async t=>{
  const f=mockRecord(t);
  const fields={"RaD.Center":"医院平台-数据平台","System.Tags":"AI-ANALYSIS; Ai处理","System.AreaPath":"P","System.IterationPath":"P\\迭代 0","Microsoft.VSTS.Common.Priority":1,"Microsoft.VSTS.Scheduling.FinishDate":"2026-12-08"};
  const task_fields={"System.Tags":"AI-CODING; Ai处理","Microsoft.VSTS.Scheduling.FinishDate":"2026-12-07"};
  await executeRecord("i",false,{...recordInput,fields,task_fields});
  for(const [key,value] of Object.entries(fields)) assert.equal(f.items[0].fields[key],value);
  for(const task of f.items.slice(1)) for(const [key,value] of Object.entries(task_fields)) assert.equal(task.fields[key],value);
  assert.deepEqual(f.saved().fields,fields);
  assert.deepEqual(f.saved().task_fields,task_fields);
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.attempts,3);
});
test("record rejects managed fields before writes",async t=>{
  const f=mockRecord(t);
  for(const [key,value] of [["fields",{"System.AssignedTo":"other"}],["task_fields",{"Microsoft.VSTS.Scheduling.OriginalEstimate":9}],["fields",{"System.Description":"other"}]] as const) {
    await assert.rejects(executeRecord("i",false,{...recordInput,[key]:value}),/CLI 管理/);
  }
  assert.equal(f.attempts,0);
  assert.equal(f.patches,0);
  assert.deepEqual(f.issue.metadata,{});
});

test("confirmed association is authoritative after the business description changes",async t=>{
  const f=mockRecord(t);
  await executeRecord("i",false,recordInput);
  f.items[0].fields["System.Description"]="人工更新需求描述";
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.attempts,3);
});
test("parent pending remains until association is persisted",async t=>{
  const f=mockRecord(t);f.fail("before-association");
  await assert.rejects(executeRecord("i",false,recordInput),/中断于关联/);
  assert.equal(f.saved().pending_create,0);
  assert.equal(f.issue.metadata!["tfs.id"],undefined);
  assert.equal(f.attempts,1);
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.attempts,3);
  assert.equal(f.saved().pending_create,undefined);
});
test("rejected first task permits only task_fields correction before any child exists",async t=>{
  const f=mockRecord(t);f.fail("reject-task");
  await assert.rejects(executeRecord("i",false,{...recordInput,task_fields:{"System.Tags":"old"}}),/明确拒绝/);
  assert.equal(f.items.length,1);assert.equal(f.saved().pending_create,undefined);
  const attempts=f.attempts;
  await assert.rejects(executeRecord("i",false,{...recordInput,title:"other",task_fields:{"System.Tags":"new"}}),/计划不同/);
  assert.equal(f.attempts,attempts);
  assert.equal((await executeRecord("i",false,{...recordInput,task_fields:{"System.Tags":"new"}})).result,"PASS");
  assert.equal(f.items[1].fields["System.Tags"],"new; AI-CODING; Ai处理");
  assert.equal(f.items[2].fields["System.Tags"],"new; AI-CODING; Ai处理");
  await assert.rejects(executeRecord("i",false,{...recordInput,task_fields:{"System.Tags":"changed"}}),/计划不同/);
});
test("TFS native field normalization does not block confirmed creation",async t=>{
  const f=mockRecord(t);f.fail("normalize-fields");
  assert.equal((await executeRecord("i",false,{...recordInput,fields:{"Microsoft.VSTS.Common.Priority":"1","Microsoft.VSTS.Scheduling.FinishDate":"2026-12-08","System.Tags":"AI-ANALYSIS; Ai处理"}})).result,"PASS");
});
test("TFS accepted business field changes do not become a CLI execution gate",async t=>{
  const f=mockRecord(t);f.fail("wrong-field");
  assert.equal((await executeRecord("i",false,{...recordInput,fields:{"RaD.Center":"医院平台-数据平台"}})).result,"PASS");
  assert.equal(f.items[0].fields["RaD.Center"],"其他中心");
  assert.equal(f.saved().pending_create,undefined);
  assert.equal(f.issue.metadata!["tfs.id"],"100");
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.attempts,3);
});

test("unlinked parent identity query ignores child descriptions containing the same identity",async t=>{
  const f=mockRecord(t);
  const tag=recordIdentity("https://multica.test","w","i");
  f.items.push({id:999,fields:{"System.WorkItemType":"任务","System.TeamProject":"P","System.Description":"Multica Record: "+tag},relations:[]});
  assert.equal((await executeRecord("i",false,recordInput)).result,"PASS");
  assert.equal(f.attempts,3);
});

const supportFields={"Microsoft.VSTS.CMMI.RequirementType":"支持单"};
const supportTaskFields={"Microsoft.VSTS.Common.Discipline":"环境搭建/现场支持"};
const supportInput={title:"现场支持",description:"恢复现场运行",fields:supportFields,task_fields:supportTaskFields,
  tasks:[{summary:"排查",description:"核查日志并定位异常",estimate_hours:2,completed_hours:1.5},
    {summary:"恢复",description:"调整环境并验证",estimate_hours:1}]};

test("支持单无 Commit 补录、工时及幂等恢复",async t=>{
  const f=mockRecord(t);
  const result=await executeRecord("i",false,supportInput);
  assert.equal(result.result,"PASS");
  assert.equal(f.items.length,3);
  assert.equal(f.items[0].fields["Microsoft.VSTS.CMMI.RequirementType"],"支持单");
  assert.equal(f.items[0].fields["System.State"],"已解决");
  for(const item of f.items.slice(1)){
    assert.equal(item.fields["Microsoft.VSTS.Common.Discipline"],"环境搭建/现场支持");
    assert.equal(item.fields["System.State"],"已关闭");
    assert.equal(item.fields[remainingKey],0);
    assert.equal(item.relations.some(x=>x.rel==="ArtifactLink"),false);
  }
  assert.equal(f.items[1].fields[completedKey],1.5);
  assert.equal(f.items[2].fields[completedKey],1);
  assert.deepEqual(f.saved().tasks.map((x:any)=>x.commits),[[],[]]);
  const patches=f.patches;
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.attempts,3);
  assert.equal(f.patches,patches);
});

test("现场支持分类不完整、带 PR/Commit 或非法任务时拒绝写入",async t=>{
  const f=mockRecord(t);
  for(const plan of [
    {...supportInput,fields:{}},
    {...supportInput,task_fields:{}},
    {...supportInput,pr_urls:["http://tfs.test/pr"]},
    {...supportInput,commit_urls:[commitUrl(sha)]},
    {...supportInput,tasks:[{...supportInput.tasks[0],commits:[{repo_key:"R",sha}]}]},
    {...supportInput,tasks:[]},
    {...supportInput,tasks:[{...supportInput.tasks[0],estimate_hours:0}]}
  ]) await assert.rejects(executeRecord("i",false,plan),/分类|交付成果|Commit|任务|estimate_hours/);
  assert.equal(f.attempts,0);
  assert.deepEqual(f.issue.metadata,{});
});

test("支持单部分创建失败可恢复，分类回读异常不关闭任务",async t=>{
  const f=mockRecord(t);f.fail("reject-task");
  await assert.rejects(executeRecord("i",false,supportInput),/明确拒绝/);
  assert.equal(f.items.length,1);
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.items.length,3);
  f.items[1].fields["Microsoft.VSTS.Common.Discipline"]="其他";
  await assert.rejects(recover("delivery"),/分类未回读确认/);
  f.items[1].fields["Microsoft.VSTS.Common.Discipline"]="环境搭建/现场支持";
  f.items[0].fields["Microsoft.VSTS.CMMI.RequirementType"]="功能性的";
  await assert.rejects(recover("delivery"),/分类未回读确认/);
  assert.equal(f.items.length,3);
});

test("正式研发不允许使用无 Commit 校验策略",()=>{
  assert.throws(()=>validateRequirementTaskPlan(supportInput,"- [x] 1. 实现",[],"none"),/仅无代码交付/);
});

test("支持任务创建回读分类异常时立即停止，恢复前不创建下一项",async t=>{
  const f=mockRecord(t);f.fail("wrong-discipline");
  await assert.rejects(executeRecord("i",false,supportInput),/分类未回读确认/);
  assert.equal(f.attempts,2);
  assert.equal(f.items.length,2);
  assert.equal(f.patches,0);
  assert.equal(f.saved().pending_create,1);
  await assert.rejects(recover("delivery"),/分类未回读确认/);
  assert.equal(f.attempts,2);
  f.items[1].fields["Microsoft.VSTS.Common.Discipline"]="环境搭建/现场支持";
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.attempts,3);
  assert.equal(f.saved().pending_create,undefined);
});

test("支持单已登记 PR 拒绝首次补录；固定计划新增 PR 时 Inspect 与恢复一致",async t=>{
  const f=mockRecord(t);
  const pr=JSON.stringify([{repo_key:"R",pr_id:123,pr_url:"http://tfs.test/tfs/C/P/_git/R/pullrequest/123"}]);
  f.issue.metadata!.pr=pr;
  await assert.rejects(executeRecord("i",false,supportInput),/交付成果/);
  assert.equal(f.attempts,0);
  assert.equal(f.issue.metadata!["tfs.record_plan"],undefined);
  delete f.issue.metadata!.pr;
  await executeRecord("i",false,supportInput);
  const saved=f.saved(), patches=f.patches;
  assert.equal((await executeRecord("i",true)).result,"PASS");
  f.issue.metadata!.pr=pr;
  await assert.rejects(executeRecord("i",true),/交付成果/);
  await assert.rejects(recover("delivery"),/交付成果/);
  assert.deepEqual(f.saved(),saved);
  assert.equal(f.attempts,3);
  assert.equal(f.patches,patches);
});

for(const kind of ["lost-parent","lost-task"] as const) test("支持单未知创建："+kind+" 未回读前不重发",async t=>{
  const f=mockRecord(t);f.fail(kind);
  await assert.rejects(executeRecord("i",false,supportInput),/POST 结果未知/);
  assert.equal(f.saved().pending_create,kind==="lost-parent"?0:1);
  const attempts=f.attempts;
  await assert.rejects(recover("delivery"),/禁止/);
  assert.equal(f.attempts,attempts);
  f.hidden.clear();
  assert.equal((await recover("delivery")).result,"PASS");
  assert.equal(f.attempts,3);
  assert.equal(f.saved().pending_create,undefined);
});

test("支持单固定计划不得变更分类；普通业务字段仍可修正",async t=>{
  const f=mockRecord(t);f.fail("reject-task");
  await assert.rejects(executeRecord("i",false,supportInput),/明确拒绝/);
  const attempts=f.attempts;
  await assert.rejects(executeRecord("i",false,{...supportInput,task_fields:{}}),/分类/);
  assert.equal(f.attempts,attempts);
  assert.equal((await executeRecord("i",false,{...supportInput,task_fields:{...supportTaskFields,"System.Tags":"changed"}})).result,"PASS");
  assert.equal(f.items[1].fields["System.Tags"],"changed; AI-CODING; Ai处理");
});

test("支持单已有计划外 Commit 时不创建或收口后续任务",async t=>{
  const f=mockRecord(t);f.fail("lost-task");
  await assert.rejects(executeRecord("i",false,supportInput),/POST 结果未知/);
  f.hidden.clear();
  f.items[1].relations.push({rel:"ArtifactLink",url:commitArtifactUrl({...repo,sha})});
  const attempts=f.attempts;
  await assert.rejects(recover("delivery"),/计划外 Commit/);
  assert.equal(f.attempts,attempts);
  assert.equal(f.patches,0);
});

const requirement = {mode:"requirement",title:"失败重试",description:"支持配置重试间隔"};
const analysisKey = "Winning.Demand.Analysis";
const proposal = {mode:"requirement",fields:{[analysisKey]:"<p>由调度服务控制重试。</p>"}};

test("需求登记只建已建议父项，忽略交付信息，重复执行不写入",async t=>{
  const f=mockRecord(t);
  f.issue.status="backlog";
  f.issue.metadata!.pr="未完成的交付信息";
  await executeRecord("i",true);
  assert.equal(f.attempts,0);
  const result=await executeRecord("i",false,requirement);
  assert.ok("tasks" in result);
  assert.deepEqual(result.tasks,[]);
  assert.equal(f.issue.status,"backlog");
  assert.equal(f.issue.assignee_id,"engineer");
  assert.equal(f.issue.metadata!.source,"issue");
  assert.equal(f.issue.metadata!["tfs.id"],"100");
  assert.deepEqual(f.saved(),{mode:"requirement",type:"需求",project:"P",parent_id:100});
  const fields=f.items[0].fields;
  assert.equal(fields["System.State"],"已建议");
  assert.equal(fields["System.AssignedTo"],"WINNING\\li_lei");
  assert.ok(isRecordedTfsItem(fields));
  for(const key of [analysisKey,estimateKey,remainingKey,completedKey,"Microsoft.VSTS.Scheduling.FinishDate"]) assert.equal(fields[key],undefined);
  for(const status of ["todo","in_progress","analysis_review","blocked","in_review","done"]){
    f.issue.status=status;
    await executeRecord("i",true,undefined,undefined,undefined,"requirement");
    await executeRecord("i",false,requirement);
  }
  await recover("requirement");
  assert.equal(f.attempts,1);
  assert.equal(f.patches,0);
});

test("已确认方案与需求一起创建，后续明确补录复用原父项并保持成果约束",async t=>{
  const f=mockRecord(t);
  f.issue.status="in_progress";
  await executeRecord("i",false,{...requirement,...proposal});
  const fields=f.items[0].fields;
  assert.equal(fields[analysisKey],proposal.fields[analysisKey]);
  assert.equal(fields["System.State"],"已建议");
  assert.equal(f.patches,0);
  const delivery={mode:"delivery",tasks:recordInput.tasks,commit_urls:recordInput.commit_urls};
  await assert.rejects(executeRecord("i",false,delivery),/in_review/);
  f.issue.status="done";
  await assert.rejects(executeRecord("i",false,recordInput),/mode=delivery/);
  await assert.rejects(executeRecord("i",false,{...delivery,tasks:[]}));
  assert.equal(f.saved().mode,"requirement");
  assert.equal(f.items.length,1);
  const inspection=await executeRecord("i",true,undefined,undefined,recordInput.commit_urls,"delivery");
  assert.ok("commits" in inspection && inspection.commits.length===2);
  await executeRecord("i",false,delivery);
  assert.equal("description" in f.saved(),false);
  await recover("delivery");
  assert.equal(f.items.length,3);
  assert.equal(fields["System.Title"],requirement.title);
  assert.equal(fields[analysisKey],proposal.fields[analysisKey]);
  assert.equal(fields["System.State"],"已解决");
  await assert.rejects(executeRecord("i",false,requirement),/已有成果补录计划/);
});

test("补充方案仅更新空白分析，保护人工内容、版本及状态",async t=>{
  const f=mockRecord(t);
  await executeRecord("i",false,requirement);
  const fields=f.items[0].fields;
  fields["System.State"]="活动";
  f.fail("revision");
  await assert.rejects(executeRecord("i",false,proposal),/409/);
  assert.equal(fields[analysisKey],undefined);
  f.fail(undefined);
  const before={...fields};
  await executeRecord("i",false,proposal);
  await executeRecord("i",false,proposal);
  assert.deepEqual(fields,{...before,...proposal.fields});
  fields[analysisKey]="人工维护的内容";
  await assert.rejects(executeRecord("i",false,proposal),/不自动覆盖/);
  assert.equal(fields[analysisKey],"人工维护的内容");
  assert.equal(f.patches,2);
  assert.equal(f.attempts,1);
});

test("需求登记拒绝任务、工时、交付参数、非独立来源及非法状态",async t=>{
  const f=mockRecord(t);
  for(const extra of [{tasks:[]},{task_fields:{}},{estimate_hours:1},{pr_urls:[]},{commit_urls:[]},
    {fields:{"System.State":"活动"}},{fields:{[completedKey]:3}},{description:"超".repeat(3000)},{mode:"unknown"}]){
    await assert.rejects(executeRecord("i",false,{...requirement,...extra}));
  }
  f.issue.metadata!.source="tfs";
  await assert.rejects(executeRecord("i",false,requirement),/正式 TFS/);
  f.issue.metadata={};
  f.issue.status="cancelled";
  await assert.rejects(executeRecord("i",false,requirement),/状态/);
  assert.equal(f.attempts,0);
  assert.deepEqual(f.issue.metadata,{});
});

test("需求登记未知创建优先恢复，无重复 POST 或跨模式补录",async t=>{
  const f=mockRecord(t);
  f.fail("lost-parent");
  await assert.rejects(executeRecord("i",false,requirement),/结果未知/);
  assert.equal(f.saved().pending_create,0);
  await assert.rejects(recover("requirement"),/禁止再次创建/);
  f.hidden.clear();
  await assert.rejects(executeRecord("i",false,{...recordInput,mode:"delivery"}),/恢复需求登记/);
  await recover("requirement");
  assert.equal(f.issue.metadata!["tfs.id"],"100");
  assert.equal(f.attempts,1);
  assert.equal(f.patches,0);
});

test("需求登记不自动补日期，初始状态异常保留关联且不强制回退",async t=>{
  const f=mockRecord(t);
  f.fail("date");
  await assert.rejects(executeRecord("i",false,requirement),/明确拒绝/);
  assert.equal(f.attempts,1);
  f.fail("state");
  await assert.rejects(executeRecord("i",false,requirement),/初始状态/);
  assert.equal(f.issue.metadata!["tfs.id"],"100");
  await assert.rejects(recover("requirement"),/初始状态/);
  await assert.rejects(executeRecord("i",false,requirement),/初始状态/);
  assert.equal(f.saved().title,requirement.title);
  assert.equal(f.items.length,1);
  assert.equal(f.patches,0);
});

test("需求创建丢失方案：保留完整计划，恢复只补空白分析并确认后精简",async t=>{
  const f=mockRecord(t);
  f.fail("drop-analysis");
  await assert.rejects(executeRecord("i",false,{...requirement,...proposal}),/未回读确认/);
  assert.equal(f.issue.metadata!["tfs.id"],"100");
  assert.equal(f.saved().pending_create,undefined);
  assert.equal(f.saved().fields[analysisKey],proposal.fields[analysisKey]);
  await assert.rejects(recover("delivery"),/恢复模式/);
  await assert.rejects(executeRecord("i",false,{mode:"delivery",...recordInput}),/恢复需求登记/);
  f.items[0].fields[analysisKey]="人工方案";
  await assert.rejects(recover("requirement"),/不自动覆盖/);
  assert.equal(f.patches,0);
  delete f.items[0].fields[analysisKey];
  f.fail("revision");
  await assert.rejects(recover("requirement"),/409/);
  assert.deepEqual(f.saved().fields,proposal.fields);
  f.fail(undefined);
  await recover("requirement");
  assert.equal(f.items[0].fields[analysisKey],proposal.fields[analysisKey]);
  assert.equal(f.saved().parent_id,100);
  assert.equal(f.saved().fields,undefined);
  assert.equal(f.attempts,1);
});

test("已有成果待恢复：需求 Inspect、跨模式恢复和无模式恢复均无副作用",async t=>{
  const f=mockRecord(t);
  f.fail("lost-task");
  await assert.rejects(executeRecord("i",false,recordInput),/结果未知/);
  f.hidden.clear();
  const saved=f.saved();
  await assert.rejects(executeRecord("i",true,undefined,undefined,undefined,"requirement"),/已有成果补录计划/);
  await assert.rejects(recover("requirement"),/恢复模式/);
  await assert.rejects(executeRecord("i",false),/须指定 --mode/);
  assert.deepEqual(f.saved(),saved);
  assert.equal(f.attempts,2);
  assert.equal(f.patches,0);
  assert.equal(f.items[0].fields["System.State"],"已建议");
  await recover("delivery");
  assert.equal(f.items.length,3);
  assert.equal(f.items[0].fields["System.State"],"已解决");
});

test("复用需求只允许相同输入或补充方案，混入其他变更不写入",async t=>{
  const f=mockRecord(t);
  const original={...requirement,fields:{"RaD.Center":"A"}};
  await executeRecord("i",false,original);
  await executeRecord("i",false,original);
  for (const change of [{title:"新标题"},{description:"新正文"},{fields:{...proposal.fields,"RaD.Center":"B"}}]) {
    await assert.rejects(executeRecord("i",false,{...proposal,...change}),/不支持修改/);
  }
  assert.equal(f.patches,0);
  assert.equal(f.attempts,1);
  assert.equal(f.items[0].fields[analysisKey],undefined);
  f.items[0].fields[analysisKey]="<b>一 需求描述</b><br>背景描述[概述背景及需要解决的问题或目的]：<br><br><b>二 需求分析</b><br>1修改版本：<br>2模块[DLL、函数]：<br>3功能分析<br>功能描述[按模块详细描述改造功能点]:<br>";
  await executeRecord("i",false,proposal);
  assert.equal(f.items[0].fields[analysisKey],proposal.fields[analysisKey]);
});

test("复用已登记支持单：按父项真实分类补录并恢复，无需再次提交父项内容",async t=>{
  const f=mockRecord(t);
  await executeRecord("i",false,{...requirement,fields:supportFields});
  await executeRecord("i",false,{mode:"delivery",tasks:supportInput.tasks,task_fields:supportTaskFields});
  await recover("delivery");
  assert.equal(f.attempts,3);
  assert.equal(f.saved().description,undefined);
  assert.deepEqual(f.saved().fields,supportFields);
});
