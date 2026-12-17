# Analyze recorded failures offline

On macOS or Linux with Node.js 22+, start in an empty directory. If you already created `booking.json` from the README, stay in that directory and skip the first sample command.

```sh
npm install --no-save metergraph-cli@0.5.0
export PATH="$PWD/node_modules/.bin:$PATH"
metergraph --version
```

For a source checkout use `node bin/metergraph.js` in place of `metergraph` instead. Reading traces, exporting cases and scoring recorded outputs work offline. Recovery, agent reruns and judging each require separate approval before execution.

## Try a failed booking

```sh
metergraph analyze --sample --out booking.json
metergraph analyze show booking.json --task order-17
```

The sample submits an invalid quantity twice. The third call succeeds. The report identifies the repeated action and the later successful operation. To verify that a customer received the right booking, check the booking system independently.

## Turn a finding into an eval

Start with the sample report above. The order needs two items. Review that requirement before supplying `--expect 2`. Omitting the flag leaves nulls in `suite.json` for you to replace case by case.

```sh
metergraph analyze export booking.json --finding invalid_arguments --attempt call-2 \
  --field quantity --source sample --expect 2 --candidate next --out orders
metergraph eval run orders/suite.json --dataset orders
metergraph eval compare orders/suite.json --dataset orders --candidate orders/candidate.jsonl
```

The first check fails with exit 21 because the recorded quantity was zero. Comparing the next call of the same tool shows one fix. This measures the argument. A booking still needs confirmation from the reservation system.

For your own data replace `sample` with the original file. Its hash and the action must match. Select only a scalar you are comfortable writing to disk. The export contains that value, IDs and evidence references. Keep it private. Retries of a task stay together. Small datasets with fewer than three task groups use validation only. The training commands reject these datasets because later outcomes could reveal the answer.

For execution evidence, omit both `--field` and `--source`. Use `--finding failed --arm baseline --expect true` to check verified failures. An optional `--candidate alternative` requires comparable attempts at the same decision. A selection of failures measures recoveries. Include passing controls separately before making claims about regressions.

## Test a recovery strategy

Inspect [the example runner](../examples/recover-order.mjs) before running it. The npm installation includes it under `node_modules/metergraph-cli/examples/`. From a source checkout use `$PWD/examples/recover-order.mjs` instead. It restores an order, applies a strategy and checks the resulting reservation. Preview the exact command first.

```sh
metergraph analyze recover orders --baseline repeat --candidate recount \
  --effects reserve --max-runs 3 --out experiment \
  -- "$(command -v node)" "$PWD/node_modules/metergraph-cli/examples/recover-order.mjs"
```

After reviewing the plan, repeat it with `--approve DIGEST` before the standalone `--`. Each task gets two fresh baseline processes and one candidate. Inspect `experiment/receipts.json`, then score the evidence and prepare a local portable rule.

```sh
metergraph eval compare orders/suite.json --dataset orders --input experiment/run.json --details
metergraph eval handoff orders/suite.json --dataset orders --input experiment/run.json \
  --portable --constraint positive-integer --out rule.json
```

The portable rule checks positive integers. It accepts other positive quantities too. The exact two-item check stays local. No workspace is updated.

### Upload a reviewed execution check

Use the same order experiment to export a small comparison file for a workspace that supports execution monitors.

```sh
metergraph eval handoff orders/suite.json --dataset orders --input experiment/run.json \
  --monitor --out monitor.json
```

