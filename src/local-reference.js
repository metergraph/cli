import { isDeepStrictEqual } from "node:util";
import { LocalError, normalize, records } from "./local-dataset.js";
import { readText, read } from "./local-files.js";

export function importLabels(file, rows, selected) {
  const ids = new Set(rows.map(x => x.id)), labels = new Map();
  let fields;
  for (const {caseId, expected} of records(readText(file))) {
    if (!ids.has(caseId)) throw new LocalError("Unknown label ID. Match the dataset's string IDs.");
    if (labels.has(caseId)) throw new LocalError("Duplicate label ID.");
    if (!expected || typeof expected !== "object" || Array.isArray(expected)) throw new LocalError("Provide a field map under expected.");
    const names = Object.keys(expected).sort();
    fields ??= names;
    if (!names.length || !isDeepStrictEqual(names,fields) || names.some(k => !k || !["boolean","string","number"].includes(typeof expected[k]) ||
        typeof expected[k] === "number" && (!Number.isFinite(expected[k]) || Number.isInteger(expected[k]) && !Number.isSafeInteger(expected[k])))) {
      throw new LocalError("Use the same fields with complete string, boolean or safe numeric labels for each case.");
    }
    labels.set(caseId,expected);
  }
  const checks = [];
  for (const {id} of selected) {
    if (!labels.has(id)) throw new LocalError("Missing labels for a selected case.");
    for (const field of fields) checks.push({ caseId:id, field, expected:labels.get(id)[field] });
  }
  if (checks.length > 1000) throw new LocalError("Limit the suite to 1000 checks.");
  return checks;
}

// A second recording has no rerun arm. Do not manufacture noise-floor evidence.
export function recording(file, rows, selected) {
  const original = new Map(rows.map(r => [r.id,r])), seen = new Set(), replays = [];
  let model;
  for (const [i,raw] of records(readText(file)).entries()) {
    const row = normalize(raw,i+1)?.item;
    if (!row || !original.has(row.id) || seen.has(row.id)) throw new LocalError("Use one supported response per known case ID.");
    const source = original.get(row.id);
    model ??= row.model;
    if (model !== row.model || !isDeepStrictEqual({...source.request, model},row.request)) {
      throw new LocalError("Candidate model, messages or normalized generation settings differ across matched inputs.");
    }
    seen.add(row.id);
    replays.push({caseId:row.id,arm:"t1",status:"ok",output:row.response.choices[0].message.content,latencyMs:raw.latencyMs});
  }
  return {schema:"metergraph.replay-run/v1",replays:replays.concat(selected.map(row => ({
    caseId:row.id,arm:"recorded",status:"ok",output:row.response.choices[0].message.content
  })))};
}

export function schemaFor(suite, names) {
  const fields = names.split(",");
  const types = new Map();
  for (const check of suite.checks) {
    const t = typeof check.expected;
    if (types.has(check.field) && types.get(check.field) !== t) throw new LocalError("Each field needs one consistent type.");
    types.set(check.field,t);
  }
  if (fields.length !== types.size || new Set(fields).size !== fields.length ||
      fields.some(k => !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(k) || !types.has(k))) {
    throw new LocalError("Explicitly list every reviewed public field name once with --schema-fields.");
  }
  return {version:1,kind:"required-fields",fields:Object.fromEntries(fields.map(k => [k,types.get(k)]))};
}

export function checkSchema(rule, outputs) {
  if (rule?.kind !== "required-fields" || rule.version !== 1 || !rule.fields || !Object.keys(rule.fields).length ||
      Object.values(rule.fields).some(t => !["boolean","number","string"].includes(t))) throw new LocalError("Invalid local schema.");
  const counts = {pass:0,fail:0,unavailable:0};
  for (const text of outputs) {
    if (text == null) { counts.unavailable++; continue; }
    try {
      const value = JSON.parse(text);
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          !Object.entries(rule.fields).every(([k,t]) => Object.hasOwn(value,k) && typeof value[k] === t)) counts.fail++;
      else counts.pass++;
    } catch { counts.fail++; }
  }
  return counts;
}

export function schemaRun(file, data) {
  const rule = read(file).rule;
  const rows = records(readText(data));
  if (!rows.length) throw new LocalError("Supply recorded traces.");
  const counts = checkSchema(rule,rows.map((r,i) => normalize(r,i+1)?.item?.response.choices[0].message.content));
  const outcome = counts.unavailable ? "eval_unavailable" : counts.fail ? "eval_failed" : "ok";
  return {outcome,reason:outcome === "ok" ? null : outcome,data:counts,
    message:"Schema only. " + counts.pass + " passed, " + counts.fail + " failed, " + counts.unavailable + " unavailable."};
}
