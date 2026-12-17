import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, isAbsolute, resolve } from "node:path";
import { loadDataset, LocalError, options } from "./local-dataset.js";
import { limit, read, save } from "./local-files.js";
import { checkSuite } from "./local-eval.js";
import { transitionFor } from "./local-metrics.js";
import { approval } from "./local-execution.js";
import { digest } from "./analysis-input.js";
import { trial, validateTrial } from "./analysis-trial.js";

const token = s => typeof s === "string" && /^[A-Za-z0-9][\w.:-]{0,95}$/.test(s);
const arms = ["floor_a1","floor_a2","t1"];

function reviewed(dir) {
  const { manifest, rows, revision } = loadDataset(dir);
  const suite = read(join(dir,"suite.json"));
  if (manifest.purpose !== "failure-eval" || suite.dataset !== revision || suite.split !== "all" ||
      suite.checks.length !== rows.length || suite.checks.some(c => c.expected == null)) {
    throw new LocalError("Use an exported failure dataset with one reviewed expectation per case in suite.json.");
  }
  const checks = new Map(suite.checks.map(c => [c.caseId,c]));
  const tasks = new Set();
  const cases = rows.map(row => {
    const check = checks.get(row.id);
    const context = JSON.parse(row.request.messages[0].content);
    if (!check || !token(check.field) || !token(context.task) || !token(context.attempt) || tasks.has(context.task)) {
      throw new LocalError("Select one reviewed decision per task. Narrow the export with --arm or --attempt.");
    }
    tasks.add(context.task);
    const observed = JSON.parse(row.response.choices[0].message.content);
    if (!Object.hasOwn(observed,check.field)) throw new LocalError("The reviewed field differs from the recorded measurement.");
    if (check.field === "success" && check.expected !== true) {
      throw new LocalError("Recovery of a failed outcome requires a reviewed expectation of true.");
    }
    return { row, context, check, observed:observed[check.field] };
  });
  return { cases, revision, suiteHash:checkSuite(suite) };
}

function reasonFor({context,check,observed}, trials) {
  const [a,b,c] = trials;
  if (trials.some(t => t.before !== a.before || t.suite !== a.suite) ||
      (context.before && context.before !== a.before) || (context.suite && context.suite !== a.suite)) return "mismatched_control";
  if (a.value !== b.value || a.after !== b.after || a.action !== b.action ||
      JSON.stringify(a.failed) !== JSON.stringify(b.failed) || JSON.stringify(a.effects) !== JSON.stringify(b.effects)) return "unstable_control";
  if (a.value !== observed || (context.action && a.action !== context.action)) return "unreproduced_baseline";
  if (trials.some(t => (t.value === check.expected) !== t.verified)) return "conflicting_verifier";
  return null;
}

function settings(args, selected) {
  const separator = args.indexOf("--");
  if (separator < 1 || !isAbsolute(args[separator+1] ?? "")) throw new LocalError("Supply an absolute trusted runner path after --.");
  const command = args.slice(separator+1);
  const flags = options(args.slice(1,separator),["--baseline","--candidate","--effects","--max-runs","--timeout-ms","--out","--approve"]);
  const baseline = flags["--baseline"], candidate = flags["--candidate"], out = flags["--out"];
  const effects = flags["--effects"]?.split(",");
  const maxRuns = Number(flags["--max-runs"]), timeoutMs = Number(flags["--timeout-ms"] ?? 30000);
  if (!token(baseline) || !token(candidate) || baseline === candidate || !effects?.every(token) ||
      !out || existsSync(out) || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300000 ||
      !Number.isSafeInteger(maxRuns) || maxRuns < selected.cases.length*3) {
    throw new LocalError("Choose distinct strategies, declared effects, a new --out and --max-runs covering three runs per case.");
  }
  const files = command.map(arg => {
    if (!isAbsolute(arg) || !existsSync(arg)) return null;
    const stat = statSync(arg);
    if (!stat.isFile()) return null;
    if (stat.size > 256*1024*1024) throw Error();
    return digest(readFileSync(arg));
  });
  if (!files[0]) throw Error();
  const plan = { baseline, candidate, command, files, effects, maxRuns, timeoutMs, out:resolve(out),
    cases:selected.cases.length, runs:selected.cases.length*3, revision:selected.revision, suite:selected.suiteHash,
    cost:"Local zero-cost runners only. Cost and effects are runner declarations, not enforced OS restrictions.",
    isolation:"A fresh directory and process per run. Trusted runner must restore external state and verify results." };
  return {plan, preview:approval(plan,flags["--approve"])};
}

