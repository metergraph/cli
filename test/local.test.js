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
