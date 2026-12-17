import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonLine, runCli } from "./helpers.js";
import { digest, schema } from "../src/analysis-input.js";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "analysis-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return name => join(dir, name);
}
async function cli(code, ...args) {
  const r = await runCli(["analyze", ...args, "--json"], { offline: true });
  assert.equal(r.code, code, r.stderr + r.stdout.slice(0,220));
  assert.equal(r.stderr, "");
  return parseJsonLine(r.stdout).data;
}

test("offline sample, drill-down, permissions and checksum", async t => {
  const report = temp(t)("report");
  const data = await cli(0,"--sample","--out",report);
  assert.equal(data.tasks,1);
  assert.equal(data.findings.repeated_action.count,1);
  if (process.platform !== "win32") assert.equal(statSync(report).mode & 0o077,0);
  const shown = await cli(0,"show",report,"--task","order-17");
  assert.equal(shown.rows[2].afterFailure,"call-2");
  await cli(2,"show",report,"--task","other");
  await cli(2,"--sample","--out",report);
  const text = readFileSync(report,"utf8");
  assert.doesNotMatch(text,/quantity|reserve/);
  writeFileSync(report,text.replace("order-17","edited"));
  await cli(2,"show",report,"--task","order-17");
});

const before=digest("old"), suite=digest("suite");
function attempt(task, arm, success, extra={}) {
  const after=digest(task+arm);
  return { schema, task, id:arm, arm, decision:"checkpoint", order:arm==="base"?1:2,
    event:"applied", action:digest(task), before, after, suite,
    receipt:{run:digest("run"+task+arm),suite,state:after,original:[digest("test")],
      failed:success?[]:[digest("test")],complete:true,countsMatch:success}, ...extra };
}
const compare = (code,file) => cli(code,"compare",file,"--baseline","base","--candidate","next");
async function make(t,rows) {
  const path = temp(t);
  writeFileSync(path("input"),JSON.stringify(rows));
  await cli(0,path("input"),"--out",path("report"));
  return path("report");
}
test("paired transitions use a common start, observe resets and handle unavailable costs",async t => {
  const rows = [];
  for (const [task,old,now] of [["a",false,true],["b",true,false],["c",false,false],["d",true,true]]) {
    rows.push(attempt(task,"base",old,{costUsd:0,latencyMs:5}),
      attempt(task,"next",now,task==="a"?{before:digest("reset"),resetFrom:before}:{}));
  }
  const data = await compare(0,await make(t,rows.reverse()));
  assert.deepEqual(data.transitions,{fixes:1,regressions:1,persistent:1,stablePass:1});
  assert.equal(data.metrics[0].totalUsd,0);
  assert.equal(data.metrics[1].totalUsd,null);
  assert.equal(data.pairs[0].reset,true);
  assert.equal(data.pairs[0].sameStart,false);
});

test("unmatched evidence exits 22 and duplicate arms are rejected",async t => {
  const rows = [attempt("missing","base",true)];
  for (const [i,change] of [{suite:digest("other")},{decision:"other"},{before:digest("other")},{receipt:null}].entries()) {
    rows.push(attempt(String(i),"base",true),attempt(String(i),"next",false,change));
  }
  const data=await compare(22,await make(t,rows));
  assert.equal(data.paired,0);
  assert.deepEqual(data.skipped.map(r=>r.reason),
    ["different_suite","different_decision","different_start","incomplete_evidence","missing_arm"]);
  rows.push(attempt("missing","base",true,{id:"again",order:3}));
  await compare(2,await make(t,rows));
});

test("parallel successes are not retries and raw payloads stay local",async t => {
  const path=temp(t);
  const messages = [{role:"assistant",tool_calls:["x","y"].map(id=>({id,function:{name:"private",arguments:"private"}}))},
    {role:"tool",tool_call_id:"x",content:{ok:false,error:{message:"private"}}},
    {role:"tool",tool_call_id:"y",content:{ok:true}}];
  writeFileSync(path("input"),JSON.stringify([{messages},{schema:"other"}]));
  const r=await cli(0,path("input"),"--out",path("report"));
  assert.equal(r.unsupported,1);
  assert.equal(r.findings.same_tool_later_succeeded,undefined);
  assert.doesNotMatch(readFileSync(path("report"),"utf8"),/private/);
});

test("rejected tools with unchanged state cannot establish a task failure", async t => {
  const file = await make(t, [{task:"chat", messages:[
    {role:"assistant",tool_calls:[{id:"a",function:{name:"reserve",arguments:{quantity:0}}}]},
    {role:"tool",tool_call_id:"a",content:{ok:false,error:{code:"invalid_arguments"},before,after:before}}
  ]}]);
  const {rows} = await cli(0,"show",file,"--task","chat");
  assert.equal(rows[0].verdict,"unavailable");
  assert.equal(rows[0].outcome,"invalid_arguments");
  await cli(2,"export",file,"--finding","failed","--expect","true","--out",temp(t)("cases"));
});

test("execution comparisons allow an arm literally named next", async t => {
  const file = await make(t,[attempt("order","base",false),attempt("order","next",true)]);
  const data = await cli(0,"export",file,"--finding","failed","--arm","base","--expect","true",
    "--candidate","next","--out",temp(t)("cases"));
  assert.equal(data.candidate,true);
});

test("parallel calls in the next turn cannot be selected by array order", async t => {
  const call = (id,quantity) => ({id,function:{name:"reserve",arguments:{quantity}}});
  for (const quantities of [[0,2],[2,0]]) {
    const p = temp(t);
    writeFileSync(p("input"), JSON.stringify({messages:[
      {role:"assistant",tool_calls:[call("a",0)]},
      {role:"tool",tool_call_id:"a",content:{ok:false,error:{code:"invalid_arguments"}}},
      {role:"assistant",tool_calls:quantities.map((q,i)=>call("b"+i,q))}
    ]}));
    await cli(0,p("input"),"--out",p("report"));
    await cli(2,"export",p("report"),"--finding","invalid_arguments","--field","quantity",
      "--source",p("input"),"--expect","2","--candidate","next","--out",p("cases"));
  }
});
