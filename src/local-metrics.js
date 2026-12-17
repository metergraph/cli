export function transitionFor(before, after) {
  return before ? (after ? "stablePass" : "regressions") : (after ? "fixes" : "persistent");
}

export function percentiles(values) {
  const a = values.filter(v => Number.isFinite(v) && v >= 0).sort((x,y) => x-y);
  const mid = Math.floor(a.length / 2);
  return { n: a.length, p50: !a.length ? null : a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2,
    p95: a[Math.ceil(a.length * .95) - 1] ?? null };
}

export function binary(pairs) {
  let tp = 0, tn = 0, fp = 0, fn = 0, invalid = 0, unavailable = 0, support = 0;
  for (const [expected,actual,missing] of pairs) {
    if (missing) { unavailable++; continue; }
    if (expected) support++;
    if (typeof actual !== "boolean") invalid++;
    else if (expected) actual ? tp++ : fn++;
    else actual ? fp++ : tn++;
  }
  return { tp, tn, fp, fn, invalid, unavailable, support, missed: support - tp,
    precision: tp + fp ? tp / (tp + fp) : null, recall: support ? tp / support : null,
    zeroPositives: tp + fp === 0 };
}

export function describeBinary(m) {
  const rate = v => v === null ? "undefined" : (v*100).toFixed(1) + "%";
  return "TP " + m.tp + " TN " + m.tn + " FP " + m.fp + " FN " + m.fn +
    "   recall " + m.tp + "/" + m.support + " (" + rate(m.recall) + ")   precision " + rate(m.precision) +
    "   invalid " + m.invalid + " unavailable " + m.unavailable + (m.zeroPositives ? "   WARNING no positive predictions" : "");
}

export function summarize(suite, checks, details, include = () => true) {
  const byField = new Map(), cases = new Map();
  suite.checks.forEach(({caseId,field,expected},i) => {
    // Gate names come from the suite even if every response is missing.
    if (typeof expected === "boolean" && !byField.has(field)) byField.set(field, []);
    if (!include(caseId)) return;
    const c = checks[i];
    if (!cases.has(caseId)) cases.set(caseId, "pass");
    if (c.verdict === "unavailable" || c.verdict === "fail" && cases.get(caseId) === "pass") cases.set(caseId,c.verdict);
    if (typeof expected !== "boolean") return;
    byField.get(field).push([expected,c.actual,c.verdict === "unavailable"]);
  });
  const counts = { pass:0, fail:0, unavailable:0 };
  for (const v of cases.values()) counts[v]++;
  const fields = Array.from(byField, ([name,pairs],i) => ({
    field: details ? name : "field-" + (i+1), ...binary(pairs)
  }));
  return { cases: counts, fields };
}

export function summaryLines({cases, fields}) {
  return ["Exact cases " + cases.pass + "/" + (cases.pass+cases.fail+cases.unavailable) +
    "   unavailable " + cases.unavailable, ...fields.map(m => JSON.stringify(m.field) + "   " + describeBinary(m))];
}
