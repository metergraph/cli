import { dataset, loadDataset, options, LocalError } from "./local-dataset.js";
import { createHash } from "node:crypto";
import { read, save } from "./local-files.js";
import { join } from "node:path";

// From metergraph/ezswap v0.4.0 demo/map-run.json (Apache-2.0).
const sample = new URL("../assets/local/support.json", import.meta.url);
// The customer's request specifies five units independently of any output.
const example = { version: 1, checks: [{ caseId: "call-0003", field: "quantity", expected: 5 }] };
function createSuite(dir, flags) {
  const opts = options(flags, ["--field", "--out", "--split"]);
  const field = opts["--field"], out = opts["--out"], split = opts["--split"] ?? "validation";
  if (!dir || !field || !out || !["all", "train", "validation", "heldout"].includes(split)) {
    throw new LocalError("Use eval create DIR --field FIELD --out FILE [--split validation|train|heldout|all].");
  }
  const { rows, revision, manifest } = loadDataset(dir);
  const checks = [];
  for (const [i, row] of rows.entries()) {
    if (split !== "all" && manifest.rows[i].split !== split) continue;
    checks.push({ caseId: row.id, field, expected: null });
  }
  const suite = { version: 2, dataset: revision, split, checks };
  try { save(out, JSON.stringify(suite, null, 2) + "\n"); }
  catch { throw new LocalError("Choose a new writable file for the suite. Existing files are never overwritten."); }
  return { outcome: "ok", data: { revision, split, checks: checks.length },
    message: [checks.length + " blank checks   " + split,
      "Review each request in cases.jsonl. Replace null with your own expected value.",
      "Run metergraph eval run SUITE --dataset DIR to check recorded outputs."].join("\n") };
}

function boundRun(dir, suite, input) {
  const { rows, manifest, revision } = loadDataset(dir);
  if (suite.version !== 2 || suite.dataset !== revision ||
      !["all", "train", "validation", "heldout"].includes(suite.split)) {
    throw new LocalError("Suite and dataset revisions do not match. Recreate the suite for this dataset.");
  }
  const selected = rows.filter((_, i) => suite.split === "all" || manifest.rows[i].split === suite.split);
  const ids = new Set(selected.map(r => r.id));
  const covered = new Set();
  for (const check of suite.checks) {
    if (!ids.has(check.caseId)) throw new LocalError("The suite references a case outside its selected split.");
    if (check.expected == null) throw new LocalError("Review all labels first. Replace each null expectation in the suite.");
    covered.add(check.caseId);
  }
  if (covered.size !== ids.size) throw new LocalError("The suite needs at least one check per selected case.");
  if (!input) return { schema: "metergraph.replay-run/v1", replays: selected.map(row => ({
    caseId: row.id, status: "ok", arm: "recorded", output: row.response.choices[0].message.content,
  })) };
  const run = read(input);
  const byId = new Map();
  for (const c of run.cases) {
    if (byId.has(c.id)) throw Error();
    byId.set(c.id, c);
  }
  for (const {id, request} of selected) {
    const c = byId.get(id);
    if (!c) {
      if (run.replays.some(r => r.caseId === id)) throw Error();
      continue; // An unsampled case must be unavailable.
    }
    const messages = [...c.messages];
    if (c.system) messages.unshift({role: "system", content: c.system});
    if (request.model !== c.model || request.messages.length !== messages.length ||
        request.messages.some((m, i) => m.role !== messages[i].role || m.content !== messages[i].content)) {
      throw new LocalError("Replay input differs from the dataset for a selected case.");
    }
  }
  return run;
}

function checkSuite(suite) {
  if (![1, 2].includes(suite.version) || !Array.isArray(suite.checks) || !suite.checks.length ||
      suite.checks.length > 1000 || Object.keys(suite).length !== (suite.version === 2 ? 4 : 2)) throw Error();
  for (const check of suite.checks) {
    const { caseId, field, expected } = check;
    if (Object.keys(check).length !== 3 || typeof caseId !== "string" || !caseId ||
        typeof field !== "string" || !field ||
        (Number.isInteger(expected) && !Number.isSafeInteger(expected)) ||
        !(typeof expected === "string" || typeof expected === "boolean" || Number.isFinite(expected))) throw Error();
  }
  return createHash("sha256").update(JSON.stringify(suite)).digest("hex");
}

