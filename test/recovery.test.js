import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, parseJsonLine } from "./helpers.js";

async function cli(code, ...args) {
  const r = await runCli(["--json", ...args], { offline:true });
  assert.equal(r.code, code, r.stderr + r.stdout.slice(0,350));
  return parseJsonLine(r.stdout).data;
}
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "recovery-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return name => join(dir,name);
}

async function sample(t, review = true) {
  const p = folder(t);
  await cli(0,"analyze","--sample","--out",p("report"));
  const args = ["analyze","export",p("report"),"--finding","invalid_arguments","--attempt","call-2"];
  await cli(2,...args,"--out",p("unverified"));
  await cli(2,...args,"--field","quantity","--source",p("report"),"--out",p("wrong"));
  const d = await cli(0,...args,"--field","quantity","--source","sample","--candidate","next",
    ...review ? ["--expect","2"] : [],"--out",p("data"));
  assert.equal(d.reviewRequired,!review);
  return p;
}
const suite = p => [p("data/suite.json"),"--dataset",p("data")];

test("reviewed scalar export catches rejected order and scores the next call",async t=>{
  const p = await sample(t);
  assert.equal((await cli(21,"eval","run",...suite(p))).counts.fail,1);
  const d = await cli(0,"eval","compare",...suite(p),"--candidate",p("data/candidate.jsonl"));
  assert.equal(d.transitions.fixes,1);
  assert.doesNotMatch(readFileSync(p("data/cases.jsonl"),"utf8"),/reserve|tool_calls/);
  await cli(2,"train","classifier","--field","quantity","--dataset",p("data"),"--labels",p("data/suite.json"),"--dry-run");
});

test("null labels block evaluation and execution",async t=>{
  const p = await sample(t,false);
  await cli(2,"eval","run",...suite(p));
  await cli(2,"analyze","recover",p("data"),"--baseline","old","--candidate","new",
    "--effects","reserve","--max-runs","3","--out",p("run"),"--",process.execPath);
});

const runner = `
import { createHash } from "node:crypto";
import { readFileSync,existsSync,writeFileSync } from "node:fs";
const request = JSON.parse(readFileSync(0,"utf8"));
if ("expected" in request || process.env.OPENAI_API_KEY || request.task !== "order-17") process.exit(1);
const mode=process.argv[2], second=existsSync(process.argv[3]);
writeFileSync(process.argv[3],"ok");
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const value = request.strategy==="new" ? 2 : 0;
const receipt={trial:request.trial,before:hash([]),after:hash(mode==="flaky" && second ? 1 : value),
  action:hash(["reserve",{quantity:value}]),suite:hash("checks"),value,
  complete:true,failed:value || mode==="conflict"?[]:[hash("invalid")],modelCalls:0,
  costUsd:mode==="paid"?1:0,effects:["reserve"]};
if(mode==="timeout") setInterval(()=>{},10000);
else console.log(JSON.stringify(receipt));
`;

test("approved recovery binds the plan, rejects unstable or incomplete evidence, and produces a portable rule",
  {skip:process.platform==="win32"},async t=>{
    const p = await sample(t);
    writeFileSync(p("trial.mjs"),runner);
    for (const [mode,reason] of [["good",null],["flaky","unstable_control"],["conflict","conflicting_verifier"],
      ["paid","invalid_receipt"],["timeout","timeout"]]) {
      const args = ["analyze","recover",p("data"),"--baseline","old","--candidate","new",
        "--effects","reserve","--timeout-ms",mode==="timeout"?"150":"5000","--out",p(mode)];
      const cmd = ["--",process.execPath,p("trial.mjs"),mode,p(mode+".started")];
      await cli(2,...args,"--max-runs","2",...cmd);
      const preview = await cli(0,...args,"--max-runs","3",...cmd);
      assert.equal(preview.runs,3);
      await cli(19,...args,"--max-runs","4","--approve",preview.approval,...cmd);
      assert.equal(existsSync(p(mode)),false);
      assert.equal(existsSync(p(mode+".started")),false);
      const d = await cli(reason?22:0,...args,"--max-runs","3","--approve",preview.approval,...cmd);
      assert.equal(d.results[0].reason,reason);
      assert.equal(d.transitions.fixes,reason?0:1);
      assert.equal(d.excluded,reason?1:0);
      if (reason) assert.deepEqual(JSON.parse(readFileSync(p(mode+"/run.json"))).replays,[]);
    }
    const input = [...suite(p),"--input",p("good/run.json")];
    assert.equal((await cli(0,"eval","compare",...input)).transitions.fixes,1);
    const handoff = await cli(0,"eval","handoff",...input,"--portable","--constraint","positive-integer","--out",p("handoff"));
    assert.equal(handoff.document.rule.constraint,"positive-integer");
    assert.deepEqual(handoff.document.failed,[1,1,0]);
    const monitored = await cli(0,"eval","handoff",...input,"--monitor","--out",p("monitor"));
    assert.equal(monitored.document.version,3);
    assert.deepEqual(monitored.document.rule,{field:"quantity",test:"verified-match"});
    assert.doesNotMatch(readFileSync(p("monitor"),"utf8"),/expected|order-17|case-|reserve|action/);
    await cli(2,"eval","handoff",...input,"--monitor","--portable","--out",p("invalid"));
    const modified = JSON.parse(readFileSync(p("data/suite.json")));
    modified.checks[0].expected = 0;
    writeFileSync(p("data/suite.json"),JSON.stringify(modified));
    await cli(2,"eval","compare",...input);
  });

