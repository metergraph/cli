![MeterGraph CLI](docs/media/banner.png)

# Turn failed agent calls into regression tests

Inspect recorded tool calls, find repeated mistakes and check whether a retry fixed the problem. The sample runs locally without an account, API key or model download.

[![npm](https://img.shields.io/npm/v/metergraph-cli?label=npm)](https://www.npmjs.com/package/metergraph-cli)
[![CI](https://github.com/metergraph/cli/actions/workflows/ci.yml/badge.svg)](https://github.com/metergraph/cli/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/metergraph/cli/blob/main/LICENSE)

## Inspect a failed booking

On macOS or Linux with Node.js 22 or newer, run this in an empty directory.

```sh
npx --yes metergraph-cli@0.5.0 analyze --sample --out booking.json
npx --yes metergraph-cli@0.5.0 analyze show booking.json --task order-17
```

The agent submits a quantity of zero twice. The third call succeeds. Did it book the two items the customer requested?

[Turn the second failure into a regression test](docs/analysis.md#turn-a-finding-into-an-eval) and compare the next call against the expected quantity. Checking the argument alone cannot confirm a reservation. To check the outcome, [run a separate recovery experiment](docs/analysis.md#test-a-recovery-strategy) with a reviewed local runner.

## Compare saved model responses

```sh
npx --yes metergraph-cli@0.5.0 demo
```

![Edited terminal demo showing two baseline passes and one candidate failure on a synthetic order](docs/media/demo.gif)

The customer ordered **5** items. Both baseline runs returned 5. The cheaper candidate returned **6**. All three answers were valid JSON. Only the exact quantity check caught the mistake.

[Static demo](docs/media/poster.png) · [Inspect the synthetic responses](assets/local/support.json) · [Connect a workspace](#quickstart)

### Install

Run `npm install -g metergraph-cli@0.5.0` for the `metergraph` command. The npm package includes ezswap 0.4.0. From a source checkout, use `npm run demo` or replace `metergraph` with `node bin/metergraph.js`.

[Run the full local workflow](docs/local-workflow.md) to join labels, compare model responses, set recall gates and export a multi-label classifier.

### Keep the check in CI

```sh
metergraph demo --out .
metergraph eval run quantity.json --sample --arm floor_a1
metergraph eval run quantity.json --sample --arm t1 --json
```

The last command intentionally exits **21**. Exit **0** means the checks passed. **22** means the evidence is incomplete. Use a new directory for the saved check.

## What changed on the same calls?

| Synthetic workload | Candidate changed | Baseline rerun changed |
|---|---:|---:|
| Order extraction | 9 of 20 | 1 of 20 |
| Ticket classification | 2 of 20 | 3 of 20 |

A change alone cannot tell you which answer is correct. Review a real requirement before writing an eval. These are recorded examples, not a forecast of model quality or savings.

## Three projects to run offline

| Project | Run from this checkout | What to inspect |
|---|---|---|
| [Order extraction](examples/orders/) | `node examples/run.mjs orders` | A candidate that orders one extra unit |
| [Support routing](examples/routing/) | `node examples/run.mjs routing` | Five generation records and a misrouted refund |
| [Billing classifier](examples/billing/) | `node examples/run.mjs billing` | CPU training and standalone Python predictions |

Billing needs Python 3.11+ on macOS or Linux. Each example checks the expected outcome and leaves a temporary directory for inspection.

## Bring your own traces

```sh
metergraph dataset preview observations.jsonl
metergraph dataset build observations.jsonl --rows all --out orders
metergraph eval create orders --field quantity --out checks.json
# Review every selected case and fill the expected values.
metergraph eval run checks.json --dataset orders
```

[Trace export guide](docs/local.md#build-an-eval-from-your-own-traces) · [Compare models](docs/local.md#compare-the-same-cases-across-models) · [Train and export](docs/local.md#train-and-export-a-local-model) · [Serve a response model](docs/local.md#serve-the-exported-response-model) · [Optional LoRA](docs/local.md#optional-cpu-lora-recipe)

Local scoring reads saved answers. Live replay uses the [verified ezswap engine](docs/local.md#record-and-replay), sends inputs to your chosen endpoint and may incur charges. Keep datasets, training outputs and credentials private.

## From a local check to continuous evals

[Review a portable comparison](docs/local.md#take-a-comparison-into-a-workspace) before sharing it. On a compatible workspace, save the summary and publish a separate rule for new captured responses. A positive-integer rule rejects zero but still accepts six. Keep exact customer expectations local.

## Quickstart

**1. Set up the project.** Run this in your project directory. It opens your browser to
sign in and choose a workspace, asks a workspace member to approve an ingest-only key
(on the same page as sign in, where the service supports it),
writes `METERGRAPH_APP_TOKEN` and `METERGRAPH_INGEST_URL` to a private `.env`, and
installs the skill for your coding agent.

```sh
npx --yes metergraph-cli@latest setup --runtime local --client claude
```

Use `--client codex` or `--client cursor` for the other agents.

**2. Run your application once**, instrumented with a Metergraph SDK (see the
[first trace guide](https://www.metergraph.dev/docs/start/first-trace/)). Note the trace
ID or request ID and when the call started and ended.

**3. Prove the trace arrived.** Setup only proves the key works; `verify` checks that this
exact trace is visible in your workspace.

```sh
npx --yes metergraph-cli@latest verify --trace-id TRACE_ID \
  --since 2026-01-08T12:00:00Z --until 2026-01-08T12:00:05Z
```

Then read what Metergraph has recorded:

```sh
npx --yes metergraph-cli@latest usage --days 7      # calls, errors, cost and tokens per route per day
npx --yes metergraph-cli@latest usage --group-by route --today   # most expensive route today (UTC)
npx --yes metergraph-cli@latest traces --limit 20   # one page of trace metadata
```

To install it globally instead, run `npm install -g metergraph-cli@latest`. The command is
`metergraph`. Pin an exact version, such as `metergraph-cli@0.5.0`, when a
script must not change with the `latest` tag. Previews use the `next` tag.

## Command reference

[Requirements](docs/workspace.md#requirements) · [Coding agents](docs/workspace.md#using-it-with-a-coding-agent) · [Commands](docs/workspace.md#commands) · [Exit codes](docs/workspace.md#exit-codes) · [Privacy](docs/workspace.md#security-and-privacy) · [Deployments](docs/workspace.md#deployments)

## Links

- [Documentation](https://www.metergraph.dev/docs/)
- [CLI reference](https://github.com/metergraph/cli/blob/main/docs/reference.md) and [changelog](https://github.com/metergraph/cli/blob/main/CHANGELOG.md)
- [Issues](https://github.com/metergraph/cli/issues)
- [Contributing](https://github.com/metergraph/cli/blob/main/CONTRIBUTING.md) and [releasing](https://github.com/metergraph/cli/blob/main/RELEASING.md)

## License

Apache-2.0. See [LICENSE](https://github.com/metergraph/cli/blob/main/LICENSE).