Inspect the file. Open the [Cloud import page](https://app.metergraph.dev/?cli=import-v1&entry=terminal), select the file and check the destination workspace. Save, publish the reviewed execution check, then choose an exact production route and confirm activation. Copy the monitor ID from that card. If your deployment lacks v3 imports, keep the file locally.

The rule checks a verified outcome for `success`. For `slot` and `quantity`, the final choice must also match an independent reference for the current task. A one-off local label cannot establish the expected result for every future customer. The upload contains aggregate counts, relative latency and cost when available, and the rule. The raw dataset, prompts, expected values, test code and model responses stay local.

Report once from your server after verification, using an ingest-only app token. The following example assumes you already have the order lines, the attempted quantities and the result of reading back each reservation. Choose an independent reference before the first attempt. Compute a stable local action key for equivalent calls.

```js
import { reportExecution } from "metergraph-cli/executions";

const event = {
  monitor: process.env.ORDER_MONITOR_ID,
  execution: executionUuid,
  route: "reserve-order",
  environment: "production",
  field: "quantity",
  finishedAt: Date.now(),
  consent: allowMonitoring,
  attempts: attempts.map(a => ({
    action: JSON.stringify(["reserve", a.quantity]),
    actual: a.quantity,
    expected: order.lines.length,
    verified: a.reservationConfirmed
  }))
};
await reportExecution(event, {
  ingestUrl: process.env.METERGRAPH_INGEST_URL,
  token: process.env.METERGRAPH_APP_TOKEN
});
```

Use a fresh UUID per execution. Keep the same event on delivery retry. Send up to 64 attempts in order. Use `verified: null` for missing evidence. For coding, set `field: "success"`, report the test result in `verified` and omit actual and expected. For booking, use `field: "slot"` with the chosen slot, the earliest eligible slot and an independent database check. The helper sends action aliases and boolean results. With consent false it omits all attempts and sends the exclusion metadata only. Skip the call entirely when telemetry is disallowed.

A receipt acknowledgement confirms delivery. Check the monitor for scoring. It ignores wrong routes, older executions, duplicate IDs and pre-activation events. Deliver within one hour of completion. A failed final attempt opens an in-app alert. Three consecutive newer passes clear it. A successful retry can rescue an execution. Retry totals alone do not establish a regression. No external messages are sent.

### Write a runner

Use a trusted absolute executable on macOS or Linux. Give file arguments absolute paths. Never put secrets in arguments, which are visible in the preview. The CLI starts each attempt with a fresh working directory, HOME and TMPDIR, a PATH, and DO_NOT_TRACK. It supplies a single JSON object on stdin with `schema` set to `metergraph.trial/v1`, a unique `trial`, and `task`, `attempt`, `field` and `strategy`. The runner receives no expected label. Select one decision per task.

* Restore the same fixture or checkpoint every time. Run the strategy and verify its result independently. Emit one JSON object on stdout, at most 1 MiB. The example shows the required fields. Echo the trial ID. Use lowercase SHA-256 hex for the initial state, final state, action, verifier version and each failed check ID. Match the original fingerprints when available. For tool calls the action hashes the UTF-8 encoding of `JSON.stringify([name, arguments])`, keeping string arguments intact.
* Report `complete: true` only after verification. An empty `failed` array means success. For a tool argument supply the actual scalar in `value`. For a task outcome the CLI derives success from the failed checks. Report model calls, zero incremental dollar cost and the effects attempted. Latency includes process startup.
* Use disposable systems. A fresh directory does **not** sandbox a process or roll back outside effects. Your runner has your OS permissions. Effects and cost are self-reported. Only run local, zero-cost experiments. The CLI limits starts and time per trial (30 seconds by default). Approval binds the plan, suite, dataset and absolute file arguments. Review indirect dependencies separately.
* A missing receipt, timeout, nonzero cost or undeclared effect stops further runs. Unstable controls, mismatched state or verifier, a baseline that fails to reproduce, and conflicting measurements stay inconclusive. Exit 22 means some evidence is unavailable. Inspect excluded tasks before using paired counts. Exit 17 indicates cancellation. The experiment can finish successfully even if failures persist. Use `eval compare` for the regression check.

### Run a full agent

`metergraph replay rerun --models MODEL --upstream URL --effects reserve --out DIR -- COMMAND ARGS` previews two baseline passes and one per model. The agent must use the engine's `EZSWAP_BASE_URL`. Put CLI flags before `--`. Use a disposable environment. Each pass can make real calls with uncapped cost. The effects list selects actions for comparison and confers no tool restrictions. Review the preview before adding `--approve DIGEST`.

`metergraph replay judge DIR/rerun.json` separately previews the judge provider, transfer and cost estimate. Approval sends eligible requests and replies through the AI Gateway using `AI_GATEWAY_API_KEY` and can rewrite local results. Answer similarity and matching tool calls cannot establish task success. Use independent evidence for that.

## Read your own traces

```sh
metergraph analyze traces.jsonl --out findings.json
metergraph analyze show findings.json --task order-17 --json
```

Use a task ID shown in your summary. The JSON response includes every task under `data.rows`. Inputs may be a JSON array or one object per nonblank line, up to 16 MiB. Record numbers and steps start at 1. Reordering input changes record numbers. Keep the original file with the report.

* **Chat tool transcripts.** Supply one complete Chat Completions message history per task. Each call needs a unique ID. Results join by `tool_call_id`, including responses returned in a different order. An explicit boolean `ok` in tool output indicates the operation result. The codes `invalid_arguments` and `timeout` distinguish rejected operations from ambiguous timeouts. Ordinary prose is unverified.
* **Recorder output.** For Chat Completions requests made through `metergraph record`, send an opaque `X-Ezswap-Trace` header per task. The analyzer keeps the longest compatible tool history for that trace and replaces the trace ID with a hash. Divergent histories need separate complete transcripts. Without a trace ID, records count separately and may overlap. A tool result is visible to the recorder only if the app sends it back in a subsequent request. A final model call can surface the last result.
* **Replay exports.** The analyzer also accepts `metergraph.replay-trace/v1` snapshots with request messages and standard tool call fields. Text-only calls and missing tool replies cannot prove successful execution. The replay dataset importer retains its own stricter eligibility checks.
* **Runner attempts.** Use the versioned contract below for test, state and recovery comparisons. Tool success alone cannot certify that a task passed.

A complete example transcript fits on one line.

```json
{"task":"order-17","messages":[{"role":"assistant","tool_calls":[{"id":"a","function":{"name":"reserve","arguments":"{}"}}]},{"role":"tool","tool_call_id":"a","content":"{\"ok\":false,\"error\":{\"code\":\"invalid_arguments\"}}"}]}
```

## Compare recorded alternatives

Identify the decision point before choosing a recovery strategy. Use the same task, decision ID, starting state and suite for both arms. Provide one attempt per task and arm. If a strategy explicitly resets state, put the decision's original state hash in `resetFrom` and the actual post-reset starting hash in `before`. The CLI reports the whole strategy change. It cannot isolate the effect of a model change when the tool or starting state also changed.

```sh
metergraph analyze attempts.jsonl --out findings.json
metergraph analyze compare findings.json --baseline continue --candidate reset --json
```

The comparison is descriptive. Fixes, regressions, persistent failures and stable passes use paired tasks. Excluded tasks include missing arms, incomparable controls and incomplete evidence. An arm missing entirely or duplicate attempts in an arm make the request invalid. Missing prices remain unknown. Latency percentiles cover only observations with latency.

### Runner contract

Emit one `metergraph.attempt/v1` object per attempt. Use opaque task and attempt IDs. This example shows an action rejected by an editor before tests.

```json
{"schema":"metergraph.attempt/v1","task":"case-7","id":"try-2","order":2,"parent":"try-1","event":"rejected","reason":"range"}
```

| Field | Meaning |
| --- | --- |
| `task`, `id`, `order` | Required. Unique attempt ID and positive integer order within the task. Order may differ from file order. |
| `parent` | Earlier attempt whose state or action is relevant. The report identifies missing parents. |
| `event` | Required. One of `applied`, `rejected`, `completed`, `error`, `timeout`, `missing`, `unknown`. Use `applied` for a change with a test receipt. |
| `reason`, `editor` | Prefer an explicit rejection code, such as `syntax`, `range`, `match`, `noop` or `invalid_arguments`. The optional editor diagnostic supports a small set of line editor and Python parser messages. |
| `before`, `after`, `action`, `operation` | SHA-256 hashes of relevant state, exact action and operation name. Use consistent canonical bytes across arms. A repeated action can be intentional. |
| `decision`, `arm`, `suite`, `resetFrom` | Comparison context. The suite hash must bind the tests, controls and success criteria. Supply a stable decision ID and include the state hashes. |
| `receipt` | A fresh execution receipt as defined below. The analyzer ignores results on rejected edits. |
| `costUsd`, `latencyMs` | Optional nonnegative numbers. Use the same measurement boundary across arms. |

Use 64 lowercase hexadecimal characters for hashes. IDs and arm names start with a letter or digit, followed by up to 95 letters, digits, underscores, periods, colons or hyphens. Never put private content in those identifiers.

A test receipt requires a unique `run` hash, `state` equal to the tested `after` hash, and the same `suite` hash as the attempt. Supply `complete: true`, `original` and `failed` as arrays of unique test ID hashes from the baseline and observed run. Supply `countsMatch: true` only when the expected pass and skip totals are restored. Use a `diagnostic` instead of results on an abort. Duplicate, stale or incomplete receipts cannot earn a pass. The runner is responsible for truthful evidence and stable controls.

The following small generator produces a matched synthetic comparison using Node.js.

```sh
node --input-type=module > attempts.jsonl <<'JS'
import { createHash } from "node:crypto"
const hash = text => createHash("sha256").update(text).digest("hex")
for (const [index, arm] of ["continue", "reset"].entries()) {
  const suite = hash("booking checks v1")
  const after = hash("state after " + arm)
  const test = hash("one reservation")
  console.log(JSON.stringify({
    schema: "metergraph.attempt/v1", task: "order-17", id: arm, order: index + 1,
    decision: "after-conflict", arm, event: "applied", suite, after,
    before: index ? hash("clean state") : hash("conflict"),
    resetFrom: index ? hash("conflict") : undefined,
    receipt: { run: hash("run " + arm), state: after, suite, complete: true,
      original: [test], failed: index ? [] : [test], countsMatch: index === 1 }
  }))
}
JS
metergraph analyze attempts.jsonl --out comparison.json
metergraph analyze compare comparison.json --baseline continue --candidate reset
```

## Privacy and exit codes

Local reports retain opaque IDs, source positions, outcome categories, counts, optional metrics and fingerprints. They omit raw messages, arguments, test content and source code. Hashes can still be identifying. Use a private directory and a new file for each report. The checksum detects accidental changes, and does not authenticate the source.

A readable report exits 0 even if attempts failed. Invalid input exits 2. A comparison with missing evidence exits 22 and reports the excluded tasks. Use an explicit eval gate to enforce pass criteria in CI.
