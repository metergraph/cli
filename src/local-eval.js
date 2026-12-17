import { summarize, summaryLines, percentiles, transitionFor } from "./local-metrics.js";
import { importLabels, recording, schemaFor, schemaRun, checkSchema } from "./local-reference.js";
import { dataset, loadDataset, options, LocalError } from "./local-dataset.js";
import { createHash } from "node:crypto";
import { read, save } from "./local-files.js";
import { join } from "node:path";

// From metergraph/ezswap v0.4.0 demo/map-run.json (Apache-2.0).
const sample = new URL("../assets/local/support.json", import.meta.url);
// The customer's request specifies five units independently of any output.
const example = { version: 1, checks: [{ caseId: "call-0003", field: "quantity", expected: 5 }] };
function createSuite(dir, flags) {
  const opts = options(flags, ["--field", "--out", "--split", "--labels"]);
  const field = opts["--field"], out = opts["--out"], split = opts["--split"] ?? "validation";
  if (!dir || Boolean(field) === Boolean(opts["--labels"]) || !out || !["all", "train", "validation", "heldout"].includes(split)) {
    throw new LocalError("Use eval create DIR --field FIELD --out FILE [--split validation|train|heldout|all].");
  }
  const { rows, revision, manifest } = loadDataset(dir);
  const checks = [];
  for (const [i, row] of rows.entries()) {
    if (split !== "all" && manifest.rows[i].split !== split) continue;
    checks.push({ caseId: row.id, field, expected: null });
  }
  const suite = { version: 2, dataset: revision, split, checks: opts["--labels"] ?
    importLabels(opts["--labels"],rows,checks.map(c => ({id:c.caseId}))) : checks };
  try { save(out, JSON.stringify(suite, null, 2) + "\n"); }
  catch { throw new LocalError("Choose a new writable file for the suite. Existing files are never overwritten."); }
  if (opts["--labels"]) return {outcome:"ok",data:{revision,split,checks:suite.checks.length},
    message:suite.checks.length + " verified label joins on " + checks.length + " cases."};
  return { outcome: "ok", data: { revision, split, checks: checks.length },
    message: [checks.length + " blank checks   " + split,
      "Review each request in cases.jsonl. Replace null with your own expected value.",
      "Run metergraph eval run SUITE --dataset DIR to check recorded outputs."].join("\n") };
}

function boundRun(dir, suite, input, candidate) {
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
  if (candidate) return recording(candidate,rows,selected);
  if (!input) return { schema: "metergraph.replay-run/v1", replays: selected.map(row => ({
    caseId: row.id, status: "ok", arm: "recorded", output: row.response.choices[0].message.content,
  })) };
  const run = read(input);
  if (run.recoverySuite !== undefined && run.recoverySuite !== checkSuite(suite)) {
    throw new LocalError("Recovery evidence belongs to another reviewed suite. Repeat the experiment for these checks.");
  }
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

export function checkSuite(suite) {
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
    let verdict = "unavailable", actual, reason = row ? "incomplete_response" : "missing_case";
    if (row?.status === "ok" && !row.refusal && !["length", "content_filter"].includes(row.finishReason) && typeof row.output === "string") {
      try {
        reason = "invalid_json";
        const obj = JSON.parse(row.output);
        reason = "not_object";
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          actual = Object.hasOwn(obj,field) ? obj[field] : undefined;
          verdict = actual === expected ? "pass" : "fail";
          reason = actual === undefined ? "missing_field" : typeof actual !== typeof expected || actual === null ? "wrong_type" : "mismatch";
        }
      } catch { /* malformed model output cannot establish a pass */ }
    }
    return { check: index + 1, verdict, actual, reason };
  });
  return { revision, arm, checks };
}

function failure(suite, c) {
  const {caseId,field,expected} = suite.checks[c.check-1];
  return {caseId,field,reason:c.reason,
    ...(typeof expected === "boolean" ? {expected} : {}),
    ...(typeof c.actual === "boolean" ? {actual:c.actual} : {})};
}

function gate(fields, floor) {
  if (!floor) return [];
  const thresholds = floor.split(",");
  return thresholds.flatMap(spec => {
    const [name,value,...rest] = spec.split("=");
    const field = fields.find(f => f.field === name);
    if (!field || !/^(0(\.\d+)?|1(\.0+)?)$/.test(value) || rest.length) throw new LocalError("Use --min-recall FIELD=0.9 with boolean fields.");
    return field.recall === null || field.recall < Number(value) ? [name] : [];
  });
}

