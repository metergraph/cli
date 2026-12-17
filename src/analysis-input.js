import { createHash } from "node:crypto";
import { LocalError, records } from "./local-dataset.js";
import { recordingIndex, toolAttempts } from "./analysis-tools.js";

export const digest = text => createHash("sha256").update(text).digest("hex");
export const schema = "metergraph.attempt/v1";
const events = new Set(["rejected", "applied", "completed", "error", "timeout", "missing", "unknown"]);
const reasons = new Set(["syntax", "noop", "range", "match", "invalid_arguments", "import", "tool_error"]);
const validKey = s => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(s);
const fingerprint = s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const position = n => Number.isSafeInteger(n) && n > 0;
const metric = n => Number.isFinite(n) && n >= 0;
const fields = (row, keys, accepts) => keys.every(k => row[k] === undefined || accepts(row[k]));

function attempt(row, record, step) {
  const { task, id, order, event, parent, arm, decision, before, after, action, reason,
    latencyMs, costUsd, suite, operation, resetFrom } = row;
  if (!validKey(task) || !validKey(id) || !position(order) || !events.has(event) ||
      !fields(row, ["parent", "arm", "decision"], validKey) ||
      !fields(row, ["before", "after", "action", "suite", "operation", "resetFrom"], fingerprint) ||
      !fields(row, ["costUsd", "latencyMs"], metric) ||
      (reason !== undefined && !reasons.has(reason)) ||
      (event === "rejected" && before && after && before !== after)) {
    throw new LocalError("Invalid attempt in record " + record + ".");
  }
  return { task, id, order, event, parent, arm, decision, before, after, action, reason,
    latencyMs, costUsd, record, step, suite, operation, resetFrom };
}

export function parseAttempts(text, observe) {
  const input = records(text);
  if (!Array.isArray(input) || !input.length) throw new LocalError("Expected at least one record.");
  const rows = [];
  let unsupported = 0;
  const { byRecord, unlinked } = recordingIndex(input, digest);
  for (const [i, original] of input.entries()) {
    const row = byRecord.has(i) ? byRecord.get(i) : original;
    if (row === null && byRecord.has(i)) continue;
    const record = i + 1;
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new LocalError("Expected an object in record " + record + ".");
    }
    if (row.schema === schema) {
      const current = attempt(row, record, 1);
      // Only the detector sees the raw editor and test evidence.
      current.evidence = { editor: row.editor, receipt: row.receipt };
      rows.push(current);
    } else {
      const calls = toolAttempts(row, record, digest, observe);
      if (!calls.length) unsupported++;
      for (const call of calls) rows.push({ ...attempt(call, record, call.step), callStep: call.callStep });
    }
  }
  if (!rows.length) throw new LocalError("No supported attempts. Check the input format.");
  rows.sort((a,b) => a.task === b.task ? a.order - b.order : a.task < b.task ? -1 : 1);
  const byId = new Map();
  let last;
  for (const r of rows) {
    const key = r.task + "/" + r.id;
    if (byId.has(key) || (last?.task === r.task && last.order === r.order)) {
      throw new LocalError("Duplicate attempt ID or order in record " + r.record + ".");
    }
    byId.set(key, r);
    last = r;
  }
  for (const r of rows) {
    if (!r.parent) continue;
    const p = byId.get(r.task + "/" + r.parent);
    if (!p) r.missingParent = true;
    else if (p.order >= r.order) throw new LocalError("Parent must precede child in record " + r.record + ".");
  }
  return { records: input.length, unsupported, unlinked, rows };
}
