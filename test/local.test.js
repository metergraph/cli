import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli, parseJsonLine } from "./helpers.js";

function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), "local-eval-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test("offline sample saves once, repeats and separates quality from variation", async t => {
  const cwd = workspace(t);
  const run = args => runCli(args, { cwd, offline: true });
  const demo = await run(["demo", "--out", "."]);
  assert.equal(demo.code, 0);
  assert.match(demo.stdout, /Sign in or create a MeterGraph workspace: https:\/\/app\.metergraph\.dev\/\?cli=sample-v1&entry=terminal/);
  assert.doesNotMatch(demo.stdout, /Review call-0003/);
  assert.match(demo.stdout, /9\/20.*1\/20/);
  assert.match(demo.stdout, /2\/20.*3\/20/);
  const suite = join(cwd, "quantity.json");
  const args = ["eval", "run", "quantity.json", "--json", "--sample", "--arm"];
  const revisions = new Set();
  for (const [arm, code] of [["floor_a1", 0], ["floor_a2", 0], ["t1", 21], ["t2", 22]]) {
    const result = await run([...args, arm]);
    assert.equal(result.code, code);
    assert.equal(result.stderr, "");
    const body = parseJsonLine(result.stdout);
    assert.equal(body.exit_code, code);
    revisions.add(body.data.revision);
  }
  assert.equal(revisions.size, 1);
  const updated = readFileSync(suite, "utf8").replace('"expected": 5', '"expected": 6');
  writeFileSync(suite, updated);
  assert.equal((await run(["demo", "--out", "."])).code, 9);
  assert.equal(readFileSync(suite, "utf8"), updated);
  const result = await run([...args, "t1"]);
  assert.equal(result.code, 0);
  assert.ok(!revisions.has(parseJsonLine(result.stdout).data.revision));
});

test("own run keeps content local and fails closed on ambiguity", async t => {
  const cwd = workspace(t);
  const file = join(cwd, "run.json");
  const row = { caseId: "call-0003", arm: "t1", output: '{"quantity":5,"text":"private-sentinel"}', status: "ok" };
  await runCli(["demo", "--out", "."], { cwd, offline: true });
  for (const [replays, code] of [[[row], 0], [[row, row], 2], [[{...row, refusal:true}], 22],
    [[{...row, output:"private-sentinel"}], 22], [[{...row, output:"{}"}], 21]]) {
    writeFileSync(file, JSON.stringify({ schema:"metergraph.replay-run/v1", replays }));
    const result = await runCli(["eval", "run", "quantity.json", "--input", file, "--arm", "t1", "--json"], {cwd, offline:true});
    assert.equal(result.code, code);
    assert.doesNotMatch(result.stdout + result.stderr, /private-sentinel/);
  }
});

test("do not run arbitrary commands or trust an unverified engine", async t => {
  const cwd = workspace(t);
  const file = join(cwd, "fake");
  writeFileSync(file, "not an executable");
  const env = { METERGRAPH_EZSWAP: file };
  for (const [args, code] of [[["report","file"],6], [["rerun","--","anything"],2], [["run","file","--yes"],2]]) {
    const result = await runCli(["replay", ...args, "--json"], { cwd, env, offline:true });
    assert.equal(result.code, code);
    assert.equal(parseJsonLine(result.stdout).exit_code, code);
  }
});

function observations() {
  return Array.from({ length: 7 }, (_, i) => ({
    id: "obs-" + i, traceId: "trace-" + i, type: "GENERATION",
    model: "gpt-4o-mini", input: "Order " + i + " from test@example.com",
    output: { quantity: i }, metadata: { authorization: "private-sentinel" },
  }));
}