test("retries of the same task always stay in the same split",async t=>{
  const p = folder(t);
  const rows = ["a","b","c","d"].map(task=>({task,messages:[1,2].flatMap(i=>[
    {role:"assistant",tool_calls:[{id:String(i),function:{name:"reserve",arguments:{quantity:0}}}]},
    {role:"tool",tool_call_id:String(i),content:{ok:false,error:{code:"invalid_arguments"}}}
  ])}));
  writeFileSync(p("input"),JSON.stringify(rows));
  await cli(0,"analyze",p("input"),"--out",p("report"));
  await cli(0,"analyze","export",p("report"),"--finding","invalid_arguments","--field","quantity",
    "--source",p("input"),"--expect","2","--out",p("data"));
  const manifest = JSON.parse(readFileSync(p("data/manifest.json")));
  assert.equal(manifest.rows.length,8);
  assert.equal(new Set(manifest.rows.map(r=>r.split)).size,3);
  for (let i=0;i<8;i+=2) {
    assert.equal(manifest.rows[i].group,manifest.rows[i+1].group);
    assert.equal(manifest.rows[i].split,manifest.rows[i+1].split);
  }
  assert.equal((await cli(21,"eval","run",...suite(p))).counts.fail,8);
});

test("agent rerun preserves literal argv and judge approval binds input contents",async t=>{
  const p = folder(t);
  const args = ["replay","rerun","--effects","reserve","--upstream","http://127.0.0.1:9900","--models","model","--out",p("out")];
  const command = ["agent","--json","--help","a b","; exit 9"];
  const d = await cli(0,...args,"--",...command);
  assert.deepEqual(d.command,command);
  assert.equal(d.passes,3);
  await cli(19,...args,"--approve",d.approval,"--",...command,"changed");
  assert.equal(existsSync(p("out")),false);
  writeFileSync(p("file"),"{}");
  const judge = await cli(0,"replay","judge",p("file"));
  assert.match(judge.transfer,/outputs/);
  writeFileSync(p("file"),"[]");
  await cli(19,"replay","judge",p("file"),"--approve",judge.approval);
});

test("aggregate trial budget keeps earlier receipts and rejects the overflowing entry", async () => {
  const { trialBudget } = await import("../src/analysis-recover.js");
  const entry = {arm:"t1", value:"é", failed:Array(1000).fill("a".repeat(64))};
  const retain = trialBudget(2 * (Buffer.byteLength(JSON.stringify(entry)) + 1) - 1);
  assert.equal(retain(entry),entry);
  assert.deepEqual(retain(entry),{arm:"t1",error:"output_limit"});
});

test("runner exit cleans up helpers holding the output pipe", {skip:process.platform==="win32"}, async () => {
  const {trial} = await import("../src/analysis-trial.js");
  const command = [process.execPath, "-e", `
    require("node:child_process").spawn(process.execPath, ["-e","setTimeout(()=>{},8000)"],
      {stdio:["ignore","inherit","ignore"]}).unref();
    console.log("{}");
  `];
  const result = await trial(command,{},3000,new AbortController().signal);
  assert.deepEqual(result.receipt,{});
});
