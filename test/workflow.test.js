import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { runCli } from "./helpers.js";
import { binary, percentiles } from "../src/local-metrics.js";

test("no positive predictions and missing responses stay visible", () => {
  const b = binary([[false,false],[true,false],[true,null],[true,null,true]]);
  assert.equal(b.recall,0);
  assert.equal(b.precision,null);
  assert.equal(b.invalid,1);
  assert.equal(b.unavailable,1);
  assert.equal(b.zeroPositives,true);
  assert.equal(b.missed,2);
  assert.deepEqual(percentiles([1,9,2,3,null]),{n:4,p50:2.5,p95:9});
});

test("join, inspect, gate, compare, export and score a multi-label task", async t => {
  const cwd = mkdtempSync(join(tmpdir(),"workflow-"));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const write = (file,rows) => writeFileSync(join(cwd,file),rows.map(r=>JSON.stringify(r)).join("\n"));
  const run = async (args,code=0) => {
    const r = await runCli([...args,"--json"],{cwd,offline:true});
    assert.equal(r.code,code,r.stdout.slice(0,160));
    assert.doesNotMatch(r.stdout,/private-prompt/);
    return JSON.parse(r.stdout).data;
  };
  const rows = Array.from({length:30},(_,i)=>({id:"private-"+i,model:"one",
    request:{model:"one",messages:[{role:"user",content:"private-prompt "+i+" "+(i%2?"bill":"refund")}]},
    response:{choices:[{message:{role:"assistant",content:'{"bill":false,"refund":false}'}}]}}));
  const labels = rows.map(({id},i)=>({caseId:id,expected:{bill:i%2===1,refund:i%2===0}}));
  write("input",rows);
  await run(["dataset","build","input","--rows","all","--out","d"]);
  const create = ["eval","create","d","--labels","gold","--split","all","--out","suite"];
  for (const wrong of [labels.slice(1),[...labels,labels[0]],[...labels,{caseId:"alien",expected:{}}]]) {
    write("gold",wrong);await run(create,2);
  }
  write("gold",[...labels].reverse()); await run(create);
  const score = ["eval","run","suite","--dataset","d"];
  const hidden = await run(score,21);
  assert.doesNotMatch(JSON.stringify(hidden),/private-|bill|refund/);
  assert.equal(hidden.cases.fail,30);
  const visible = await run([...score,"--details","--min-recall","bill=0.8"],21);
  assert.deepEqual(visible.below,["bill"]);
  assert.equal(visible.checks.find(c=>c.actual===false).expected,true);
  const compare = ["eval","compare","suite","--dataset","d","--candidate","second"];
  const good = rows.map((r,i)=>({...r,model:"two",request:{...r.request,model:"two"},
    response:{choices:[{message:{content:JSON.stringify(labels[i].expected)}}]}}));
  write("second",good);
  const result = await run([...compare,"--details","--changed"]);
  assert.equal(result.transitions.fixes,30);
  assert.equal(result.differences.length,30);
  write("second",good.slice(1));
  assert.equal((await run(compare,22)).excluded,1);
  writeFileSync(join(cwd,"second"),"[]");
  const absent = await run([...compare,"--min-recall","bill=0.9"],22);
  assert.equal(absent.paired,0);
  assert.equal(absent.excluded,30);
  assert.equal(absent.perPairedCase[1].fields[0].recall,null);
  await run([...compare,"--min-recall","unknown=0.9"],2);
  good[0].request.temperature=1;
  write("second",good);await run(compare,2);
  const cases = rows.map(r=>({id:r.id,model:"one",messages:r.request.messages}));
  const replays = rows.flatMap(r=>["floor_a1","floor_a2","t1"].map(arm=>({caseId:r.id,status:"ok",arm,
    output:r.response.choices[0].message.content})));
  write("map",[{schema:"metergraph.replay-run/v1",cases,replays}]);
  const handoff = ["eval","handoff","suite","--dataset","d","--input","map","--portable","--out","schema","--schema-fields"];
  await run([...handoff,"bill"],2);
  const doc = await run([...handoff,"bill,refund"]);
  assert.equal(doc.schemaScore.pass,30);
  assert.doesNotMatch(JSON.stringify(doc),/private-/);
  assert.equal((await run(["eval","schema","schema","--input","input"])).pass,30);
  if (process.platform === "win32") return;
  const python = process.env.METERGRAPH_TEST_PYTHON || "/usr/bin/python3";
  const train = ["train","classifier","--dataset","d","--labels","suite","--python",python];
  await run([...train,"--field","bill","--dry-run"]);
  await run([...train,"--multi","--approve","--out","bundle"]);
  await run(["export","bundle","--out","portable"]);
  const exported = spawnSync(python,["-I","-S","portable/predict.py","--traces"],{cwd,encoding:"utf8",input:readFileSync(join(cwd,"input"))});
  assert.equal(exported.status,0,exported.stderr);
  writeFileSync(join(cwd,"second"),exported.stdout);
  const predictions = exported.stdout.trim().split("\n").map(line=>JSON.parse(JSON.parse(line).response.choices[0].message.content));
  for (const field of ["bill","refund"]) {
    await run([...train,"--field",field,"--approve","--out",field]);
    await run(["export",field,"--out",field+"-export"]);
    const single = spawnSync(python,["-I","-S",field+"-export/predict.py"],{cwd,encoding:"utf8",
      input:JSON.stringify(rows.map(r=>r.request.messages[0].content))});
    assert.deepEqual(JSON.parse(single.stdout),predictions.map(x=>x[field]));
  }
});

