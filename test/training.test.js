import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli, parseJsonLine } from "./helpers.js";

const python = process.env.METERGRAPH_TEST_PYTHON || "/usr/bin/python3";
const base = process.env.METERGRAPH_TEST_LORA_BASE;

async function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "cli-local-training-"));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const run = async (...args) => {
    const r = await runCli([...args,"--json"], {cwd, offline:true, timeoutMs:180000});
    assert.equal(r.stderr, "");
    assert.doesNotMatch(r.stdout, /private-sample/);
    return parseJsonLine(r.stdout);
  };
  const labels = new Map();
  const rows = Array.from({length:36}, (_,i) => {
    const yes = i % 2 === 0;
    labels.set(String(i), yes);
    return { id:String(i), type:"GENERATION", model:"example", input:"private-sample " +
      (yes ? "my subscription invoice " : "broken password reset ") + i, output: {billing:!yes} };
  });
  writeFileSync(join(cwd,"input.json"), JSON.stringify(rows));
  const build = await run("dataset","build","input.json","--out","dataset","--rows","all");
  assert.ok(build.ok);
  assert.ok((await run("eval","create","dataset","--field","billing","--split","all","--out","suite.json")).ok);
  const file = join(cwd,"suite.json");
  const suite = JSON.parse(readFileSync(file));
  for (const c of suite.checks) c.expected = labels.get(c.caseId);
  suite.checks[0].expected = null;
  writeFileSync(file, JSON.stringify(suite));
  return {cwd,run,suite,file, revision:build.data.revision};
}

test("train short responses and reproduce held-out results outside Metergraph", {
  skip: !base, timeout:360000,
}, async t => {
  const {cwd,run} = await fixture(t);
  const rows = Array.from({length:40}, (_,i) => ({
    id:String(i), type:"GENERATION", model:"demo",
    input:[{role:"system",content:"Return the department name."},
      {role:"user",content:(i%2 ? "Invoice " : "Login ") + i}],
    output:i%2 ? "Billing" : "Support",
  }));
  writeFileSync(join(cwd,"tickets.json"),JSON.stringify(rows));
  assert.ok((await run("dataset","build","tickets.json","--rows","all","--out","tickets")).ok);
  const args = ["train","response","--dataset","tickets","--base",base,"--python",python];
  assert.ok((await run(...args,"--dry-run")).ok);
  const result = await run(...args,"--approve","--out","run");
  assert.ok(result.ok, result.message);
  assert.ok((await run("export","run","--out","bundle")).ok);
  const cases = readFileSync(join(cwd,"tickets","heldout.jsonl"),"utf8").trim().split("\n").map(JSON.parse);
  const replay = spawnSync(python,["-I","predict.py",base],{
    cwd:join(cwd,"bundle"), input:JSON.stringify(cases.map(c=>c.request.messages)),
    encoding:"utf8",timeout:90000,env:{HF_HUB_OFFLINE:"1"},
  });
  assert.equal(replay.status,0,replay.stderr);
  const answers = JSON.parse(replay.stdout);
  assert.equal(answers.length,cases.length);
  assert.ok(answers.every(a=>typeof a==="string"));
  assert.ok(result.data.evaluation.heldout.exactMatches > 0);
  assert.equal(cases.filter((c,i)=>answers[i]===c.response.choices[0].message.content).length,
    result.data.evaluation.heldout.exactMatches);
  const merge = () => spawnSync(python, ["-I", "bundle/predict.py", "--merge", base, "merged"],
    {cwd, encoding:"utf8", timeout:90000, env:{HF_HUB_OFFLINE:"1"}});
  const merged = merge();
  assert.equal(merged.status, 0, merged.stderr);
  // Serveable weights must work without importing the adapter or the exported predictor.
  const standalone = spawnSync(python, ["-I", "-c", `
import json, sys, torch
from transformers import AutoTokenizer, AutoModelForCausalLM
torch.set_num_threads(4)
tok = AutoTokenizer.from_pretrained(".", local_files_only=True)
model = AutoModelForCausalLM.from_pretrained(".", local_files_only=True, use_safetensors=True)
inputs = tok.apply_chat_template(json.load(sys.stdin), add_generation_prompt=True, return_tensors="pt")
out = model.generate(inputs, do_sample=False, max_new_tokens=64)
print(json.dumps(tok.decode(out[0,inputs.shape[1]:], skip_special_tokens=True)))
`], {cwd:join(cwd,"merged"), input:JSON.stringify(cases[0].request.messages),
    encoding:"utf8", timeout:90000, env:{HF_HUB_OFFLINE:"1"}});
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.equal(JSON.parse(standalone.stdout), answers[0]);
  assert.match(merge().stderr, /new output directory/);
  writeFileSync(join(cwd,"bundle","adapter_config.json"), "{}");
  assert.match(merge().stderr, /Invalid export checksum/);
});