function compare(run, suite, candidate, {details,changed,recorded,floor} = {}) {
  const arms = recorded ? ["recorded",candidate] : ["floor_a1", "floor_a2", candidate];
  const scores = arms.map(arm => evaluate(run, suite, arm));
  const indices = new Map();
  for (const [index, check] of suite.checks.entries()) {
    if (!indices.has(check.caseId)) indices.set(check.caseId, []);
    indices.get(check.caseId).push(index);
  }
  const rows = arms.map(arm => new Map(run.replays.filter(r => r.arm === arm).map(r => [r.caseId, r])));
  const metrics = arms.map(arm => ({ arm, failedCases: 0, failedChecks: 0, costUsd: 0, latencyMs: 0 }));
  const pairedIds = new Set(), differences = [], skipped = [];
  const transitions = {regressions:0, fixes:0, persistent:0, stablePass:0};
  let paired = 0, baselineDisagreements = 0;
  for (const [id, checks] of indices) {
    if (scores.some(s => checks.some(i => s.checks[i].verdict === "unavailable"))) {
      if (details) skipped.push({caseId:id, arms:scores.filter(s => checks.some(i => s.checks[i].verdict === "unavailable")).map(s => s.arm)});
      continue;
    }
    pairedIds.add(id);
    const before = scores[0].checks, after = scores.at(-1).checks;
    const good = list => checks.every(i => list[i].verdict === "pass");
    const transition = transitionFor(good(before), good(after));
    transitions[transition]++;
    if (details) for (const i of checks) {
      const differs = JSON.stringify(before[i].actual) !== JSON.stringify(after[i].actual);
      if (changed ? differs : after[i].verdict !== "pass" || before[i].verdict !== "pass") {
        differences.push({...failure(suite,after[i]),reason:after[i].verdict === "pass" ? "fixed" : after[i].reason,
          transition,baseline:typeof before[i].actual === "boolean" ? before[i].actual : undefined});
      }
    }
    paired++;
    if (!recorded && checks.some(i => scores[0].checks[i].verdict !== scores[1].checks[i].verdict)) baselineDisagreements++;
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
  metrics.forEach((m,j) => {
    Object.assign(m,summarize(suite,scores[j].checks,details,id => pairedIds.has(id)));
    m.latency = percentiles(Array.from(pairedIds,id => rows[j].get(id).latencyMs));
  });
  const below = gate(summarize(suite,scores.at(-1).checks,true,id => pairedIds.has(id)).fields,floor);
  const outcome = excluded ? "eval_unavailable" : (floor ? below.length : metrics.at(-1).failedCases) ? "eval_failed" : "ok";
  return { outcome, reason: outcome === "ok" ? null : outcome,
    data: { revision: scores[0].revision, paired, excluded, baselineDisagreements:recorded ? null : baselineDisagreements, perPairedCase: metrics,
      transitions, below, ...(details ? {differences,skipped} : {}) },
    message: ["Paired cases " + paired + "   Excluded " + excluded + (recorded ? "   Single recording, no reruns" : "   Baseline verdict disagreements " + baselineDisagreements),
      "Regressions " + transitions.regressions + "   fixes " + transitions.fixes + "   persistent failures " + transitions.persistent,
      ...metrics.flatMap(m => [m.arm + " p50/p95 ms " + (m.latency.p50 ?? "unknown") + "/" + (m.latency.p95 ?? "unknown"), ...summaryLines(m)]),
      ...(details ? [...differences,...skipped].map(x => JSON.stringify(x)) : []),
      ...(below.length ? ["Recall gate failed"] : []),
      ...metrics.map(m => [m.arm, m.failedCases + " failed cases", m.failedChecks + " failed checks",
        m.costUsd === null ? "unknown cost" : "$" + m.costUsd.toFixed(8) + "/case",
        m.latencyMs === null ? "unknown latency" : m.latencyMs.toFixed(1) + " ms/case"].join("   ")),
      ...(excluded ? ["Incomplete evidence. Use --details to inspect skipped IDs. For maps, increase --per-part up to 200."] : [])].join("\n") };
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
function handoff(run, suite, arm, out, portable, constraint, fields, monitor) {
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
  if (monitor) {
    const {field} = suite.checks[0];
    if (portable || fields || !data.paired || !run.recoverySuite ||
        !["success","slot","quantity"].includes(field) ||
        !suite.checks.every(c => c.field === field && (field === "success" ? c.expected === true :
          field === "slot" ? typeof c.expected === "string" : Number.isSafeInteger(c.expected)))) {
      throw new LocalError("Use --monitor alone with a reviewed recovery run for success, slot or quantity.");
    }
    rule = {field, test:field === "success" ? "verified" : "verified-match"};
  } else if (fields) {
    if (!portable || constraint) throw new LocalError("Use --portable --schema-fields NAME,NAME without a constraint.");
    rule = schemaFor(suite, fields);
  } else if (portable) {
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
  const document = { version: monitor ? 3 : fields ? 2 : 1, source: "local", paired: data.paired, excluded: data.excluded,
    disagreements: data.baselineDisagreements, failed: data.perPairedCase.map(m => m.failedCases),
    costChange: change("costUsd"), latencyChange: change("latencyMs"), rule };
  const results = new Map(run.replays.filter(r => r.arm === arm && r.status === "ok" && !r.refusal && !["length","content_filter"].includes(r.finishReason)).map(r => [r.caseId,r.output]));
  const schemaScore = fields ? checkSchema(rule,Array.from(new Set(suite.checks.map(c => c.caseId)),id => results.get(id))) : rule && !monitor ? scoreRule(run, suite, arm, rule) : null;
  const preview = JSON.stringify(document, null, 2);
  try { save(out, preview + "\n"); } catch {
    throw new LocalError("Choose a new file in a writable directory.");
  }
  if (monitor) return { outcome:"ok", data:{document}, message:[
    "Review this local file. Nothing was uploaded. Example labels and agent code stay local.", preview,
    "On a compatible Cloud workspace, select this file, save, publish and enable the check.",
    "Instrument the final decision with metergraph-cli/executions and an independent verifier.",
    ...(rule.test === "verified-match" ? ["Supply the correct " + rule.field + " for each new task in your app. Only the match result is sent."] : []),
    "https://app.metergraph.dev/?cli=import-v1&entry=terminal"
  ].join("\n") };
  return { outcome: "ok", data: { document, schemaScore }, message: [
    "Local comparison only. Nothing uploaded. Exact labels stay local.",
    preview, fields ? "Use eval schema locally to check types. Supply reviewed labels separately for correctness." : constraint ? "Optional production check: require " + rule.field + " to satisfy " + constraint + "." :
      rule ? "Optional production check: require this JSON field and type, regardless of value." : "No runnable check included.",
    ...(schemaScore ? ["Local candidate under the optional rule: " + schemaScore.pass + " passed, " +
      schemaScore.fail + " failed, " + schemaScore.unavailable + " unavailable."] : []),
    ...(fields ? [] : ["Keep the file locally. Import requires a workspace with CLI imports enabled.",
    "Open MeterGraph: https://app.metergraph.dev/?cli=import-v1&entry=terminal"]),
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
    if (action === "schema") return schemaRun(file,options(flags,["--input"])["--input"]);
    if (action === "create") return createSuite(file, flags);
    if (!["run", "compare", "handoff"].includes(action) || !file || file.startsWith("-")) throw Error();
    let input, arm, dir, out, portable, constraint, candidate, fields, details, changed, floor, monitor;
    while (flags.length) {
      const key = flags.shift();
      if (action === "handoff" && key === "--out" && !out && flags.length) out = flags.shift();
      else if (action === "handoff" && key === "--portable" && !portable) portable = true;
      else if (action === "handoff" && key === "--monitor" && !monitor) monitor = true;
      else if (action === "handoff" && key === "--constraint" && constraint === undefined && flags.length) constraint = flags.shift();
      else if (action === "handoff" && key === "--schema-fields" && !fields && flags.length) fields = flags.shift();
      else if (action === "compare" && key === "--candidate" && !candidate && flags.length) candidate = flags.shift();
      else if (action === "compare" && key === "--changed" && !changed) changed = true;
      else if (action !== "handoff" && key === "--details" && !details) details = true;
      else if (action !== "handoff" && key === "--min-recall" && !floor && flags.length) floor = flags.shift();
      else if (key === "--sample" && !input) input = sample;
      else if (key === "--input" && !input && flags.length) input = flags.shift();
      else if (key === "--dataset" && !dir && flags.length) dir = flags.shift();
      else if (key === "--arm" && arm === undefined && flags.length) arm = flags.shift();
      else throw Error();
    }
    if (changed && !details) throw new LocalError("Use --changed with --details to display local identifiers.");
    if (candidate) {
      if (input || !dir || arm) throw Error();
      input = candidate;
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
    const run = dir ? boundRun(dir, suite, input, candidate) : read(input);
    if (action === "handoff") return handoff(run, suite, arm, out, portable, constraint, fields, monitor);
    if (action === "compare") return compare(run, suite, arm, {details,changed,recorded:!!candidate,floor});
    const data = evaluate(run, suite, arm);
    Object.assign(data,summarize(suite,data.checks,details));
    data.below = gate(summarize(suite,data.checks,true).fields,floor);
    data.checks = data.checks.map(c => ({check:c.check,verdict:c.verdict,
      ...(details && c.verdict !== "pass" ? failure(suite,c) : {})}));
    data.counts = { pass: 0, fail: 0, unavailable: 0 };
    for (const c of data.checks) data.counts[c.verdict]++;
    const outcome = data.checks.some(c => c.verdict === "unavailable") ? "eval_unavailable"
      : (floor ? data.below.length : data.counts.fail) ? "eval_failed" : "ok";
    return { outcome, reason: outcome === "ok" ? null : outcome, data,
      message: ["Suite " + data.revision.slice(0, 12) + "   " + arm,
        Object.entries(data.counts).map(([k,v]) => k + " " + v).join("   "),
        ...summaryLines(data), ...(data.below.length ? ["Recall gate failed"] : []),
        ...data.checks.filter(c => !details || c.verdict !== "pass").map(c => details ? JSON.stringify(c) : "Check " + c.check + "   " + c.verdict.toUpperCase())].join("\n") };
  } catch (error) {
    if (error instanceof LocalError) return { outcome: "invalid_input", reason: "local_data", message: error.message };
    return { outcome: "invalid_input", reason: "invalid_local_input",
      message: "Check the arguments, suite and replay file. Run metergraph " + command + " --help." };
  }
}
