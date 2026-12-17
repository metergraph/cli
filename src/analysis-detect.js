// Observations only. Never infer success from the existence of a tool reply.
const hash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const testIds = ids => Array.isArray(ids) && ids.every(hash) && new Set(ids).size === ids.length;

function rejection(editor) {
  if (typeof editor !== "string") return "rejected";
  if (/^No change\./.test(editor)) return "noop";
  if (/^Invalid inclusive line range/.test(editor)) return "range";
  if (/^\d+ matches$/.test(editor)) return "match";
  if (/\([^()\n]+\.py, line \d+\) at line /.test(editor)) return "syntax";
  return "rejected";
}

function classify(row, receipt, editor, runs) {
  const { findings, event } = row;
  row.verdict = "unavailable";
  if (event === "rejected") {
    row.stage = "not_run";
    if (receipt) findings.push("prior_result_ignored");
    if (row.callStep === undefined && row.before && row.before === row.after) row.verdict = "fail";
    return row.reason ?? rejection(editor);
  }
  if (event === "completed") {
    row.stage = "tool_completed";
    return "tool_ok";
  }
  if (event === "timeout" || event === "error") {
    row.stage = "aborted";
    return event === "timeout" ? "timeout" : row.reason ?? "tool_error";
  }
  row.stage = "unverified";
  if (event !== "applied") return event === "missing" ? "missing_result" : "unknown";
  if (!receipt) return "missing_result";
  if (!hash(receipt.run) || runs.get(receipt.run) !== 1 || !row.after || !row.suite ||
      receipt.state !== row.after || receipt.suite !== row.suite) return "unverified_receipt";
  row.run = receipt.run;
  if (typeof receipt.diagnostic === "string" && receipt.diagnostic) {
    row.stage = "aborted";
    if (/timed out after/.test(receipt.diagnostic)) return "timeout";
    if (/\bin <module>/.test(receipt.diagnostic) && /\b(NameError|ImportError|ModuleNotFoundError):/.test(receipt.diagnostic)) return "import";
    return "runner_error";
  }
  if (receipt.complete !== true || !testIds(receipt.original) || !testIds(receipt.failed)) return "incomplete_tests";
  const original = new Set(receipt.original);
  const added = receipt.failed.filter(id => !original.has(id)).length;
  const left = receipt.failed.length - added;
  row.tests = { remaining: left, resolved: original.size - left, added };
  row.stage = "completed";
  if (added) findings.push("new_failing_tests");
  if (left) findings.push("still_failing");
  if (left || added) {
    row.verdict = "fail";
    return left ? "red" : "regression";
  }
  if (receipt.countsMatch !== true) return "unconfirmed_counts";
  row.verdict = "pass";
  return "pass";
}

export function detect(rows) {
  const runs = new Map(), parents = new Map(), failedTools = new Map();
  for (const r of rows) {
    const key = r.evidence?.receipt?.run;
    if (r.event === "applied" && hash(key)) runs.set(key, (runs.get(key) ?? 0) + 1);
  }
  for (const r of rows) {
    const { receipt, editor } = r.evidence ?? {};
    delete r.evidence;
    r.findings = [];
    r.outcome = classify(r, receipt, editor, runs);
    if (!["tool_ok", "pass", "red", "regression"].includes(r.outcome)) r.findings.push(r.outcome);
    if (r.missingParent) r.findings.push("missing_parent");
    if (r.before && r.before === r.after) r.findings.push("unchanged_state");
    const parent = r.parent && parents.get(r.task + "/" + r.parent);
    if (parent && r.action && r.action === parent.action) {
      r.findings.push("repeated_action");
      if (r.before && r.before === parent.before) r.findings.push("repeated_same_start");
    }
    parents.set(r.task + "/" + r.id, r);
    if (r.operation) {
      const key = r.task + "/" + r.operation;
      if (["error", "rejected", "timeout"].includes(r.event)) failedTools.set(key, r);
      const prior = failedTools.get(key);
      if (r.event === "completed" && prior &&
          (prior.record !== r.record || prior.step < r.callStep)) {
        r.afterFailure = prior.id;
        r.findings.push("same_tool_later_succeeded");
        failedTools.delete(key);
      }
    }
  }
  return rows;
}