// Reserve space for up to 1000 case summaries, plan metadata and excluded
// trials. Count encoded bytes as receipts arrive, before retaining each one.
export function trialBudget(remaining = limit - 4 * 1024 * 1024) {
  return entry => {
    remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1;
    return remaining < 0 ? {arm:entry.arm, error:"output_limit"} : entry;
  };
}

export async function recover(args) {
  if (process.platform === "win32") throw new LocalError("Process group cleanup requires macOS or Linux.");
  const selected = reviewed(args[0]);
  const {plan,preview} = settings(args,selected);
  if (preview) return preview;
  mkdirSync(plan.out,{mode:0o700});
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const run = {schema:"metergraph.replay-run/v1",recoverySuite:plan.suite,cases:[],replays:[]};
  const transitions = { fixes:0, regressions:0, persistent:0, stablePass:0 };
  const results = [];
  const retain = trialBudget();
  let executions = 0, halted = false;
  process.on("SIGINT",cancel);
  process.on("SIGTERM",cancel);
  try {
    for (const item of selected.cases) {
      const {row,context,check} = item;
      run.cases.push({id:row.id,model:row.model,messages:row.request.messages});
      const trials = [];
      for (const arm of arms) {
        if (controller.signal.aborted || halted) break;
        const request = {schema:"metergraph.trial/v1",trial:randomUUID(),task:context.task,attempt:context.attempt,
          field:check.field,strategy:arm === "t1" ? plan.candidate : plan.baseline};
        executions++;
        const result = await trial(plan.command,request,plan.timeoutMs,controller.signal);
        const checked = validateTrial(request,result,plan.effects);
        const entry = retain({...checked,arm});
        trials.push(entry);
        if (entry.error) halted = true;
      }
      const reason = trials.find(t=>t.error)?.error ?? (trials.length !== 3 ? "not_run" : reasonFor(item,trials));
      const result = {task:context.task,caseId:row.id,trials,reason};
      if (!reason) {
        result.transition = transitionFor(trials[0].verified,trials[2].verified);
        result.sameAction = trials[0].action === trials[2].action;
        transitions[result.transition]++;
        for (const t of trials) run.replays.push({caseId:row.id,arm:t.arm,status:"ok",
          output:JSON.stringify({[check.field]:t.value}),latencyMs:t.latencyMs,costUsd:0});
      }
      results.push(result);
    }
  } finally {
    process.off("SIGINT",cancel);
    process.off("SIGTERM",cancel);
  }
  const excluded = results.filter(r => r.reason).length;
  const data = { schema:"metergraph.recovery/v1", baseline:plan.baseline, candidate:plan.candidate,
    revision:plan.revision, suite:plan.suite, maxRuns:plan.maxRuns, timeoutMs:plan.timeoutMs, effects:plan.effects,
    executions, paired:results.length-excluded, excluded, transitions, results };
  save(join(plan.out,"receipts.json"),JSON.stringify(data)+"\n");
  save(join(plan.out,"run.json"),JSON.stringify(run)+"\n");
  const outcome = controller.signal.aborted ? "cancelled" : excluded ? "eval_unavailable" : "ok";
  return { outcome, reason:outcome === "ok" ? null : outcome, data,
    message:["Paired tasks " + data.paired + "   Inconclusive " + excluded + "   Executions " + executions,
      "Fixes " + transitions.fixes + "   Regressions " + transitions.regressions + "   Persistent " + transitions.persistent +
      "   Stable passes " + transitions.stablePass,
      ...results.filter(r=>r.reason).map(r=>r.task+"   "+r.reason),
      "Inspect receipts.json and use run.json with eval compare."].join("\n") };
}
