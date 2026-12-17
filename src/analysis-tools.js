import { LocalError } from "./local-dataset.js";

// The recorder saves full chat history on each request. Accept one linear
// chain per trace. A later request can contain the earlier tool's result.
export function recordingIndex(input, digest) {
  const groups = new Map(), byRecord = new Map();
  let unlinked = 0;
  for (const [i, row] of input.entries()) {
    if (row?.schema || !Array.isArray(row?.request?.messages) ||
        !Array.isArray(row.response?.choices)) continue;
    const choices = row.response.choices;
    if (choices.length !== 1 || choices[0]?.message?.role !== "assistant") continue;
    const tagged = typeof row.trace_id === "string" && row.trace_id.length > 0;
    if (!tagged) unlinked++;
    const task = tagged ? "trace-" + digest(row.trace_id).slice(0,24) : "record-" + (i+1);
    const messages = [...row.request.messages, choices[0].message];
    const history = [];
    for (const m of messages) {
      if (m?.role === "tool") history.push(["result",m.tool_call_id,m.content]);
      if (m?.role === "assistant" && m.tool_calls != null) {
        if (!Array.isArray(m.tool_calls)) throw new LocalError("Invalid tool history in record " + (i+1) + ".");
        for (const t of m.tool_calls) history.push(["call",t?.id,t?.function?.name,t?.function?.arguments]);
      }
    }
    const keys = history.map(h => JSON.stringify(h));
    const previous = groups.get(task);
    if (previous && keys.some((s,j) => j < previous.keys.length && previous.keys[j] !== s)) {
      throw new LocalError("Divergent tool histories. Supply one complete transcript per task.");
    }
    byRecord.set(i, null);
    if (!previous || previous.keys.length < keys.length) groups.set(task, { keys, i, task, messages });
  }
  for (const { i, task, messages } of groups.values()) byRecord.set(i, { task, messages });
  return { byRecord, unlinked };
}

// Tool completion describes the tool, never the overall task. A text response
// or a request to call a tool alone cannot establish successful execution.
function toolResult(message) {
  let data = message.content;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return { event: "unknown" }; }
  }
  if (!data || typeof data !== "object") return { event: "unknown" };
  const state = { before: data.before, after: data.after };
  if (data.ok === true && !data.error) return { ...state, event: "completed" };
  if (data.ok !== false) return { event: "unknown" };
  switch (data.error?.code) {
    case "timeout": return { ...state, event: "timeout" };
    case "invalid_arguments": return { ...state, event: "rejected", reason: "invalid_arguments" };
    default: return { ...state, event: "error", reason: "tool_error" };
  }
}

export function toolAttempts(row, record, digest, observe) {
  const native = row.schema === "metergraph.replay-trace/v1";
  if (row.schema && !native) return [];
  const messages = native ? row.request?.messages : row.messages;
  if (!Array.isArray(messages)) return [];
  const incomplete = native && (row.meta?.truncated || row.meta?.missing?.length);
  const turns = [...messages];
  if (native) {
    if (Array.isArray(row.response?.messages)) turns.push(...row.response.messages);
    if (row.response?.tool_calls?.length) turns.push({ role: "assistant", tool_calls: row.response.tool_calls });
  }
  const task = row.task ?? "record-" + record;
  const calls = new Map(), results = new Set(), rows = [];
  let parent;
  const invalid = () => { throw new LocalError("Invalid or ambiguous tool history in record " + record + "."); };
  const key = id => {
    if (typeof id !== "string" || !id.length) invalid();
    return id;
  };
  for (const [i, turn] of turns.entries()) {
    if (turn?.role === "assistant" && turn.tool_calls != null) {
      if (!Array.isArray(turn.tool_calls)) invalid();
      for (const tool of turn.tool_calls) {
        const id = key(tool?.id);
        const fn = tool.function ?? tool;
        if (calls.has(id) || results.has(id) || typeof fn.name !== "string" || !fn.name) invalid();
        const order = rows.length + 1;
        const entry = { task, id: "call-" + order, order, callStep: i + 1, step: i + 1,
          event: "missing", operation: digest(fn.name),
          action: fn.arguments == null ? undefined : digest(JSON.stringify([fn.name, fn.arguments])) };
        // Parallel tool calls are siblings. Do not invent a retry sequence.
        if (parent && turn.tool_calls.length === 1 && results.has(parent)) entry.parent = calls.get(parent).id;
        calls.set(id, entry);
        observe?.(entry, fn.arguments);
        rows.push(entry);
      }
      parent = turn.tool_calls.length === 1 ? turn.tool_calls[0].id : undefined;
    } else if (turn?.role === "tool") {
      const id = key(turn.tool_call_id);
      if (results.has(id)) invalid();
      results.add(id);
      const entry = calls.get(id);
      if (!entry) {
        const order = rows.length + 1;
        rows.push({ task, id: "orphan-" + order, order, step: i + 1, event: "unknown" });
      } else {
        Object.assign(entry, incomplete ? { event: "unknown" } : toolResult(turn), { step: i + 1 });
      }
    }
  }
  if (!rows.length && (native || turns.some(t => t?.role === "assistant"))) {
    rows.push({ task, id: "unobserved", order: 1, step: 1, event: "missing" });
  }
  return rows;
}
