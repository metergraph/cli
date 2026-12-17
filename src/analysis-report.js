import { LocalError } from "./local-dataset.js";
import { read, save } from "./local-files.js";
import { digest } from "./analysis-input.js";

const version = "metergraph.analysis/v1";
const descriptions = {
  prior_result_ignored: "prior results ignored",
  unchanged_state: "unchanged states",
  repeated_action: "repeated actions",
  repeated_same_start: "repeats on the same starting state",
  new_failing_tests: "attempts with newly failing tests",
  still_failing: "attempts with original failures remaining",
  same_tool_later_succeeded: "later successes of a previously failed tool",
  missing_result: "missing execution evidence",
  unknown: "unrecognized results",
  missing_parent: "missing parent attempts",
  syntax: "syntax errors",
  range: "invalid ranges",
  match: "unmatched or ambiguous edits",
  noop: "no-op edits",
  invalid_arguments: "invalid tool arguments",
  rejected: "rejected actions",
  import: "import errors",
  timeout: "timeouts",
  runner_error: "runner errors",
  tool_error: "tool errors",
  incomplete_tests: "incomplete tests",
  unverified_receipt: "unverified test receipts",
  unconfirmed_counts: "unconfirmed pass or skip counts"
};

function totals(rows, field) {
  const groups = new Map();
  for (const row of rows) {
    for (const key of [row[field]].flat()) {
      if (!groups.has(key)) groups.set(key, { count: 0, tasks: new Set(), example: row.task });
      const group = groups.get(key);
      group.count++;
      group.tasks.add(row.task);
    }
  }
  return Object.fromEntries([...groups].sort((a,b) => b[1].count - a[1].count)
    .map(([key, group]) => [key, { ...group, tasks: group.tasks.size }]));
}

export function summarize({ records, unsupported, unlinked, rows }, text, out) {
  const tasks = new Set(rows.map(r => r.task)).size;
  const data = { schema: version, sourceHash: digest(text), records, unsupported, unlinked, tasks,
    attempts: rows.length, stages: totals(rows, "stage"), findings: totals(rows, "findings"),
    outcomes: totals(rows, "outcome"), rows };
  if (out) {
    const report = { ...data, checksum: digest(JSON.stringify(data)) };
    save(out, JSON.stringify(report) + "\n");
  }
  const lines = [
    "Attempts " + rows.length + "   Tasks " + tasks + "   Input records " + records + "   Unsupported " + unsupported,
    "Execution   " + Object.entries(data.stages).map(([k,v]) => k + " " + v.count).join("   "),
    "Outcomes    " + Object.entries(data.outcomes).map(([k,v]) => k + " " + v.count).join("   ")
  ];
  if (unlinked) lines.push("Untagged recordings " + unlinked + "   counted separately. Histories may overlap.");
  if (Object.keys(data.findings).length) lines.push("", "Observations can overlap");
  for (const [key, group] of Object.entries(data.findings)) {
    lines.push(String(group.count).padStart(5) + "  " + descriptions[key] +
      "  ·  tasks " + group.tasks + "  ·  example " + group.example);
  }
  if (data.stages.tool_completed) lines.push("Tool success alone does not establish task success.");
  lines.push("", out ? "Inspect with metergraph analyze show REPORT --task ID" : "Use --out REPORT to inspect tasks.");
  return { outcome: "ok", data, message: lines.join("\n") };
}

// Reopening an analysis is read-only. A checksum catches accidental edits.
// Validate the fields used in output even when a report has a valid checksum.
const label = v => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(v);
const count = v => Number.isSafeInteger(v) && v >= 0;
const tags = new Set(["task", "id", "parent", "arm", "decision", "event", "stage", "outcome",
  "reason", "afterFailure", "verdict"]);
const hashes = new Set(["action","before","after","operation","suite","run","resetFrom"]);
function safe(row) {
  if (!label(row?.task) || !label(row.id) || !count(row.order) || !count(row.record) ||
      !count(row.step) || !label(row.outcome) || !label(row.stage) || !Array.isArray(row.findings) ||
      !["pass","fail","unavailable"].includes(row.verdict)) return false;
  return Object.entries(row).every(([key,v]) => {
    if (tags.has(key)) return label(v);
    if (hashes.has(key)) return typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
    if (key === "missingParent") return v === true;
    if (key === "findings") return v.every(f => typeof f === "string" && Object.hasOwn(descriptions, f));
    if (key === "tests") return Object.keys(v).length === 3 && [v.added, v.remaining, v.resolved].every(count);
    if (["costUsd","latencyMs"].includes(key)) return Number.isFinite(v) && v >= 0;
    return ["record","step","order","callStep"].includes(key) && count(v);
  });
}

export function loadReport(file) {
  const { checksum, ...data } = read(file);
  if (data.schema !== version || digest(JSON.stringify(data)) !== checksum ||
      !Array.isArray(data.rows) || !data.rows.length || !data.rows.every(safe) || !count(data.unsupported)) {
    throw new LocalError("Invalid or modified report. Analyze the original input again.");
  }
  return data;
}

export function show(file, task) {
  const report = loadReport(file);
  const rows = report.rows.filter(r => r.task === task);
  if (!rows.length) throw new LocalError("Choose a task ID from the report.");
  const lines = ["Task " + task, ""];
  for (const r of rows) {
    lines.push(r.order + ". " + r.id + "   " + r.outcome + "   " + r.stage +
      "   [record " + r.record + ", step " + r.step + "]");
    if (r.parent) lines.push("   Parent " + r.parent);
    if (r.tests) lines.push("   Original failures remaining " + r.tests.remaining + "   resolved " +
      r.tests.resolved + "   newly failing " + r.tests.added);
    if (r.afterFailure) lines.push("   Same tool succeeded after " + r.afterFailure + ". Task outcome unverified.");
    const notes = r.findings.filter(f => f !== r.outcome && f !== "same_tool_later_succeeded");
    if (notes.length) lines.push("   " + notes.map(f => f.replaceAll("_"," ")).join(", "));
  }
  return { outcome: "ok", data: { task, rows }, message: lines.join("\n") };
}