for (const kind of ["classifier","lora"]) {
  test("train and reload " + kind + " without the CLI", {
    skip: process.platform === "win32" || (kind === "lora" && !base), timeout:360000,
  }, async t => {
    const {cwd,run,file,suite,revision} = await fixture(t);
    const args = ["train",kind,"--dataset","dataset","--labels","suite.json","--python",python];
    if (kind === "lora") args.push("--base",base);
    assert.equal((await run(...args,"--out","result")).exit_code, 2);
    const dry = await run(...args,"--dry-run");
    assert.equal(dry.data?.excluded, 1);
    assert.equal(dry.data.datasetRevision, revision);
    assert.equal(dry.data.providerCostUsd,0);
    assert.ok(!readdirSync(cwd).includes("result"));
    const trained = await run(...args,"--approve","--out","result");
    assert.equal(trained.data?.datasetRevision, revision);
    assert.ok(trained.data.evaluation.heldout.total > 0);
    assert.ok((await run("export","result","--out","standalone")).ok);
    const dir = join(cwd,"standalone");
    for (const name of readdirSync(dir)) assert.ok(!readFileSync(join(dir,name)).includes("private-sample"));
    const cases = readFileSync(join(cwd,"dataset","heldout.jsonl"),"utf8").trim().split("\n").map(JSON.parse);
    const gold = new Map(suite.checks.map(c => [c.caseId,c.expected]));
    const valid = cases.filter(c => gold.get(c.id) !== null);
    const result = spawnSync(python, ["-I", ...(kind === "classifier" ? ["-S"] : []), "predict.py", ...(kind === "lora" ? [base] : [])],
      {cwd:dir, input: JSON.stringify(valid.map(c=>c.request.messages[0].content)), encoding:"utf8",
        env:{HF_HOME:join(cwd,"cache"),HF_HUB_OFFLINE:"1"}, timeout:90000});
    assert.equal(result.status, 0);
    const predictions = JSON.parse(result.stdout);
    assert.equal(predictions.length,valid.length);
    assert.equal(valid.filter((c,i)=>predictions[i]===gold.get(c.id)).length,trained.data.evaluation.heldout.correct);
    if (kind === "classifier") assert.ok(trained.data.evaluation.heldout.beatsBaseline);
    writeFileSync(join(cwd,"result",kind === "classifier" ? "model.json" : "adapter_config.json"),"{}");
    assert.equal((await run("export","result","--out","changed")).exit_code,2);
    suite.checks.forEach(c => c.expected = false);
    writeFileSync(file,JSON.stringify(suite));
    assert.equal((await run(...args,"--dry-run")).exit_code,2);
  });
}

test("preview and build use identical model and UTC bounds before splitting", async t => {
  const {cwd,run} = await fixture(t);
  const path = join(cwd,"input.json");
  const rows = JSON.parse(readFileSync(path));
  rows.forEach((row,i) => {
    row.model = i % 2 ? "a" : "b";
    row.startTime = i < 20 ? "2026-02-01T00:00:00Z" : "2026-02-02T00:00:00Z";
  });
  delete rows[1].startTime;
  delete rows[0].output;
  rows[3].startTime = "2026-01-31T16:00:00-08:00";
  writeFileSync(path,JSON.stringify(rows));
  const filters = ["--model","a","--from","2026-02-01","--until","2026-02-02"];
  const preview = await run("dataset","preview","input.json",...filters);
  assert.equal(preview.data.counts.eligible,9);
  assert.equal(preview.data.counts.filtered,26);
  assert.equal(preview.data.counts.invalid_timestamp,1);
  assert.equal(preview.data.counts.metadata_only,0);
  assert.equal(preview.data.rows[3].row,4);
  assert.equal((await run("dataset","preview","input.json","--from","2026-02-30")).ok,false);
  assert.equal((await run("dataset","build","input.json",...filters,"--rows","1","--out","bad")).ok,false);
  assert.ok((await run("dataset","build","input.json",...filters,"--rows","all","--out","chosen")).ok);
  const chosen = readFileSync(join(cwd,"chosen","cases.jsonl"),"utf8").trim().split("\n").map(JSON.parse);
  assert.equal(chosen.length,9);
  assert.ok(chosen.every(r=>r.model==="a" && Number(r.id)<20 && Number(r.id)>1));
});

test("date filters reject rolled dates and preserve source rows across chat formats", async t => {
  const {cwd,run} = await fixture(t);
  const chat = {request:{model:"desk",messages:[{role:"user",content:"private-sample"}]},
    response:{choices:[{message:{role:"assistant",content:"ok"}}]}};
  const native = {schema:"metergraph.replay-trace/v1", meta:{ts:"2026-03-01T00:00:00Z"},
    request:{model:"desk",messages:[{role:"user",parts:[{type:"text",text:"hello"}]}]}, response:{text:"ok"}};
  const rows = ["2026-02-30T00:00:00Z","2026-03-01T00:00:00","2026-03-01T01:00:00+01:00"]
    .map(ts => ({...chat,ts}));
  writeFileSync(join(cwd,"chat.json"), JSON.stringify([...rows,native]));
  const flags = ["--from","2026-03-01","--model","desk"];
  const preview = await run("dataset","preview","chat.json",...flags);
  assert.deepEqual(preview.data.rows.map(r=>r.status),["invalid_timestamp","invalid_timestamp","eligible","eligible"]);
  assert.equal((await run("dataset","preview","chat.json",...flags,"--until","2026-03-01")).ok,false);
  assert.equal((await run("dataset","build","chat.json","--model","other","--rows","all","--out","none")).ok,false);
});