function evaluate(run, suite, arm) {
  const revision = checkSuite(suite);
  if (run.schema !== "metergraph.replay-run/v1" || !Array.isArray(run.replays)) throw Error();
  const rows = new Map();
  for (const row of run.replays) {
    if (row.arm !== arm) continue;
    if (rows.has(row.caseId)) throw Error();
    rows.set(row.caseId, row);
  }
  const checks = suite.checks.map(({ caseId, field, expected }, index) => {
    const row = rows.get(caseId);
    let verdict = "unavailable";
    if (row?.status === "ok" && !row.refusal && !["length", "content_filter"].includes(row.finishReason) && typeof row.output === "string") {
      try {
        const obj = JSON.parse(row.output);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          verdict = Object.hasOwn(obj, field) && obj[field] === expected ? "pass" : "fail";
        }
      } catch { /* malformed model output cannot establish a pass */ }
    }
    return { check: index + 1, verdict };
  });
  return { revision, arm, checks };
}

function compare(run, suite, candidate) {
  const arms = ["floor_a1", "floor_a2", candidate];
  const scores = arms.map(arm => evaluate(run, suite, arm));
  const indices = new Map();
  for (const [index, check] of suite.checks.entries()) {
    if (!indices.has(check.caseId)) indices.set(check.caseId, []);
    indices.get(check.caseId).push(index);
  }
  const rows = arms.map(arm => new Map(run.replays.filter(r => r.arm === arm).map(r => [r.caseId, r])));
  const metrics = arms.map(arm => ({ arm, failedCases: 0, failedChecks: 0, costUsd: 0, latencyMs: 0 }));
  let paired = 0, baselineDisagreements = 0;
  for (const [id, checks] of indices) {
    if (scores.some(s => checks.some(i => s.checks[i].verdict === "unavailable"))) continue;
    paired++;
    if (checks.some(i => scores[0].checks[i].verdict !== scores[1].checks[i].verdict)) baselineDisagreements++;
    for (const [j, summary] of metrics.entries()) {
      const failed = checks.filter(i => scores[j].checks[i].verdict === "fail").length;
      summary.failedChecks += failed;
      if (failed) summary.failedCases++;
      for (const key of ["costUsd", "latencyMs"]) {
        const value = rows[j].get(id)[key];
        if (summary[key] !== null) summary[key] = Number.isFinite(value) && value >= 0 ? summary[key] + value : null;
      }
    }
  }
  for (const m of metrics) {
    for (const key of ["costUsd", "latencyMs"]) m[key] = paired && m[key] !== null ? m[key] / paired : null;
  }
  const excluded = indices.size - paired;
  const outcome = excluded ? "eval_unavailable" : metrics[2].failedCases ? "eval_failed" : "ok";
  return { outcome, reason: outcome === "ok" ? null : outcome,
    data: { revision: scores[0].revision, paired, excluded, baselineDisagreements, perPairedCase: metrics },
    message: ["Paired cases " + paired + "   Excluded " + excluded + "   Baseline verdict disagreements " + baselineDisagreements,
      ...metrics.map(m => [m.arm, m.failedCases + " failed cases", m.failedChecks + " failed checks",
        m.costUsd === null ? "unknown cost" : "$" + m.costUsd.toFixed(8) + "/case",
        m.latencyMs === null ? "unknown latency" : m.latencyMs.toFixed(1) + " ms/case"].join("   ")),
      ...(excluded ? ["Incomplete evidence. Check sampling, failed calls and missing arms."] : [])].join("\n") };
}

const constraints = new Map([
  ["positive-integer", ["number", v => Number.isSafeInteger(v) && v > 0]],
  ["unit-interval", ["number", v => v >= 0 && v <= 1]],
  ["nonempty", ["string", v => v.length > 0]],
  ["must-be-true", ["boolean", v => v === true]],
]);

