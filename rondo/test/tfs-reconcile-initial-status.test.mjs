// initial_status 配置驱动回归：backlog 停放；todo 仅在初始化收口后发一次启动信号。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("./mock-sync-entry.mjs", import.meta.url));
const MOCK_MULTICA = fileURLToPath(new URL("./mock-multica.cjs", import.meta.url));

/** 构造一轮 reconcile 的临时环境；initial_status 缺省表示配置不写该字段。 */
function fixture(t, initialStatus) {
  const dir = mkdtempSync(join(tmpdir(), "rondo-initial-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const queryFile = join(dir, "query.json"), statePath = join(dir, "state.json");
  const callsFile = join(dir, "calls.jsonl");
  writeFileSync(queryFile, JSON.stringify([{
    id: 265137, type: "Bug", title: "自动推进用例", url: "http://tfs/wi/265137",
    state: "活动", changedDate: "2026-11-23T08:00:00Z", fields: {}, attachments: [],
  }]));
  writeFileSync(statePath, JSON.stringify({ agents_list: [{ id: "agent-wayfinder", name: "Wayfinder Agent" }] }));
  chmodSync(MOCK_MULTICA, 0o755);
  return {
    state() { return JSON.parse(readFileSync(statePath, "utf8")); },
    setState(value) { writeFileSync(statePath, JSON.stringify(value)); },
    setRows(value) { writeFileSync(queryFile,JSON.stringify(value)); },
    setFields(fields) { const rows=JSON.parse(readFileSync(queryFile,"utf8")); rows[0].fields=fields; rows[0].changedDate="2026-12-07T00:00:00Z"; writeFileSync(queryFile,JSON.stringify(rows)); },
    run() {
      writeFileSync(callsFile, "");
      const r = spawnSync(process.execPath, [CLI, "workitem", "sync-issue", "--wiql", "SELECT [System.Id] FROM workitems", ...(initialStatus === undefined ? [] : ["--initial-status", initialStatus])], {
        encoding: "utf8",
        env: { ...process.env, MULTICA_WORKSPACE_ID: "ws-test", MULTICA_SERVER_URL: "https://mock-multica", MULTICA_CLI_PATH: MOCK_MULTICA, RONDO_PROJECT_TITLE: "Sync Project", MOCK_STATE: statePath, MOCK_TFS_QUERY_FILE: queryFile, MOCK_SYNC_CALLS_FILE: callsFile },
      });
      assert.equal(r.error, undefined);
      return {
        exit: r.status, result: JSON.parse(r.stdout), stderr: r.stderr,
        calls: readFileSync(callsFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)),
      };
    },
  };
}

const statusCalls = r => r.calls.filter(a => a[0] === "issue" && a[1] === "status");
const issueOf = f => Object.values(f.state().issues)[0];

test("initial_status=backlog：新建停放 backlog，重跑不激活也不重复写入", t => {
  const f = fixture(t, "backlog");
  const first = f.run();
  assert.equal(first.exit, 0, first.stderr);
  assert.equal(issueOf(f).status, "backlog");
  assert.equal(statusCalls(first).length, 0);

  const again = f.run();
  assert.equal(again.exit, 0, again.stderr);
  assert.equal(again.result.skipped.length, 1);
  assert.equal(statusCalls(again).length, 0);
});

test("initial_status=todo：创建仍 backlog，收口后恰好一次启动信号，重跑不再发", t => {
  const f = fixture(t, "todo");
  const first = f.run();
  assert.equal(first.exit, 0, first.stderr);
  const created = first.calls.find(a => a[0] === "issue" && a[1] === "create");
  assert.equal(created[created.indexOf("--status") + 1], "backlog", "不能在初始化完成前启动");
  assert.equal(issueOf(f).status, "todo");

  // 启动信号不带 --no-start；一次同步只发一次
  const statuses = statusCalls(first);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0][3], "todo");
  assert.ok(!statuses[0].includes("--no-start"));

  const again = f.run();
  assert.equal(again.exit, 0, again.stderr);
  assert.equal(again.result.skipped.length, 1);
  assert.equal(statusCalls(again).length, 0, "已有 Issue 不得重复激活");
  assert.equal(issueOf(f).status, "todo");
});

test("非法 initial_status 整体拒绝，未创建 Issue", t => {
  const f = fixture(t, "in_progress");
  const r = f.run();
  assert.equal(r.exit, 3, r.stderr);
  assert.equal(r.result.result, "UNKNOWN");
  assert.equal(f.state().issues, undefined);
});

test("补录父项即使还未登记 Issue 关联也不反向创建 Issue", t=>{
  const f=fixture(t,"todo");
  f.setFields({"System.Description":"<p>Multica Issue: I-1</p><p>Multica Issue ID: i</p><p>Multica-Record-"+"a".repeat(64)+"</p>","System.Tags":"AI-ANALYSIS; Ai处理"});
  const r=f.run();
  assert.equal(r.exit,0,r.stderr);
  assert.equal(r.result.created.length,0);
  assert.equal(r.result.skipped.length,1);
  assert.equal(f.state().issues,undefined);
  assert.equal(statusCalls(r).length,0);
});
test("已建议的登记需求在关联前后都不反向启动研发",t=>{
  const f=fixture(t,"todo");
  const url="http://tfs/wi/265137";
  const row={id:265137,type:"需求",title:"失败重试",state:"已建议",changedDate:"2026-12-28T08:00:00Z",url,attachments:[],
    fields:{"System.Description":"Multica Issue: I-1\nMultica Issue ID: i\nMultica-Record-"+"a".repeat(64)}};
  f.setRows([row]);
  const pending=f.run();
  assert.equal(pending.exit,0,pending.stderr);
  assert.equal(pending.result.skipped.length,1);
  assert.equal(f.state().issues,undefined);
  const issue={id:"i",identifier:"I-1",status:"todo",description:"原始需求",metadata:{source:"issue","tfs.id":"265137","tfs.url":url,"tfs.type":"需求"}};
  f.setState({...f.state(),issues:{"I-1":issue}});
  f.setRows([{...row,fields:{"System.Description":"人工修改描述"}}]);
  const linked=f.run();
  assert.equal(linked.exit,0,linked.stderr);
  assert.equal(linked.result.skipped.length,1);
  assert.deepEqual(f.state().issues,{"I-1":issue});
  assert.equal(statusCalls(linked).length,0);
});

