import { isDate, isTimestamp } from "./read-contract.js";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { read, readText, save, limit } from "./local-files.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const schema = "metergraph.dataset/v1";
const present = value => typeof value === "string" && value.trim().length > 0;
const sensitive = /@|\b(?:password|authorization|secret|bearer|api[_-]?key|access_token)\b|sk-[\w-]{8,}/i;

export class LocalError extends Error {}

export function options(args, names) {
  const flags = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i], value = args[i + 1];
    if (!names.includes(name) || flags.has(name) || !value || value.startsWith("-")) throw Error();
    flags.set(name, value);
  }
  return Object.fromEntries(flags);
}

export function records(text) {
  if (text.trimStart().startsWith("[")) return JSON.parse(text);
  return text.split(/\r?\n/).filter(line => line.trim()).map((line, i) => {
    try { return JSON.parse(line); } catch { throw new LocalError("Invalid JSON in record " + (i + 1) + "."); }
  });
}

// A deliberately narrow chat subset. Never carry through transport headers or
// arbitrary metadata. The resulting request/response pairs use ezswap's raw adapter.
export function normalize(row, index) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return { status: "unsupported" };
  const native = row.schema === "metergraph.replay-trace/v1";
  if (native) {
    const req = row.request;
    if (!req?.messages || !row.response) return { status: "metadata_only" };
    const turns = row.response.messages;
    let text = row.response.text;
    if (turns != null) {
      const turn = turns[0];
      if (!Array.isArray(turns) || turns.length !== 1 || turn?.role !== "assistant" ||
          turn.tool_calls?.length || turn.refusal || turn.truncated ||
          (turn.finish_reason && turn.finish_reason !== "stop") ||
          !Array.isArray(turn.parts) || turn.parts.some(p => p?.type !== "text" || !present(p.content ?? p.text))) {
        return { status: "unsupported" };
      }
      const answer = turn.parts.map(p => p.content ?? p.text).join("");
      if (text != null && text !== answer) return { status: "unsupported" };
      text = answer;
    }
    if (!present(text)) return { status: "metadata_only" };
    if (!Array.isArray(req.messages) || req.messages.some(m => !Array.isArray(m?.parts) ||
        m.parts.some(p => p?.type !== "text" || !present(p.content ?? p.text))) ||
        row.response.tool_calls?.length || row.response.refusal || req.forced_tool ||
        row.meta?.missing?.length || (req.system != null && typeof req.system !== "string")) {
      return { status: "unsupported" };
    }
    const chat = req.messages.map(m => ({ role: m.role, content: m.parts.map(p => p.content ?? p.text).join("") }));
    if (req.system) chat.unshift({ role: "system", content: req.system });
    row = { ...row, ts: row.meta?.ts ?? row.ts, trace_id: row.trace_id ?? row.meta?.trace_id,
      request: { ...req, system: undefined, messages: chat }, modelParameters: req.params,
      response: { choices: [{ message: { content: text }, finish_reason: row.response.finish_reason }] } };
  }
  const generation = row.type === "GENERATION";
  if (row.type && !generation) return { status: "unsupported" };
  const request = generation ? row.input : row.request;
  if (generation && (row.level === "ERROR" || row.output?.type === "tool_call")) return {status: "unsupported"};
  const messages = typeof request === "string" ? [{ role: "user", content: request }]
    : Array.isArray(request) ? request : request?.messages;
  const response = generation ? row.output : row.response?.choices?.[0]?.message;
  const model = row.model ?? request?.model;
  if (messages == null || response == null) return { status: "metadata_only" };
  if (!present(model) || !Array.isArray(messages) || !messages.some(m => m?.role === "user") ||
      messages.some(m => !["user", "assistant", "system"].includes(m?.role) || !present(m.content) || m.tool_calls) ||
      request?.tools || request?.functions || request?.system || response?.tool_calls || response?.refusal ||
      row.truncated || row.meta?.truncated || row.response?.choices?.length > 1 ||
      ["length", "content_filter"].includes(row.response?.choices?.[0]?.finish_reason)) return { status: "unsupported" };
  const output = typeof response === "string" ? response :
    generation && !(response.role === "assistant" && Object.hasOwn(response, "content")) ? JSON.stringify(response) : response.content;
  if (!present(output) || JSON.stringify([messages, output]).includes("...[truncated]")) return { status: "unsupported" };
  const input = messages.map(({role, content}) => ({role, content}));
  const key = hash(JSON.stringify(input.map(m => [m.role, m.content.trim()])));
  const trace = row.traceId ?? row.trace_id;
  const id = present(row.id) ? row.id : "case-" + key.slice(0, 20);
  const item = { id, model, request: { model, messages: input },
    response: { choices: [{ message: { role: "assistant", content: output }, finish_reason: "stop" }] } };
  if (present(trace)) item.trace_id = trace;
  if (present(row.part)) item.part = row.part;
  if (present(row.provider)) item.provider = row.provider;
  if (present(row.ts ?? row.startTime)) item.ts = row.ts ?? row.startTime;
  for (const name of ["temperature", "top_p", "max_tokens", "max_completion_tokens"]) {
    const raw = request?.[name] ?? row.modelParameters?.[name];
    const value = present(raw) ? Number(raw) : raw;
    if (Number.isFinite(value)) item.request[name] = value;
  }
  if (request?.response_format?.type === "json_object") item.request.response_format = { type: "json_object" };
  else if (request?.response_format && request.response_format.type !== "text") return { status: "unsupported" };
  return { status: "eligible", key, item, index, source: native ? "ezswap" : generation ? "langfuse" : "chat" };
}

