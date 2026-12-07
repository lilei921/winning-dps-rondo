import { test } from "node:test";
import assert from "node:assert/strict";
import { assertRecordIssue, normalizeRecordPlan, parseDirectCommitUrl } from "./record.js";
import { recordIdentity, isRecordedTfsItem } from "./record-identity.js";
const sha="a".repeat(40), repo={project:"P",repo:"R",projectId:"p",repoId:"r"};
const available=[{repo_key:"R",sha,repo,message:"",changed_paths:["a.ts"]}];
const input={type:"需求",title:"优化",description:"已实现",assigned_to:"developer",tasks:[{summary:"实现",description:"真实研发内容",estimate_hours:2,commits:[{repo_key:"R",sha}]}]};
test("record requires done independent issue",()=>{
  assert.doesNotThrow(()=>assertRecordIssue({id:"i",status:"done",metadata:{}}));
  assert.doesNotThrow(()=>assertRecordIssue({id:"i",status:"done",metadata:{source:"issue"}}));
  assert.throws(()=>assertRecordIssue({id:"i",status:"done",metadata:{source:"other"}}));
  for(const metadata of [{source:"tfs"},{"finalize.pending":"{}"},{"delivery.tfs_written":"true"},{"tfs.id":"42"}] as Record<string,string>[]) assert.throws(()=>assertRecordIssue({id:"i",status:"done",metadata}));
  assert.throws(()=>assertRecordIssue({id:"i",status:"in_progress",metadata:{}}));
});
test("record tasks can omit commits; linked commits remain exclusive",()=>{
  const plan=normalizeRecordPlan(input,"P",available,[]);
  assert.equal(plan.tasks[0].estimate_hours,2);
  assert.deepEqual(plan.tasks[0].source_refs,[]);
  assert.throws(()=>normalizeRecordPlan(input,"P",[],[]));
  const noCommit=normalizeRecordPlan({...input,tasks:[{summary:"调查",description:"核实数据",estimate_hours:8,completed_hours:6}]},"P",[],[]);
  assert.deepEqual(noCommit.tasks[0].commits,[]);
  assert.equal(noCommit.tasks[0].completed_hours,6);
  assert.throws(()=>normalizeRecordPlan({...input,tasks:[]},"P",available,[]));
  assert.throws(()=>normalizeRecordPlan({...input,tasks:[input.tasks[0],{...input.tasks[0],summary:"other"}]},"P",available,[]));
  assert.deepEqual(normalizeRecordPlan({...input,type:"Bug",tasks:[]},"P",[],[]).tasks,[]);
  assert.equal(normalizeRecordPlan({...input,tasks:[{...input.tasks[0],completed_hours:3}]},"P",available,[]).tasks[0].completed_hours,3);
});
test("stable source tag excludes reverse sync without matching unrelated tags",()=>{
  const a=recordIdentity("https://host/","w","i");
  assert.equal(a,recordIdentity("https://host","w","i"));
  assert.notEqual(a,recordIdentity("https://host","other","i"));
  assert.equal(isRecordedTfsItem({"System.Tags":"other; "+a}),true);
  assert.equal(isRecordedTfsItem({"System.Tags":"Multica-Record"}),true);
  assert.equal(isRecordedTfsItem({"System.Tags":"Multica-Record-other"}),false);
});

test("direct commit URL requires exact collection and full SHA",()=>{
  const base="http://tfs:8080/tfs/C";
  assert.deepEqual(parseDirectCommitUrl(base+"/P/_git/R/commit/"+sha,base),{project:"P",repository:"R",sha});
  assert.equal(parseDirectCommitUrl(base+"/P/_git/R/commit/123",base),null);
  assert.equal(parseDirectCommitUrl("http://other/P/_git/R/commit/"+sha,base),null);
});
