const test = require("node:test");
const assert = require("node:assert/strict");
const board = require("./app.js");

test("personal inbox respects assignments, drafts, aliases and blockers", () => {
  const data = { viewer_login: "Me", viewer_alias: "dev",
    prs: [{ reviewers: ["ME"] }, { reviewers: ["me"], is_draft: true },
      { author: "dev", ci_state: "ERROR", review_decision: "CHANGES_REQUESTED" }],
    issues: [{ author: "me" }, { assignees: ["me"] }],
    task_board: { tasks: [{ owner: "me", unmet_blockers: ["T-001"] },
      { owner: "me", effective_status: "completed" }] } };
  assert.deepEqual(board.personalInbox(data).map(r => r.label),
    ["等待 T-001", "待我评审", "CI 失败 · 需修改", "指派给我"]);
  assert.deepEqual(board.personalInbox({}), []);
});

test("load resolves configured aliases regardless of GitHub login case", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ data: {
    viewer: { login: "Me" },
    repository: { object: { text: '{"aliases":{"me":"dev"},"projects":{"enabled":false}}' } },
    organization: { repositories: { nodes: [] } }
  } }));
  const d = await board.collectOrgBoard({token:"mock", org:"sample", configRepo:"settings", configPath:"main:board.config.json", fetchImpl});
  assert.equal(d.viewer_alias, "dev");
});

test("help and watch participation is reversible without changing ownership", () => {
  const t = {owner:"Dev", status:"in_progress"};
  const apply = (action, me, text) => Object.assign(t, board.supportUpdate(t, action, me, text));
  assert.equal(board.supportUpdate(t, "request", "other", "test"), null);
  apply("request", "dev", "test");
  apply("assist", "other");
  apply("watch", "Other");
  const inbox = () => board.personalInbox({ viewer_login:"other", task_board:{tasks:[{raw:t, owner:t.owner}]} });
  assert.equal(inbox()[0].label, "我在协助");
  apply("resolve", "dev");
  assert.equal(inbox()[0].label, "我关注的");
  apply("watch", "other");
  assert.deepEqual(inbox(), []);
  assert.equal(t.owner, "Dev");
});

test("support accepts configured aliases and rejects missing identity", () => {
  const t = {owner:"Dev", watchers:["dev"]};
  assert.equal(board.supportUpdate(t,"watch",null), null);
  assert.deepEqual(board.supportUpdate(t,"watch","Me","","Dev"), {watchers:[]});
  assert.equal(board.supportUpdate(t,"request","Me","QA","dev").help,"QA");
});

test("prefill combines PR and issue without overwriting or duplicating draft", () => {
  const source = {repo:"core.ui",number:15,title:"A & B"};
  const pr = board.appendTaskSource({subject:"",repos:"",refs:""}, "pr", source);
  assert.equal(pr.subject,source.title);
  assert.deepEqual(board.parseTaskRefStr(pr.refs),{kind:"pr",repo:"core.ui",number:15});
  assert.deepEqual(board.appendTaskSource(pr,"pr",source),pr);
  assert.deepEqual(board.appendTaskSource(pr,"issue",{repo:"api",number:1,title:"C"}),
    {subject:source.title, repos:"core.ui, api", refs:"pr:core.ui#15, issue:api#1"});
});

test("radar only counts distinct authors and flags missing data", () => {
  const pr = login => ({author:{login},files:{totalCount:1,nodes:[{path:"a.js"}]}});
  const nodes = [pr("A"),pr("a")];
  assert.deepEqual(board.fileOverlap({totalCount:2,nodes}), {matches:[],incomplete:false});
  const result = board.fileOverlap({totalCount:5,nodes:[...nodes,pr("b"),null]});
  assert.equal(result.matches[0][0],"a.js");
  assert.equal(result.incomplete,true);
  const big = pr("B");
  big.files.totalCount = 200;
  assert.ok(board.fileOverlap({totalCount:1,nodes:[big]}).incomplete);
  assert.throws(()=>board.fileOverlap(null));
});

test("agent reports surface to the human owner until release", () => {
  const t = {owner:"me", status:"in_progress", raw:{agent:{name:"Runner",state:"review"}}};
  assert.equal(board.personalInbox({viewer_login:"me",task_board:{tasks:[t]}})[0].label,"Runner · 待验收");
  t.raw.agent.state = "running";
  assert.equal(board.agentReport(t).attention,false);
  t.status = "pending";
  assert.equal(board.agentReport(t),null);
});

test("notifications ignore first load, other accounts and absent records", () => {
  const a={viewer_login:"dev",prs:[{repo:"a",number:1,ci_state:"PENDING"}]};
  const b={viewer_login:"dev",prs:[{repo:"a",number:1,ci_state:"SUCCESS"}]};
  assert.deepEqual(board.boardChanges(null,a),[]);
  assert.deepEqual(board.boardChanges(a,{...b,viewer_login:"other"}),[]);
  assert.deepEqual(board.boardChanges(a,{...b,prs:[]}),[]);
  assert.equal(board.boardChanges(a,b)[0].id,"pr/a/1");
});

test("board transitions check ownership, stage and unresolved dependencies", () => {
  const move=board.moveAction;
  const t={owner:"me",effective_status:"in_progress",raw:{}};
  assert.equal(move(t,"review","me"),"review");
  t.raw.awaiting_review=true;
  assert.equal(move(t,"in_progress","me"),"resume");
  assert.equal(move(t,"completed","other"),"");
  assert.equal(move(t,"completed","me"),"done");
  t.unmet_blockers=["T-001"];
  assert.equal(move(t,"completed","me"),"");
  assert.equal(move({effective_status:"blocked"},"in_progress","me"),"");
  assert.equal(move({effective_status:"ready"},"in_progress","me"),"claim");
});
