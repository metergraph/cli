import { join } from "node:path";
import { LocalError, failureDataset, options } from "./local-dataset.js";
import { readText, save } from "./local-files.js";
import { digest, parseAttempts } from "./analysis-input.js";
import { loadReport } from "./analysis-report.js";
import { exclude } from "./analysis-compare.js";

const key = row => row.task + "/" + row.id;
const scalar = x => typeof x === "string" || typeof x === "boolean" ||
  (Number.isFinite(x) && (!Number.isInteger(x) || Number.isSafeInteger(x)));

function argumentValues(report, file, field, sample) {
  const text = file === "sample" ? sample() : readText(file);
  if (digest(text) !== report.sourceHash) throw new LocalError("The source does not match this report.");
  const values = new Map();
  parseAttempts(text, (row, args) => {
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { return; }
    }
    if (args && typeof args === "object" && !Array.isArray(args) && Object.hasOwn(args,field)) {
      values.set(key(row), { action: row.action, value: args[field] });
    }
  });
  return values;
}

// Only export a measured outcome or one explicitly selected argument.
// The exported request is a reference to a decision, never a training prompt.
export function exportFindings(file, args, sample) {
  const flags = options(args, ["--finding","--arm","--attempt","--task","--field","--source","--expect","--candidate","--out"]);
  const finding = flags["--finding"], out = flags["--out"], candidate = flags["--candidate"];
  const field = flags["--field"] ?? "success";
  if (!out || !finding || flags["--field"] === "success" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field) ||
      Boolean(flags["--source"]) !== Boolean(flags["--field"])) {
    throw new LocalError("Choose --finding and --out. For a tool argument also supply --field and --source.");
  }
  const report = loadReport(file);
  const selected = report.rows.filter(r => (finding === "failed" ? r.verdict === "fail" : r.findings.includes(finding) || r.outcome === finding) &&
    (!flags["--arm"] || r.arm === flags["--arm"]) && (!flags["--task"] || r.task === flags["--task"]) &&
    (!flags["--attempt"] || r.id === flags["--attempt"]));
  if (!selected.length || selected.length > 1000) throw new LocalError("Select 1 to 1000 matching attempts.");
  const expected = flags["--expect"] === undefined ? null : JSON.parse(flags["--expect"]);
  if (flags["--expect"] !== undefined && (!scalar(expected) || (!flags["--field"] && typeof expected !== "boolean"))) {
    throw new LocalError("Supply an explicit JSON scalar. Execution success requires a boolean.");
  }
  const values = flags["--source"] && argumentValues(report, flags["--source"], field, sample);
  function output(row) {
    if (values) {
      const item = values.get(key(row));
      if (!item || item.action !== row.action || !scalar(item.value)) throw new LocalError("Missing or invalid scalar tool argument.");
      return item.value;
    }
    if (row.verdict === "unavailable") throw new LocalError("Task outcome is unverified. Select a tool argument or supply verified task evidence.");
    return row.verdict === "pass";
  }
  const cases = [], alternatives = [], checks = [];
  for (const row of selected) {
    const context = { task: row.task, attempt: row.id, decision: row.decision, before: row.resetFrom ?? row.before,
      suite: row.suite, operation: row.operation, action: row.action, finding };
    const id = "case-" + digest(key(row)).slice(0,24);
    const model = "recorded-evidence";
    const request = { model, messages: [{ role: "user", content: JSON.stringify(context) }] };
    function recorded(r) {
      const content = JSON.stringify({ [field]: output(r) });
      return { id, trace_id: row.task, model, request, response: { choices: [
        { message: { role: "assistant", content }, finish_reason: "stop" }
      ] } };
    }
    cases.push(recorded(row));
    checks.push({caseId:id, field, expected});
    if (candidate) {
      const nextCall = values && candidate === "next";
      const matches = report.rows.filter(r => r.task === row.task && (nextCall
        ? row.operation && r.operation === row.operation && r.order > row.order && r.callStep > row.step
        : r.arm === candidate));
      // Two siblings in the next matching turn have no temporal ordering.
      if (nextCall ? !matches.length || matches[1]?.callStep === matches[0].callStep :
        values || matches.length !== 1 || matches[0].id === row.id || exclude(row, matches[0])) {
        throw new LocalError("No unique comparable alternative. Use next for the next call of the same tool.");
      }
      alternatives.push(recorded(matches[0]));
    }
  }
  const { data } = failureDataset(cases, report.sourceHash, out);
  const suite = { version: 2, dataset: data.revision, split: "all", checks };
  if (candidate) save(join(out,"candidate.jsonl"), alternatives.map(r => JSON.stringify(r)).join("\n") + "\n");
  save(join(out,"suite.json"), JSON.stringify(suite,null,2) + "\n");
  const review = expected === null;
  return { outcome:"ok", data:{...data, field, reviewRequired:review, candidate:Boolean(candidate)},
    message:[cases.length + " local eval cases   " + field + "   " + new Set(selected.map(r=>r.task)).size + " tasks",
      review ? "Review cases.jsonl and replace every null in suite.json." : "Applied your explicit expectation to every selected case.",
      "Run metergraph eval run DIR/suite.json --dataset DIR",
      ...(candidate ? ["Compare with metergraph eval compare DIR/suite.json --dataset DIR --candidate DIR/candidate.jsonl"] : [])
    ].join("\n") };
}