// A case-specific label is never a production-wide target. Test the proposed
// schema on each selected candidate case before the user takes it to Evals.
function scoreRule(run, suite, arm, rule) {
  const selected = new Set(suite.checks.map(c => c.caseId));
  const counts = { pass: 0, fail: 0, unavailable: selected.size };
  for (const row of run.replays) {
    if (row.arm !== arm || !selected.has(row.caseId) || row.status !== "ok" || row.refusal ||
        ["length", "content_filter"].includes(row.finishReason) || typeof row.output !== "string") continue;
    counts.unavailable--;
    let obj;
    try { obj = JSON.parse(row.output); } catch { /* invalid JSON fails the schema */ }
    const value = obj && Object.hasOwn(obj, rule.field) ? obj[rule.field] : undefined;
    if (typeof value === rule.type && (rule.type !== "number" || Number.isFinite(value)) &&
        (!rule.constraint || constraints.get(rule.constraint)[1](value))) counts.pass++;
    else counts.fail++;
  }
  return counts;
}

// Recompute from validated inputs. No user-provided strings enter this document.
function handoff(run, suite, arm, out, portable, constraint) {
  if (!out || suite.version !== 2) throw new LocalError("Use a reviewed dataset, replay and --out FILE.");
  const { data } = compare(run, suite, arm);
  const [base, , candidate] = data.perPairedCase;
  function change(key) {
    if (!base[key] || candidate[key] === null) return null;
    const percent = Math.round(100 * (candidate[key] / base[key] - 1));
    return Number.isSafeInteger(percent) && percent >= -100 && percent <= 100000 ? percent : null;
  }
  let rule = null;
  if (constraint !== undefined && !portable) throw new LocalError("Use --constraint with --portable.");
  if (portable) {
    const { field, expected } = suite.checks[0];
    if (!["quantity", "label", "category", "status", "score", "answer", "success"].includes(field) ||
        !suite.checks.every(c => c.field === field && typeof c.expected === typeof expected)) {
      throw new LocalError("No single supported field and type. Omit --portable to export counts and recreate the check manually.");
    }
    rule = { field, type: typeof expected };
    if (constraint !== undefined) {
      if (constraints.get(constraint)?.[0] !== rule.type) {
        throw new LocalError("Choose a constraint matching the field type. See metergraph eval --help.");
      }
      rule.constraint = constraint;
    }
  }
  const document = { version: 1, source: "local", paired: data.paired, excluded: data.excluded,
    disagreements: data.baselineDisagreements, failed: data.perPairedCase.map(m => m.failedCases),
    costChange: change("costUsd"), latencyChange: change("latencyMs"), rule };
  const schemaScore = rule ? scoreRule(run, suite, arm, rule) : null;
  const preview = JSON.stringify(document, null, 2);
  try { save(out, preview + "\n"); } catch {
    throw new LocalError("Choose a new file in a writable directory.");
  }
  return { outcome: "ok", data: { document, schemaScore }, message: [
    "Local comparison only. Nothing uploaded. Exact labels stay local.",
    preview, constraint ? "Optional production check: require " + rule.field + " to satisfy " + constraint + "." :
      rule ? "Optional production check: require this JSON field and type, regardless of value." : "No runnable check included.",
    ...(schemaScore ? ["Local candidate under the optional rule: " + schemaScore.pass + " passed, " +
      schemaScore.fail + " failed, " + schemaScore.unavailable + " unavailable."] : []),
    "Keep the file locally. Import requires a workspace with CLI imports enabled.",
    "Open MeterGraph: https://app.metergraph.dev/?cli=import-v1&entry=terminal",
  ].join("\n") };
}

