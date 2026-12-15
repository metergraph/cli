import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// From metergraph/ezswap v0.4.0 demo/map-run.json (Apache-2.0).
const sample = new URL("../assets/local/support.json", import.meta.url);
// The customer's request specifies five units independently of any output.
const example = { version: 1, checks: [{ caseId: "call-0003", field: "quantity", expected: 5 }] };
const limit = 16 * 1024 * 1024;

function read(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const count = readSync(fd, bytes, n, bytes.length - n);
      if (!count) break;
      n += count;
    }
    if (n !== stat.size) throw Error();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, n)));
  } finally {
    closeSync(fd);
  }
}

function checkSuite(suite) {
  if (suite.version !== 1 || !Array.isArray(suite.checks) || !suite.checks.length ||
      suite.checks.length > 1000 || Object.keys(suite).length !== 2) throw Error();
  for (const check of suite.checks) {
    const { caseId, field, expected } = check;
    if (Object.keys(check).length !== 3 || typeof caseId !== "string" || !caseId ||
        typeof field !== "string" || !field ||
        !(typeof expected === "string" || typeof expected === "boolean" || Number.isFinite(expected))) throw Error();
  }
  return createHash("sha256").update(JSON.stringify(suite)).digest("hex");
}

function evaluate(run, suite, arm) {
  const revision = checkSuite(suite);
  if (run.schema !== "metergraph.replay-run/v1" || !Array.isArray(run.replays)) throw Error();
  const rows = new Map();
  for (const row of run.replays) {
    if (row.arm !== arm) continue;
    if (rows.has(row.caseId)) throw Error();
    rows.set(row.caseId, row);
  }
  const checks = suite.checks.map(({ caseId, field, expected }, index) => {
    const row = rows.get(caseId);
    let verdict = "unavailable";
    if (row?.status === "ok" && !row.refusal && typeof row.output === "string") {
      try {
        const obj = JSON.parse(row.output);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          verdict = Object.hasOwn(obj, field) && obj[field] === expected ? "pass" : "fail";
        }
      } catch { /* malformed model output cannot establish a pass */ }
    }
    return { check: index + 1, verdict };
  });
  return { revision, arm, checks };
}

export function localEval({ command, args }) {
  try {
    if (command === "demo") {
      if (args.length && (args.length !== 2 || args[0] !== "--out")) throw Error();
      const run = read(sample);
      const results = ["floor_a1", "floor_a2", "t1"].map(arm => evaluate(run, example, arm));
      if (args.length) {
        // One exclusive file. Never overwrite a developer's edited expectations.
        try {
          writeFileSync(join(args[1], "quantity.json"), JSON.stringify(example, null, 2) + "\n",
            { mode: 0o600, flag: "wx" });
        } catch {
          return { outcome: "filesystem_error", reason: "cannot_create_suite",
            message: "Choose an existing writable directory without quantity.json." };
        }
      }
      return { outcome: "ok", data: { synthetic: true, results, saved: !!args.length },
        message: ["Support desk   ·   Offline example", "",
          "The customer requested 5 units. Both reruns returned 5. The candidate returned 6.",
          "Order extraction changed on 9/20 calls, versus 1/20 on rerun.",
          "Ticket classification changed on 2/20 calls, versus 3/20 on rerun.",
          "", ...results.map(r => r.arm.padEnd(12) + r.checks[0].verdict.toUpperCase()), "",
          args.length ? "Saved quantity.json. Run from that directory:" : "Save the editable check: metergraph demo --out .",
          "  metergraph eval run quantity.json --sample --arm floor_a1",
          "  metergraph eval run quantity.json --sample --arm t1"].join("\n") };
    }
    const [action, file, ...flags] = args;
    if (action !== "run" || !file || file.startsWith("-")) throw Error();
    let input, arm;
    while (flags.length) {
      const key = flags.shift();
      if (key === "--sample" && !input) input = sample;
      else if (key === "--input" && !input && flags.length) input = flags.shift();
      else if (key === "--arm" && arm === undefined && flags.length) arm = flags.shift();
      else throw Error();
    }
    if (!input || typeof arm !== "string" || !/^(?:t[1-9]\d*|floor_a[12])$/.test(arm)) throw Error();
    const data = evaluate(read(input), read(file), arm);
    const outcome = data.checks.some(c => c.verdict === "unavailable") ? "eval_unavailable"
      : data.checks.some(c => c.verdict === "fail") ? "eval_failed" : "ok";
    return { outcome, reason: outcome === "ok" ? null : outcome, data,
      message: ["Suite " + data.revision.slice(0, 12) + "   " + arm,
        ...data.checks.map(c => "Check " + c.check + "   " + c.verdict.toUpperCase())].join("\n") };
  } catch {
    return { outcome: "invalid_input", reason: "invalid_local_input",
      message: "Check the arguments, suite and replay file. Run metergraph " + command + " --help." };
  }
}