test("已有非 TFS 来源关联不覆盖原始正文",t=>{
  const f=fixture(t,"backlog");
  assert.equal(f.run().exit,0);
  const s=f.state();
  const issue=Object.values(s.issues)[0];
  issue.metadata.source="issue";
  issue.description="原始独立 Issue";
  issue.status="done";
  f.setState(s);
  f.setFields({"System.Description":"新 TFS 正文"});
  const r=f.run();
  assert.equal(r.exit,0,r.stderr);
  assert.equal(r.result.skipped.length,1);
  assert.equal(r.result.updated.length,0);
  assert.equal(issueOf(f).description,"原始独立 Issue");
  assert.equal(issueOf(f).status,"done");
  assert.equal(issueOf(f).metadata.source,"issue");
});

test("补录项不占用 50 项同步额度",t=>{
  const f=fixture(t,"backlog");
  const rows=Array.from({length:51},(_,i)=>({id:i+1,type:"Bug",title:"工作项 "+i,url:"http://tfs/wi/"+(i+1),state:"活动",changedDate:"2026-12-07T00:00:00Z",fields:i<50?{"System.Description":"Multica Issue: I-1\nMultica Issue ID: i\nMultica-Record-"+"a".repeat(64)}:{},attachments:[]}));
  f.setRows(rows);
  const r=f.run(); assert.equal(r.exit,0,r.stderr);assert.equal(r.result.skipped.length,50);assert.equal(r.result.created.length,1);
});

test("Workspace 内其他 Project 的已关联独立 Issue 以 source 为准，不创建或覆盖",t=>{
  const f=fixture(t,"todo");
  f.setState({...f.state(),issues:{"I-1":{id:"independent",identifier:"I-1",project_id:"other-project",status:"done",description:"原始独立 Issue",metadata:{source:"issue","tfs.id":"265137","tfs.url":"http://tfs/wi/265137"}}}});
  f.setFields({"System.Description":"人工修改后的 TFS 描述"});
  const r=f.run();
  assert.equal(r.exit,0,r.stderr);assert.equal(r.result.skipped.length,1);assert.equal(r.result.created.length,0);assert.equal(r.result.updated.length,0);
  assert.equal(issueOf(f).description,"原始独立 Issue");
  assert.ok(r.calls.filter(a=>a[0]==="issue"&&a[1]==="list").every(a=>!a.includes("--project")));
});
test("已关联的 TFS 来源优先于正文中的补录身份",t=>{
  const f=fixture(t,"backlog");
  assert.equal(f.run().exit,0);
  f.setFields({"System.Description":"Multica Issue: I-1\nMultica Issue ID: i\nMultica-Record-"+"a".repeat(64)});
  const r=f.run();
  assert.equal(r.exit,0,r.stderr);assert.equal(r.result.updated.length,1);assert.equal(r.result.created.length,0);
  assert.equal(issueOf(f).metadata.source,"tfs");
});

test("same tfs.id with a different TFS URL is an association conflict",t=>{
  const f=fixture(t,"todo");
  f.setState({...f.state(),issues:{"I-1":{id:"independent",identifier:"I-1",project_id:"other-project",status:"done",description:"原始独立 Issue",metadata:{source:"issue","tfs.id":"265137","tfs.url":"http://other-tfs/wi/265137"}}}});
  const r=f.run();
  assert.equal(r.exit,3,r.stderr);assert.match(r.result.reason,/TFS URL 冲突/);
  assert.equal(r.result.created.length,0);assert.equal(r.result.updated.length,0);
  assert.equal(issueOf(f).description,"原始独立 Issue");
});
test("associated TFS source requires a confirmed target Project",t=>{
  const f=fixture(t,"backlog");
  assert.equal(f.run().exit,0);
  const s=f.state();delete Object.values(s.issues)[0].project_id;f.setState(s);
  const r=f.run();assert.equal(r.exit,3,r.stderr);assert.match(r.result.reason,/Project/);assert.equal(r.result.updated.length,0);
});
test("missing source with a complete record identity must not be classified as TFS",t=>{
  const f=fixture(t,"backlog");
  assert.equal(f.run().exit,0);
  const s=f.state();delete Object.values(s.issues)[0].metadata.source;f.setState(s);
  f.setFields({"System.Description":"Multica Issue: I-1\nMultica Issue ID: i\nMultica-Record-"+"a".repeat(64)});
  const r=f.run();assert.equal(r.exit,3,r.stderr);assert.match(r.result.reason,/缺少 source/);assert.equal(r.result.updated.length,0);
  assert.equal(issueOf(f).metadata.source,undefined);
});
