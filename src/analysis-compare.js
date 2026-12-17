import { LocalError } from "./local-dataset.js";
import { percentiles, transitionFor } from "./local-metrics.js";
import { loadReport } from "./analysis-report.js";

export function exclude(a, b) {
  if (!a || !b) return "missing_arm";
  if (!a.decision || a.decision !== b.decision) return "different_decision";
  if (!a.suite || a.suite !== b.suite) return "different_suite";
  if (!a.before || !b.before || (a.resetFrom ?? a.before) !== (b.resetFrom ?? b.before)) return "different_start";
  if ([a,b].some(r => r.missingParent || r.verdict === "unavailable")) return "incomplete_evidence";
}

function stats(arm, rows) {
  const cost = rows.filter(r => r.costUsd !== undefined);
  return { arm, latencyMs: percentiles(rows.map(r => r.latencyMs)), priced: cost.length,
    totalUsd: rows.length && rows.length === cost.length ? cost.reduce((sum,r) => sum + r.costUsd, 0) : null };
}

export function compareAnalysis(file, baseline, candidate) {
  if (!baseline || !candidate || baseline === candidate) throw new LocalError("Choose two distinct arms.");
  const report = loadReport(file);
  const groups = new Map(), arms = new Set();
  for (const r of report.rows) {
    if (r.arm !== baseline && r.arm !== candidate) continue;
    arms.add(r.arm);
    if (!groups.has(r.task)) groups.set(r.task, new Map());
    const group = groups.get(r.task);
    if (group.has(r.arm)) throw new LocalError("More than one attempt per task and arm. Select one decision first.");
    group.set(r.arm, r);
  }
  if (arms.size !== 2) throw new LocalError("Both named arms must exist in this report.");
  const pairs = [], skipped = [], before = [], after = [];
  const transitions = { fixes: 0, regressions: 0, persistent: 0, stablePass: 0 };
  for (const [task, group] of groups) {
    const a = group.get(baseline), b = group.get(candidate);
    const reason = exclude(a,b);
    if (reason) {
      skipped.push({ task, reason });
      continue;
    }
    const change = transitionFor(a.verdict === "pass", b.verdict === "pass");
    transitions[change]++;
    pairs.push({ task, baseline: a.id, candidate: b.id, transition: change,
      sameAction: a.action && b.action ? a.action === b.action : null,
      sameStart: a.before === b.before, reset: Boolean(a.resetFrom || b.resetFrom) });
    before.push(a);
    after.push(b);
  }
  const metrics = [stats(baseline,before), stats(candidate,after)];
  const lines = [
    "Paired tasks " + pairs.length + "   Excluded " + skipped.length + "   Unsupported records " + report.unsupported,
    "Fixes " + transitions.fixes + "   Regressions " + transitions.regressions +
      "   Persistent failures " + transitions.persistent + "   Stable passes " + transitions.stablePass,
    "Saved strategies only. Multiple factors may differ. No agent reruns.",
    ...metrics.map(m => m.arm + "   priced " + m.priced + "/" + pairs.length +
      "   total USD " + (m.totalUsd ?? "unknown") + "   latency samples " + m.latencyMs.n +
      "   p50 ms " + (m.latencyMs.p50 ?? "unknown")),
    ...pairs.filter(p => ["fixes","regressions"].includes(p.transition)).map(p =>
      p.task + "   " + p.transition + (p.reset ? "   includes reset" : "") +
      (p.sameAction && p.sameStart ? "   same action and start" : "")),
    ...skipped.map(p => p.task + "   skipped   " + p.reason)
  ];
  const outcome = skipped.length || report.unsupported ? "eval_unavailable" : "ok";
  return { outcome, reason: outcome === "ok" ? null : outcome,
    data: { baseline, candidate, paired: pairs.length, excluded: skipped.length,
      unsupported: report.unsupported, transitions, metrics, pairs, skipped }, message: lines.join("\n") };
}