// Union before deduplication so a duplicate joining two traces cannot leak
// related examples into a different split.
function partition(rows, evaluation = false) {
  const parent = new Map();
  function root(key) {
    let node = key;
    while (parent.has(node)) node = parent.get(node);
    if (key !== node) parent.set(key, node);
    return node;
  }
  for (const row of rows) {
    if (!row.item.trace_id) continue;
    const a = root(row.key), b = root("trace:" + row.item.trace_id);
    if (a !== b) parent.set(b, a);
  }
  const unique = new Map(), ids = new Set();
  for (const row of rows) {
    if (unique.has(row.key)) continue;
    if (ids.has(row.item.id)) throw new LocalError("Conflicting case IDs. Select a single example per ID.");
    ids.add(row.item.id);
    unique.set(row.key, row);
  }
  const items = [...unique.values()];
  const groups = [...new Set(items.map(row => root(row.key)))].sort();
  if (groups.length < 3) {
    if (evaluation) return items.map(row => ({ ...row, group: root(row.key), split: "validation" }));
    throw new LocalError("Select at least three independent input groups after deduplication.");
  }
  const n = Math.max(1, Math.floor(groups.length / 5));
  const splits = new Map(groups.map((group, i) => [group, i < n ? "heldout" : i < 2 * n ? "validation" : "train"]));
  return items.map(row => ({ ...row, group: root(row.key), split: splits.get(root(row.key)) }));
}

function manifestFor(items, sourceHash, text) {
  return { schema, sourceHash, digest: hash(text), rows: items.map(({index, source, group, split}) =>
    ({ index, source, group, split })) };
}

export function loadDataset(dir) {
  const manifest = read(join(dir, "manifest.json"));
  const text = readText(join(dir, "cases.jsonl"));
  const rows = records(text);
  if (manifest.schema !== schema || !Array.isArray(manifest.rows) || rows.length !== manifest.rows.length ||
      manifest.digest !== hash(text) || !rows.length || rows.length > 1000) throw new LocalError("Dataset changed. Rebuild from the reviewed source.");
  if (!/^[a-f0-9]{64}$/.test(manifest.sourceHash)) throw Error();
  const groups = new Map(), traces = new Map(), inputs = new Set(), ids = new Set();
  for (const [i, row] of rows.entries()) {
    const { group, split, index, source } = manifest.rows[i];
    if (!Number.isSafeInteger(index) || index <= (manifest.rows[i-1]?.index ?? 0) ||
        !["ezswap", "langfuse", "chat"].includes(source) || !present(row.id)) throw Error();
    const { key } = normalize(row, i + 1);
    if (!key || !present(group) || !["train", "validation", "heldout"].includes(split) ||
        ids.has(row.id) || inputs.has(key) || (groups.has(group) && groups.get(group) !== split) ||
        (row.trace_id && traces.has(row.trace_id) && traces.get(row.trace_id) !== group)) throw Error();
    groups.set(group, split);
    if (row.trace_id) traces.set(row.trace_id, group);
    inputs.add(key);
    ids.add(row.id);
  }
  if (new Set(groups.values()).size !== 3 && !(manifest.purpose === "failure-eval" &&
      groups.size < 3 && manifest.rows.every(r => r.split === "validation"))) throw Error();
  for (const split of ["train", "validation", "heldout"]) {
    const lines = rows.filter((_,i) => manifest.rows[i].split === split).map(row => JSON.stringify(row));
    if (readText(join(dir, split + ".jsonl")) !== lines.join("\n") + "\n") {
      throw new LocalError("A split file differs from the frozen dataset.");
    }
  }
  return { rows, manifest, revision: hash(JSON.stringify(manifest)) };
}

function describe({rows, manifest, revision}) {
  const counts = { train: 0, validation: 0, heldout: 0 };
  for (const {split} of manifest.rows) counts[split]++;
  return { outcome: "ok", data: { revision, cases: rows.length, counts },
    message: [rows.length + " cases   " + revision.slice(0, 12),
      Object.entries(counts).map(([k,v]) => k + " " + v).join("   "),
      "Review cases.jsonl locally. Create checks with metergraph eval create."].join("\n") };
}