export function localEval({ command, args }) {
  try {
    if (command === "dataset") return dataset(args);
    if (command === "demo") {
      if (args.length && (args.length !== 2 || args[0] !== "--out")) throw Error();
      const run = read(sample);
      const results = ["floor_a1", "floor_a2", "t1"].map(arm => evaluate(run, example, arm));
      if (args.length) {
        // One exclusive file. Never overwrite a developer's edited expectations.
        try {
          save(join(args[1], "quantity.json"), JSON.stringify(example, null, 2) + "\n");
        } catch {
          return { outcome: "filesystem_error", reason: "cannot_create_suite",
            message: "Choose an existing writable directory without quantity.json." };
        }
      }
      return { outcome: "ok", data: { synthetic: true, results, saved: !!args.length },
        message: ["Support desk   ·   Offline example", "",
          "The customer requested 5 units. Both reruns returned 5. The candidate returned 6.",
          "Order extraction changed on 9/20 calls, versus 1/20 on rerun.",
          "Ticket classification changed on 2/20 calls, versus 3/20 on rerun.",
          "", ...results.map(r => r.arm.padEnd(12) + r.checks[0].verdict.toUpperCase()), "",
          args.length ? "Saved quantity.json. Run from that directory:" : "Save the editable check: metergraph demo --out .",
          "  metergraph eval run quantity.json --sample --arm floor_a1",
          "  metergraph eval run quantity.json --sample --arm t1",
          "Sign in or create a MeterGraph workspace: https://app.metergraph.dev/?cli=sample-v1&entry=terminal"].join("\n") };
    }
    const [action, file, ...flags] = args;
    if (action === "create") return createSuite(file, flags);
    if (!["run", "compare", "handoff"].includes(action) || !file || file.startsWith("-")) throw Error();
    let input, arm, dir, out, portable, constraint;
    while (flags.length) {
      const key = flags.shift();
      if (action === "handoff" && key === "--out" && !out && flags.length) out = flags.shift();
      else if (action === "handoff" && key === "--portable" && !portable) portable = true;
      else if (action === "handoff" && key === "--constraint" && constraint === undefined && flags.length) constraint = flags.shift();
      else if (key === "--sample" && !input) input = sample;
      else if (key === "--input" && !input && flags.length) input = flags.shift();
      else if (key === "--dataset" && !dir && flags.length) dir = flags.shift();
      else if (key === "--arm" && arm === undefined && flags.length) arm = flags.shift();
      else throw Error();
    }
    if (action === "compare" || action === "handoff") {
      arm ??= "t1";
      if (!input || !/^t[1-9]\d*$/.test(arm)) throw Error();
    }
    if (dir && !input && !arm) arm = "recorded";
    if ((!dir && !input) || (dir && input === sample) || typeof arm !== "string" ||
        (input ? !/^(?:t[1-9]\d*|floor_a[12])$/.test(arm) : arm !== "recorded")) throw Error();
    const suite = read(file);
    if (suite.version === 2 && !dir) throw new LocalError("Pass --dataset DIR to verify this suite against its source.");
    const run = dir ? boundRun(dir, suite, input) : read(input);
    if (action === "handoff") return handoff(run, suite, arm, out, portable, constraint);
    if (action === "compare") return compare(run, suite, arm);
    const data = evaluate(run, suite, arm);
    data.counts = { pass: 0, fail: 0, unavailable: 0 };
    for (const c of data.checks) data.counts[c.verdict]++;
    const outcome = data.checks.some(c => c.verdict === "unavailable") ? "eval_unavailable"
      : data.checks.some(c => c.verdict === "fail") ? "eval_failed" : "ok";
    return { outcome, reason: outcome === "ok" ? null : outcome, data,
      message: ["Suite " + data.revision.slice(0, 12) + "   " + arm,
        Object.entries(data.counts).map(([k,v]) => k + " " + v).join("   "),
        ...data.checks.map(c => "Check " + c.check + "   " + c.verdict.toUpperCase())].join("\n") };
  } catch (error) {
    if (error instanceof LocalError) return { outcome: "invalid_input", reason: "local_data", message: error.message };
    return { outcome: "invalid_input", reason: "invalid_local_input",
      message: "Check the arguments, suite and replay file. Run metergraph " + command + " --help." };
  }
}
