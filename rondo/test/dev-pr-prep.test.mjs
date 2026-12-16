import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { validatePrFacts, prCheckFacts } from "../dist/commands/pr/prepare.js";
import { validateChangeDelivery } from "../dist/commands/openspec/change-completion.js";
import { verifyAndExecuteValidation, ValidationCommandError } from "../dist/commands/pr/validation.js";
const valid=()=>({validation:{command:[process.execPath,"-e","process.exit(0)"],summary:"actual validation"},code_review:{result:"PASS",summary:"review"},blockers:[],description:"professional description"});
test("common Facts enforce actual command for Requirement, allow Bug evidence-only",()=>{
  assert.deepEqual(validatePrFacts(valid(),false).code_review.findings,[]);
  const f=valid();delete f.validation.command;
  assert.throws(()=>validatePrFacts(f,false),/command/);
  assert.throws(()=>validatePrFacts(f,true),/PASS/);
  f.validation.result="PASS";
  assert.doesNotThrow(()=>validatePrFacts(f,true));
  assert.equal(validatePrFacts(valid(),false).validation.result,undefined);
  assert.equal(validatePrFacts(valid(),true).validation.result,undefined);
  for(const bad of [null,[],[""],["node",42]]) {f.validation.command=bad;assert.throws(()=>validatePrFacts(f,true),/command/);}
});
test("PR description accepts 200 Unicode code points unchanged and rejects 201 before validation",()=>{
  const description = "验".repeat(198) + "A🚀";
  for (const bug of [false, true]) {
    assert.equal(validatePrFacts({...valid(), description}, bug).description, description);
    assert.throws(() => validatePrFacts({...valid(), description: description + "改"}, bug), /200/);
  }
});
test("Requirement stores only executed checks and unresolved risk details",()=>{
  const input = valid();
  input.validation.command.push("x".repeat(9000));
  input.code_review.findings = [
    {resolved:true, blocking:true, summary:"resolved"},
    {blocking:false, risk_note:"known", summary:"detail"},
    {blocking:false, risk_ref:"run:123"},
  ];
  const facts = validatePrFacts(input, false);
  const checks = prCheckFacts(facts, false, 0);
  assert.deepEqual(checks, {
    local_validation:{result:"PASS",exit_code:0},
    code_review:{result:"PASS",findings:[{blocking:false,risk_note:"known"},{blocking:false,risk_ref:"run:123"}]},
  });
  assert.deepEqual(prCheckFacts(facts,false,9).local_validation,{result:"FAIL",exit_code:9});
  const sha = "a".repeat(40);
  const entry = {repo_key:"biz",repo_url:"http://tfs.test/tfs/C/P/_git/biz",source_branch:"feature/12",
    target_branch:"main",candidate_commit:sha,title:"change",description:input.description,...checks};
  const gate = overrides => validateChangeDelivery([{...entry,...overrides}],["biz"],12);
  assert.deepEqual(gate({}),{biz:sha});
  assert.deepEqual(gate(prCheckFacts(validatePrFacts(valid(),false),false,0)),{biz:sha});
  for (const local_validation of [{result:"PASS"},{result:"PASS",exit_code:9},{result:"FAIL",exit_code:0}])
    assert.throws(()=>gate({local_validation}),/验证/);
  for (const code_review of [undefined,{result:"FAIL"},{result:"PASS",findings:null},{result:"PASS",findings:[{blocking:false}]}])
    assert.throws(()=>gate({code_review}),/Review/);
});
test("双仓 Requirement 含 200 字描述和收口事实的字符串 Metadata 在 8 KiB 内", () => {
  const base = "https://tfs.test/tfs/Collection/Project/_git/";
  const source = {repo_url:base+"root", branch:"main", commit:"a".repeat(40), change_ref:"localization-42"};
  const at = "2026-12-01T00:00:00Z";
  const repos = ["example-platform-web", "example-platform-service"];
  const prs = repos.map((repo_key, i) => {
    const input = valid();
    input.description = "验".repeat(200);
    input.validation.command.push("x".repeat(9000));
    input.code_review.findings = [{blocking:false, risk_note:"旧词条缺译，超出本次范围"}];
    const facts = validatePrFacts(input, false);
    return {repo_key, repo_url:base+repo_key, source_branch:"feature/42", target_branch:"main",
      candidate_commit:String(i+1).repeat(40), title:"补齐本地化资源", description:facts.description,
      ...prCheckFacts(facts, false, 0), pr_id:100+i, pr_url:base+repo_key+"/pullrequest/"+(100+i)};
  });
  validateChangeDelivery(prs, repos, 42);
  const tasks = prs.map(({repo_key, candidate_commit}, i) => ({
    summary:repo_key+" 资源更新", estimate_hours:1, source_refs:["1."+(i+1)], commits:[{repo_key, sha:candidate_commit}],
  }));
  const md = {
    source:"tfs", "tfs.id":"42", "tfs.type":"需求", "tfs.url":"https://tfs.test/tfs/Collection/Project/_workitems/edit/42",
    "tfs.body_at":at, "tfs.changed_at":at, "analysis.change_kind":"corrective", "analysis.gate.result":"PASS",
    "analysis.source":JSON.stringify(source),
    "analysis.human_approval":JSON.stringify({source, decision:"approved", comment_ref:"approved", by:"human", at, verify_agent_required:false}),
    "dev.publication":JSON.stringify({analysis_source:source, commit:"b".repeat(40)}),
    pr:JSON.stringify(prs),
    "finalize.pending":JSON.stringify({recorded_at:at, prepared_change_ref:source.change_ref,
      event_keys:prs.map(p=>"I-1#"+p.repo_key+"#"+p.pr_id+"#completed")}),
    "delivery.tfs_task_plan":JSON.stringify({tasks}), "delivery.tfs_written":"true",
  };
  const bytes = Buffer.byteLength(JSON.stringify(md));
  assert.ok(bytes <= 8192, "Metadata: "+bytes+" bytes");
});
test("public PR Facts reject FAIL, unresolved blockers and nonblocking risk without evidence",()=>{
  for(const f of [
    {...valid(),validation:{...valid().validation,result:"FAIL"}},
    {...valid(),blockers:["unresolved"]},
    {...valid(),description:""},
    {...valid(),code_review:{...valid().code_review,findings:[{blocking:false,resolved:false}]}},
    {...valid(),code_review:{...valid().code_review,findings:[{blocking:true,resolved:false}]}}
  ]) assert.throws(()=>validatePrFacts(f,false));
  assert.doesNotThrow(()=>validatePrFacts({...valid(),code_review:{...valid().code_review,findings:[{blocking:false,risk_note:"known"}]}},false));
});
test("validation executes in exact authorized Git checkout, rejects failure, changes and sibling checkout",t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),"rondo-pr-validation-")));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,"repo"),other=join(dir,"other");mkdirSync(root);mkdirSync(other);
  const url="http://tfs.test/tfs/C/P/_git/biz";
  const git=(cwd,...args)=>execFileSync("git",args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  git(root,"init");git(root,"remote","add","origin",url);writeFileSync(join(root,"a.txt"),"old");git(root,"add",".");git(root,"-c","user.name=test","-c","user.email=test@example.com","commit","-m","fixture");
  const sha=git(root,"rev-parse","HEAD");
  assert.doesNotThrow(()=>verifyAndExecuteValidation(root,root,url,sha,[process.execPath,"-e","process.exit(0)"]));
  assert.throws(()=>verifyAndExecuteValidation(root,root,url,sha,[process.execPath,"-e","process.exit(7)"]),e=>e instanceof ValidationCommandError && e.exitCode===7);
  assert.throws(()=>verifyAndExecuteValidation(root,root,url,sha,[process.execPath,"-e","console.log('x'.repeat(3000)+'\\ncompiler failure');console.error('y'.repeat(3000)+'\\nreactor failure');process.exitCode=7"]),e=>{
    assert.ok(e instanceof ValidationCommandError);
    assert.equal(e.exitCode,7);
    assert.match(e.message,/stdout:.*compiler failure/s);
    assert.match(e.message,/stderr:.*reactor failure/s);
    assert.ok(e.message.length<4200);
    return true;
  });
  assert.throws(()=>verifyAndExecuteValidation(root,other,url,sha,[process.execPath,"-e","process.exit(0)"]),/目录/);
  assert.throws(()=>verifyAndExecuteValidation(root,root,url,sha,[process.execPath,"-e","require('fs').writeFileSync('a.txt','changed')"]),/发生变化/);
});

test("Requirement Gate rejects a failed participating repo even when another repo passed",()=>{
  const sha="a".repeat(40), repoUrl="http://tfs.test/tfs/C/P/_git/";
  const entry=key=>({repo_key:key,repo_url:repoUrl+key,source_branch:"feature/12",target_branch:"main",candidate_commit:sha,title:"change",description:"review",local_validation:{result:"PASS",source:"rondo pr prepare",exit_code:0,candidate_commit:sha,summary:"test",command:["npm","test"]},code_review:{result:"PASS",candidate_commit:sha,summary:"review",findings:[]}});
  const a=entry("a"), b=entry("b");
  assert.throws(()=>validateChangeDelivery([a,{...b,local_validation:{...b.local_validation,result:"FAIL",exit_code:9}}],["a","b"],12),/实际执行验证结果/);
  assert.deepEqual(validateChangeDelivery([a,b],["a","b"],12),{a:sha,b:sha});
});