test("local capture sends only the reviewed text to loopback", async t => {
  const cwd=mkdtempSync(join(tmpdir(),"capture-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,"input"),JSON.stringify({id:"a",expected:true,messages:[{role:"user",content:"example",secret:"private"}]}));
  const server=createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,undefined);
    if(req.url==="/api/ps")return res.end('{"models":[{"name":"test","size":256}]}');
    let body="";
    for await(const part of req) body+=part;
    assert.doesNotMatch(body,/expected|private/);
    res.end(JSON.stringify({message:{content:"{}"},done_reason:"stop",load_duration:0}));
  });
  server.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await once(server,"listening");
  const args=["dataset","infer","input","--model","test","--port",String(server.address().port),"--out","trace","--json"];
  assert.equal((await runCli(args,{cwd})).code,2);
  const result=await runCli([...args,"--approve"],{cwd});
  assert.equal(result.code,0,result.stdout);
  assert.equal(JSON.parse(result.stdout).data.modelBytes,256);
});

test("PR import separates paths from messages and rejects revision arguments", async t => {
  const cwd=mkdtempSync(join(tmpdir(),"pr-import-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const git=(...args)=>{
    const r=spawnSync("git",args,{cwd,encoding:"utf8"});
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  git("init","-q");
  const commit=()=>git("-c","user.name=Test","-c","user.email=test@example.com","-c","commit.gpgSign=false",
    "commit","--allow-empty","-qm","example");
  commit();
  writeFileSync(join(cwd,"hidden.sql"),"");
  git("add","hidden.sql");
  commit();
  const args=["dataset","github","prs","--repo",cwd,"--config","config","--out","data","--json"];
  const pr={number:42,mergeCommit:{oid:git("rev-parse","HEAD")},title:"Review",body:"a  b\nc"};
  const config={system:"Classify",routes:{database:["*.sql"],web:["web/"]},bodyLimit:3};
  writeFileSync(join(cwd,"config"),JSON.stringify(config));
  writeFileSync(join(cwd,"prs"),JSON.stringify([pr]));
  const r=await runCli(args,{cwd});
  assert.equal(r.code,0,r.stdout);
  assert.equal(JSON.parse(r.stdout).data.truncated,1);
  const input=JSON.parse(readFileSync(join(cwd,"data","inputs.jsonl")));
  assert.equal(input.messages[1].content,"Review\na b");
  assert.deepEqual(JSON.parse(readFileSync(join(cwd,"data","labels.jsonl"))),{caseId:"42",expected:{database:true,web:false}});
  pr.mergeCommit.oid="--version";
  writeFileSync(join(cwd,"prs"),JSON.stringify([pr]));
  args[args.length-2]="other";
  assert.equal((await runCli(args,{cwd})).code,2);
});