export function dataset(args) {
  const [action, file, ...rest] = args;
  if (!file || file.startsWith("-")) throw Error();
  if (action === "verify" && !rest.length) return describe(loadDataset(file));
  if (!["preview", "build"].includes(action)) throw Error();
  const flags = options(rest, ["--model", "--from", "--until", ...(action === "build" ? ["--out", "--rows"] : [])]);
  const start = flags["--from"], end = flags["--until"];
  if ((start && !isDate(start)) || (end && !isDate(end))) {
    throw new LocalError("Use UTC dates in YYYY-MM-DD format.");
  }
  const from = start ? Date.parse(start) : -Infinity;
  const until = end ? Date.parse(end) : Infinity;
  if (from >= until) throw new LocalError("--until must be after --from.");
  const text = readText(file);
  const raw = records(text);
  if (!raw.length || raw.length > 10000) throw new LocalError("Provide 1 to 10000 source records.");
  const all = raw.map((row, i) => {
    const request = row?.type === "GENERATION" ? row.input : row?.request;
    const model = row?.model ?? request?.model;
    if (flags["--model"] && model !== flags["--model"]) return { status: "filtered" };
    if (start || end) {
      const native = row?.schema === "metergraph.replay-trace/v1";
      const ts = (native ? row.meta?.ts : undefined) ?? row?.ts ?? row?.startTime;
      if (!isTimestamp(ts)) return { status: "invalid_timestamp" };
      const time = Date.parse(ts);
      if (time < from || time >= until) return { status: "filtered" };
    }
    return normalize(row, i + 1);
  });
  if (action === "preview") {
    const preview = all.map(({status}, i) => ({
      row: i + 1, status, sensitive: status !== "filtered" && status !== "invalid_timestamp" && sensitive.test(JSON.stringify(raw[i])),
    }));
    const counts = { eligible: 0, metadata_only: 0, unsupported: 0, flagged: 0 };
    for (const row of preview) { counts[row.status] = (counts[row.status] ?? 0) + 1; if (row.sensitive) counts.flagged++; }
    const visible = preview.filter(r => r.status !== "filtered" && r.status !== "invalid_timestamp");
    return { outcome: "ok", data: { counts, rows: preview },
      message: ["Local preview   " + Object.entries(counts).map(([k,v]) => k + " " + v).join("   "),
        ...(counts.invalid_timestamp ? ["Date filter skipped rows with missing or invalid timestamps. Include a time zone."] : []),
        ...visible.slice(0, 40).map(r => r.row + "  " + r.status + (r.sensitive ? "  review sensitive data" : "")),
        ...(visible.length > 40 ? ["Use --json for all rows."] : []),
        counts.eligible ? "Review the source locally. Select records with --rows 1,2,3 or --rows all."
          : "No eligible records. Check your filters and whether requests and responses were captured."].join("\n") };
  }
  const out = flags["--out"], selection = flags["--rows"];
  if (!out || !selection) throw new LocalError("Specify a new --out directory and --rows all or a comma-separated list.");
  const eligible = all.filter(row => row.item);
  if (!eligible.length) throw new LocalError("No eligible records. Run dataset preview with the same filters to see why.");
  const indices = selection.split(",");
  if (selection !== "all" && indices.some(i => !/^[1-9]\d*$/.test(i) || !all[Number(i)-1]?.item)) {
    throw new LocalError("A selected row is missing or ineligible. Run dataset preview.");
  }
  const selected = new Set(indices.map(Number));
  const items = partition(selection === "all" ? eligible : eligible.filter(row => selected.has(row.index)));
  return writeDataset(items, hash(text), out);
}

export function failureDataset(rows, sourceHash, out) {
  const items = partition(rows.map((row,i) => normalize(row, i+1)), true);
  if (items.length !== rows.length) throw new LocalError("Duplicate failure cases.");
  return writeDataset(items, sourceHash, out, "failure-eval");
}

function writeDataset(items, sourceHash, out, purpose) {
  const jsonl = items.map(row => JSON.stringify(row.item)).join("\n") + "\n";
  if (items.length > 1000 || Buffer.byteLength(jsonl) > limit) throw new LocalError("Select up to 1000 cases and 16 MiB.");
  const manifest = manifestFor(items, sourceHash, jsonl);
  if (purpose) manifest.purpose = purpose;
  try {
    mkdirSync(out, {mode: 0o700});
    save(join(out, "cases.jsonl"), jsonl);
    for (const split of ["train", "validation", "heldout"]) {
      const lines = items.filter(r => r.split === split).map(r => JSON.stringify(r.item));
      save(join(out, split + ".jsonl"), lines.join("\n") + "\n");
    }
    save(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  } catch { throw new LocalError("Cannot save dataset. Use a new directory in a writable location."); }
  return describe(loadDataset(out));
}