test("Langfuse preview, review, deduplication, grouping and immutable splits", async t => {
  const cwd = workspace(t);
  const run = (...args) => runCli([...args, "--json"], { cwd, offline: true });
  const rows = observations();
  rows[0].output = { quantity: 0, content: "line item" };
  rows[1].traceId = rows[0].traceId;
  rows[2].input = rows[1].input;
  rows[3].traceId = rows[2].traceId;
  rows.push({ type: "SPAN" }, { type: "GENERATION", input: null, output: null });
  writeFileSync(join(cwd, "in.json"), JSON.stringify(rows));
  const preview = await run("dataset", "preview", "in.json");
  assert.deepEqual(parseJsonLine(preview.stdout).data.counts, { eligible: 7, unsupported: 1, metadata_only: 1, flagged: 7 });
  assert.doesNotMatch(preview.stdout, /test@example|private-sentinel|obs-/);
  const build = (...args) => run("dataset", "build", "in.json", "--out", ...args);
  assert.equal((await build("small", "--rows", "1,2,3,4")).code, 2);
  assert.equal((await build("invalid", "--rows", "8,1,5,6")).code, 2);
  const a = parseJsonLine((await build("a", "--rows", "all")).stdout).data;
  const saved = readFileSync(join(cwd, "a", "cases.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(JSON.parse(saved.find(row => row.id === "obs-0").response.choices[0].message.content), rows[0].output);
  const b = parseJsonLine((await build("b", "--rows", "7,6,5,4,3,2,1")).stdout).data;
  assert.equal(a.revision, b.revision);
  assert.equal(a.cases, 6);
  const read = name => readFileSync(join(cwd, "a", name), "utf8");
  assert.doesNotMatch(read("cases.jsonl"), /private-sentinel/);
  const manifest = JSON.parse(read("manifest.json"));
  assert.equal(new Set(manifest.rows.slice(0,3).map(r => r.group)).size, 1);
  assert.equal((await run("dataset", "verify", "a")).code, 0);
  assert.equal((await build("a", "--rows", "all")).code, 2);
  writeFileSync(join(cwd, "a", "train.jsonl"), "");
  assert.equal((await run("dataset", "verify", "a")).code, 2);
  writeFileSync(join(cwd, "bad.jsonl"), '{"type":"GENERATION"}\ninvalid');
  assert.equal((await run("dataset", "preview", "bad.jsonl")).code, 2);
});

test("versioned checks require reviewed labels and the correct input and split", async t => {
  const cwd = workspace(t);
  const run = (...args) => runCli([...args, "--json"], {cwd, offline:true});
  const rows = observations();
  writeFileSync(join(cwd, "in.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
  assert.equal((await run("dataset","build","in.jsonl","--out","data","--rows","all")).code, 0);
  const create = () => run("eval","create","data","--field","quantity","--out","checks.json");
  assert.equal((await create()).code, 0);
  const file = join(cwd,"checks.json");
  const suite = JSON.parse(readFileSync(file,"utf8"));
  assert.equal(suite.split, "validation");
  assert.equal(suite.checks.length, 1);
  const check = suite.checks[0];
  assert.equal(check.expected, null);
  const score = (...args) => run("eval","run","checks.json","--dataset","data",...args);
  assert.equal((await score()).code, 2);
  const index = rows.findIndex(r => r.id === check.caseId);
  check.expected = index;
  writeFileSync(file, JSON.stringify(suite));
  assert.equal((await create()).code, 2);
  assert.equal((await score()).code, 0);
  const replay = {
    schema:"metergraph.replay-run/v1",
    cases:[{id:check.caseId, model:rows[index].model, messages:[{role:"user",content:rows[index].input}]}],
    replays:["floor_a1","floor_a2","t1"].map(arm => ({caseId:check.caseId,arm,status:"ok",
      output: JSON.stringify({quantity:arm === "t1" ? -1 : index}), latencyMs:10, costUsd:arm === "t1" ? 0.01 : 0.1})),
  };
  const compare = async () => {
    writeFileSync(join(cwd,"run.json"), JSON.stringify(replay));
    return run("eval","compare","checks.json","--dataset","data","--input","run.json");
  };
  const first = await compare();
  assert.equal(first.code, 21);
  assert.deepEqual(parseJsonLine(first.stdout).data.perPairedCase.map(m => m.costUsd), [0.1,0.1,0.01]);
  const exportFile = (...flags) => run("eval","handoff","checks.json","--dataset","data","--input","run.json","--out","transfer.json",...flags);
  replay.private = "SENSITIVE_SENTINEL";
  await compare();
  for (const flags of [["--constraint","positive-integer"], ["--portable","--constraint","nonempty"],
    ["--portable","--constraint","PRIVATE"]]) assert.equal((await exportFile(...flags)).code, 2);
  const strict = await run("eval","handoff","checks.json","--dataset","data","--input","run.json",
    "--out","strict.json","--portable","--constraint","positive-integer");
  assert.equal(strict.code, 0);
  assert.deepEqual(parseJsonLine(strict.stdout).data.schemaScore, {pass:0,fail:1,unavailable:0});
  assert.equal(parseJsonLine(strict.stdout).data.document.rule.constraint, "positive-integer");
  const exported = await exportFile("--portable");
  assert.equal(exported.code, 0);
  assert.deepEqual(parseJsonLine(exported.stdout).data.schemaScore, {pass:1,fail:0,unavailable:0});
  assert.doesNotMatch(exported.stdout, /SENSITIVE_SENTINEL/);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd,"transfer.json"))), {
    version:1, source:"local", paired:1, excluded:0, disagreements:0, failed:[0,0,1],
    costChange:-90, latencyChange:0, rule:{field:"quantity",type:"number"},
  });
  assert.equal((await exportFile()).code, 2);
  delete replay.replays[2].costUsd;
  assert.equal(parseJsonLine((await compare()).stdout).data.perPairedCase[2].costUsd, null);
  replay.replays.pop();
  assert.equal((await compare()).code, 22);
  replay.cases[0].messages[0].content = "unrelated";
  assert.equal((await compare()).code, 2);
  suite.dataset = "wrong";
  writeFileSync(file, JSON.stringify(suite));
  assert.equal((await score()).code, 2);
});

test("native text traces preserve the system message and independently reviewed answers", async t => {
  const cwd = workspace(t);
  const run = (...args) => runCli([...args, "--json"], {cwd, offline:true});
  const rows = [1, 6, 5, 4, 3].map((quantity,i) => ({
    schema: "metergraph.replay-trace/v1", id: "order-" + i, trace_id: "request-" + i,
    request: { model: "gpt-4o-mini", system: "Extract the quantity.",
      messages: [{role:"user",parts:[{type:"text",content:"Send " + quantity + " units."}]}] },
    response: {text:JSON.stringify({quantity: i === 2 ? 6 : quantity})},
  }));
  writeFileSync(join(cwd,"traces.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
  assert.equal((await run("dataset","build","traces.jsonl","--rows","all","--out","orders")).code, 0);
  const first = JSON.parse(readFileSync(join(cwd,"orders","cases.jsonl"),"utf8").split("\n")[0]);
  assert.equal(first.request.messages[0].content, "Extract the quantity.");
  const file = join(cwd,"suite.json");
  assert.equal((await run("eval","create","orders","--field","quantity","--split","all","--out",file)).code, 0);
  const suite = JSON.parse(readFileSync(file,"utf8"));
  suite.checks.forEach((check,i) => { check.expected = [1,6,5,4,3][i]; });
  writeFileSync(file, JSON.stringify(suite));
  const scored = await run("eval","run",file,"--dataset","orders");
  assert.equal(scored.code, 21);
  assert.deepEqual(parseJsonLine(scored.stdout).data.counts, { pass:4, fail:1, unavailable:0 });
});

test("import single text-only ezswap messages and reject incomplete or tool responses", async t => {
  const cwd = workspace(t);
  const row = { schema:"metergraph.replay-trace/v1", request:{model:"example",messages:[
    {role:"user",parts:[{type:"text",content:"How many?"}]}
  ]}};
  const ok = {role:"assistant",parts:[{type:"text",content:"Five"}],finish_reason:"stop"};
  const rows = [[ok], [ok,ok], [{...ok,finish_reason:"length"}], [{...ok,parts:[{type:"tool_call"}]}]]
    .map(messages => ({...row,response:{messages}}));
  writeFileSync(join(cwd,"cases.jsonl"),rows.map(r => JSON.stringify(r)).join("\n"));
  const result = await runCli(["dataset","preview","cases.jsonl","--json"],{cwd,offline:true});
  assert.equal(parseJsonLine(result.stdout).data.counts.eligible,1);
  assert.equal(parseJsonLine(result.stdout).data.counts.unsupported,3);
});

test("large rounded numeric labels cannot pass an exact check", async t => {
  const cwd = workspace(t);
  writeFileSync(join(cwd,"suite.json"),JSON.stringify({version:1,checks:[
    {caseId:"call-0003",field:"quantity",expected:2**53}
  ]}));
  const r = await runCli(["eval","run","suite.json","--sample","--arm","t1","--json"],{cwd,offline:true});
  assert.equal(r.code,2);
});
