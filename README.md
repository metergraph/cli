# metergraph-cli

[![npm](https://img.shields.io/npm/v/metergraph-cli?label=npm)](https://www.npmjs.com/package/metergraph-cli)
[![CI](https://github.com/metergraph/cli/actions/workflows/ci.yml/badge.svg)](https://github.com/metergraph/cli/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/metergraph/cli/blob/main/LICENSE)

Connect a project to [Metergraph](https://www.metergraph.dev/) from the terminal or from
your coding agent. Metergraph learns from your application's LLM traces, benchmarks
models against your real usage and routes each task to the model that clears your
quality bar. This CLI signs a project in, writes its ingest key, installs the Metergraph
skill for Codex, Claude Code or Cursor, proves that a trace arrived, and reads cost,
token and route metadata back. Every command has stable `--json` output and exit codes,
so agents can run it as well as people.

```sh
npx --yes metergraph-cli@latest --help
```

Published on npm as `latest`. See the [changelog](https://github.com/metergraph/cli/blob/main/CHANGELOG.md).

## Try a local eval

From a source checkout on Node 22 or newer, run `npm link` or use
`node bin/metergraph.js` in place of `metergraph`. No account, engine install
or provider key is needed for the example or for checking a saved run.

```sh
metergraph demo --out .
metergraph eval run quantity.json --sample --arm floor_a1
metergraph eval run quantity.json --sample --arm floor_a2
metergraph eval run quantity.json --sample --arm t1 --json
```

The customer asked for five units. Both reruns return five. The cheaper model
returns six, so the last command deliberately exits **21**. A difference by
itself cannot tell you which model was right. The check uses the independent
expectation in `quantity.json`. The demo never overwrites an existing file.

## Build an eval from your own traces

Use a local chat recording or a Langfuse observation export. The steps through
scoring recorded answers need no account, engine, network or provider key.
Use a private working directory. Inputs, responses and reviewed answers can
contain customer data.

```sh
metergraph dataset preview recording/traces.jsonl
metergraph dataset build recording/traces.jsonl --rows all --out orders
metergraph dataset verify orders
metergraph eval create orders --field quantity --out checks.json
```

1. Review source rows before building. Preview shows row numbers, eligibility,
   missing content and possible sensitive data. It never prints prompts. Use
   `--json` for more than 40 rows. The flag heuristic cannot prove data is safe.
   Select specific records with `--rows 1,3,5`. All means all eligible records.
2. Open `orders/validation.jsonl` locally. Match each `id` to the corresponding
   `caseId` in `checks.json`. Read the request and use a trusted reference to
   replace each `"expected": null` with a string, boolean or number. A customer
   who asked for five units should yield `"expected": 5`, even if the recorded
   response says six. No response becomes a label automatically.
3. Run the checks on the original answers. Keep the suite and frozen dataset
   together. Changing a label produces a new suite revision.

```sh
metergraph eval run checks.json --dataset orders
```

Create checks for a different field by changing `--field`. Each check tests
one top-level JSON field. Additional checks may be added to the array. Every
selected case needs at least one reviewed check. Do not tune the checks on
held-out examples. Use `--split heldout` for a separate final suite.

### Compare the same cases across models

For an existing ezswap map with both baseline reruns and a candidate, run

```sh
metergraph eval compare checks.json --dataset orders --input results/run.json --arm t1
metergraph eval run checks.json --dataset orders --input results/run.json --arm t1 --json
```

To generate the map, first follow the engine setup below. Use only the
approved split, check the estimate and destination, then approve provider
spend deliberately. Local estimates with `--no-price-lookup` make no provider
calls. Live replay sends request content to the selected endpoint.

```sh
metergraph replay estimate orders/validation.jsonl --map --models openai/gpt-5-mini --no-price-lookup
metergraph replay map orders/validation.jsonl --models openai/gpt-5-mini --budget 1 --out results
```

Compare requires matching case IDs, baseline model and messages. It counts
baseline disagreements in rule verdicts, failed checks and failed cases.
Average cost and latency use only cases scored on all three arms. Missing
prices stay unknown. Exit 22 signals incomplete coverage, including cases
omitted by replay sampling. Choose an appropriate `--sample` before running
a larger map. These are case-level results, not full-agent task metrics.

### Supported input and privacy

- JSON arrays or JSONL. The chat subset accepts recorded OpenAI-style
  request/response pairs, text-only ezswap replay-trace/v1 files and Langfuse GENERATION observations with model,
  input (prompt string, chat messages or a messages object) and output
  (text, assistant message or structured object). Use a full export.
  Unsupported tool calls, multimodal rows, missing content and known
  truncation markers are excluded. Review normalized settings before replay.
- Limits are 16 MiB per file, 10,000 input records, 1,000 unique cases and
  1,000 checks. Malformed JSON fails the import. Output needs a new directory.
- The v1 manifest records the source digest, record numbers, format, groups,
  split assignment and digest of the normalized chat JSONL. The files use
  ezswap's raw adapter. Transport headers and unrelated metadata are dropped.
  Prompt text, IDs and model responses remain sensitive.
- The first occurrence of each exact sequence of roles and trimmed messages
  is retained. Common trace IDs link groups before duplicates are removed.
  At least three independent groups are required. Groups are sorted by digest,
  with one fifth each (minimum one) for held-out and validation, and the rest
  for training. This is deterministic for the same source and selection.
  Keep related data with consistent trace IDs. Semantic duplicates are not
  detected. Verification checks hashes and partition consistency, not authenticity.

## Train and export a local decision model

Start with a reviewed binary task such as predicting whether a support request
is about billing. The only feature source is the last user message. Never put
the target in that message. Use a private directory and data you have permission
to train on. Weights can memorize information, so review exports before sharing.

```sh
metergraph eval create orders --split all --field billing --out labels.json
# Replace the nulls with true or false after reviewing the cases. Keep unknowns null.
metergraph train classifier --dataset orders --labels labels.json --python "$(command -v python3)" --dry-run
metergraph train classifier --dataset orders --labels labels.json --python "$(command -v python3)" --approve --out run
metergraph export run --out portable
echo '["My invoice is wrong","I cannot sign in"]' | python3 -I -S portable/predict.py
```

Use Python 3.11+ on macOS or Linux. The classifier uses standard-library
logistic regression with 2,048 hashed binary word features (ASCII words and
numbers). The JSON file contains the parameters and feature definition.
The standalone loader needs no packages. Output booleans follow input order.

Use one boolean field across all splits, at least four training examples with
both classes, and at least one reviewed validation and held-out case each.
Nulls are excluded. Duplicate final messages are refused even if earlier
turns differ. Keep related paraphrases in the same source trace. Split checks
cannot detect semantic leakage. The training process gets labels for training
only. It returns predictions for scoring against the other partitions. Compare
against the majority training class, including ties as false. Discard the
model if it does not help. Repeated tuning on held-out results invalidates them.

### Optional CPU LoRA recipe

This trains a supervised **binary decision adapter**, not an unrestricted
response generator. The adapter learns to answer yes or no for the named
field. It uses rank 8 on the last six layers' query and value projections
for three epochs, seed 42. Inference compares the next-token logits of
no and yes. The [base model](https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct)
is SmolLM2-135M-Instruct, Apache-2.0, pinned below. Model files are verified
by digest and loaded offline without remote code. Keep the four files in a
dedicated directory. The base weights are separate from the exported adapter.

From a source checkout or installed package directory, prepare dependencies
once. These downloads use the network. Training does not require a token or
start paid compute.

```sh
python3.12 -m venv .training
.training/bin/python -m pip install -r assets/training/requirements.txt
mkdir base
pin=12fd25f77366fa6b3b4b768ec3050bf629380bac
for file in config.json tokenizer_config.json tokenizer.json model.safetensors; do
  curl -fLsS "https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct/resolve/$pin/$file" -o "base/$file" || exit 1
done
metergraph train lora --dataset orders --labels labels.json --base base --python "$PWD/.training/bin/python" --dry-run
metergraph train lora --dataset orders --labels labels.json --base base --python "$PWD/.training/bin/python" --approve --out tuned
metergraph export tuned --out adapter
echo '["My invoice is wrong"]' | .training/bin/python -I adapter/predict.py base
```

Use the absolute path to a trusted Python interpreter. The dry run loads
the base model for validation and checks the 256-token prompt limit. This
small CPU recipe requires 4 GiB host RAM minimum, up to 200 training cases
and 4,096 characters per message. Actual free memory and runtime vary.
Use Ctrl-C to cancel. A worker timeout after 30 minutes stops the job. Retry
from the original dataset into a new directory. No checkpoint resume.
Exports include a manifest with SHA-256 hashes, aggregate metrics and a
loader. Verify provenance before using a model. Checksums detect corruption,
not malice. The exported adapter requires its pinned base and Python packages.
Neither recipe deploys a model or changes routing.

### Check your own results

Save a file such as `checks.json` with one or more expectations. Use the case
ID from the run and a top-level response field. Review expected values against
your product requirements. Do not automatically accept the recorded response.

```json
{
  "version": 1,
  "checks": [
    { "caseId": "call-0003", "field": "quantity", "expected": 5 }
  ]
}
```

```sh
metergraph eval run checks.json --input results/run.json --arm t1 --json
```

This accepts ezswap `metergraph.replay-run/v1` files up to 16 MiB and up to
1,000 exact string, number or boolean checks. Choose a treatment such as
`t1` or a baseline rerun (`floor_a1` or `floor_a2`). Output includes a SHA-256
suite revision and numbered verdicts. Missing fields fail. Missing cases,
refusals and malformed responses produce unavailable verdicts. If any check is
unavailable the command exits 22, even if another failed. Keep the suite in
version control only after reviewing it for sensitive data.

### Record and replay

Live recording, replay and rendering full reports use the official
[ezswap 0.4.0 executable](https://github.com/metergraph/ezswap/releases/tag/v0.4.0).
Platform-specific preview packages include a private copy. For source builds,
extract the matching archive into a trusted directory and set
`METERGRAPH_EZSWAP` to the absolute executable path. The CLI verifies the
platform digest and never searches PATH or downloads an executable.
Existing ezswap installs and config files are unchanged. This integration
ignores ezswap.yaml. Provide settings explicitly.

```sh
# Source builds only
# export METERGRAPH_EZSWAP="$HOME/bin/ezswap"
metergraph record --out recording --upstream https://api.openai.com
# Point your app at the printed loopback URL. Stop recording with Ctrl-C.
metergraph replay estimate recording/traces.jsonl --map --models openai/gpt-5-mini --no-price-lookup
```

The proxy forwards requests including provider credentials to the chosen upstream.
The default replay endpoint is OpenRouter. Review destination and budget first.
Running a map sends captured content to providers and can cost money. Provide
the relevant provider key in the environment. For scripts, use `--yes` only
after approving that exact run. This example explicitly uses the OpenAI preset.

```sh
metergraph replay map recording/traces.jsonl --endpoint openai --floor-endpoint openai --models gpt-5-mini --budget 1 --out results
metergraph replay report results/run.json --map --html comparison.html
```

Use `replay run` for a single comparison. `--no-price-lookup` disables remote
price lookup. Without it, unknown model names can go to the pricing service.
Keep recordings, reports, engine JSON and HTML private. They can include prompts
and responses. Neither the demo nor the eval command uploads files to a workspace.
Hosted `experiments` remains a separate command.

The bundled synthetic run is from [ezswap's support example](https://github.com/metergraph/ezswap/blob/v0.4.0/demo/map-run.json)
under Apache-2.0.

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
`metergraph`. Pin an exact version, such as `metergraph-cli@0.2.8`, when a
script must not change with the `latest` tag. Previews use the `next` tag.

## Requirements

| | Supported |
| --- | --- |
| Node.js | 22 and 24 |
| Automatic file writes | macOS arm64, using the bundled filesystem helper |
| Other operating systems and architectures | Automatic writes refuse until a verified helper is bundled |
| Runtime dependencies | None |
| Service | Hosted Metergraph, or a self-hosted deployment (see [Deployments](#deployments)) |

Automatic writes use a first-party helper shipped in the npm package. Installation
does not download a helper or invoke a compiler. The CLI verifies its packaged
SHA-256 digest before starting it and refuses filesystem access if it is missing,
altered, or unavailable for the current platform. The helper retains directory
handles for reads, locks, replacement, rollback, and cleanup, so renaming a project
directory cannot redirect writes into a substituted directory.

This candidate includes a macOS arm64 build only. Linux and Windows automatic
writes are unavailable; Windows needs a native handle and ACL backend before it
can be enabled. Platform and runtime validation must pass before a release adds
another binary. Existing read-only commands that do not need the local store
remain available.

Sign in needs a service that offers Metadata-only CLI grants and grant revocation; a
service without them is reported as unsupported, and the CLI never falls back to
broader access. `setup` also needs the deployment's ingest bootstrap API and approval by
a workspace member. Sign in needs a browser on the same machine. From SSH sessions,
cloud development environments and CI, `login` and `setup` exit 6 with a structured
`next_action`: a person creates a coding-agent key with Metadata access on the Keys
page and saves it as the secret `METERGRAPH_AGENT_TOKEN`, and the read commands use it
after verifying the origin, workspace, scope and capabilities. Ingest setup still runs
on a local machine.

## Using it with a coding agent

The CLI is built to be run by Codex, Claude Code and Cursor as well as by people:

- **Skill.** `setup` installs the Metergraph skill, which tells the agent how to set up
  and query Metergraph. To install or update only the skill, with no sign in and no
  network access:

  ```sh
  npx --yes metergraph-cli@latest skill install --client codex
  ```

  Python users can run `pip install metergraph-skills` and
  `metergraph-skills install --client codex` instead
  ([details](https://github.com/metergraph/cli/blob/main/python/metergraph-skills/README.md)).
  Both write the same files and recognise each other's installs.
- **Model-swap skills.** `skills install` adds the workflow skills from
  [metergraph/skills](https://github.com/metergraph/skills): choose a workload, choose
  traces and models, define the eval, run the analysis, read the report and rerun,
  all from the agent. Start with `metergraph-model-swap`. In Claude Desktop, add
  the `metergraph/skills` plugin marketplace instead.

  ```sh
  npx --yes metergraph-cli@latest skills install --client claude
  ```

  `--runtime` defaults to `local`. Pass `--runtime cloud` when the client runs in a
  cloud environment with a checkout of the project.

- **Machine output.** Every command takes `--json` and then prints exactly one JSON
  line on stdout and nothing on stderr. All results share one envelope:
  `schema_version`, `command`, `ok`, `outcome`, `exit_code`, `data` and `error`.
  Failures carry a fixed `error.reason` and, where useful, a `data.next_action` that
  tells the agent what to do next.
- **No hidden prompts.** Live replay can ask for spend approval. Among workspace commands, `setup` asks questions, and only a person at a terminal:
  with stdin and stdout both terminals, no `--json` and no `CI`, it asks for what its
  flags leave out and prints the full command before running it. Otherwise setup never
  reads stdin or asks a question, so an agent or script gets the same flag errors as
  before. `--no-browser`
  prints the sign in URL for a person to open instead of launching a browser. With
  `--json`, a step that needs approval exits within seconds with 18
  `action_required` and `data.next_action` set to
  `{"kind": "open_url", "url": "...", "timeout_seconds": N, "message": "..."}`, so an
  agent can show the URL to the person. A background process waits for the approval
  until `--timeout-ms`; afterwards, run the same command again to continue from the
  saved state
  ([details](https://github.com/metergraph/cli/blob/main/docs/reference.md#approval-from-an-agent)).
- **Access, said by role and permission.** Sign in and setup give the Metadata role,
  which is enough for usage, cost and trace questions. Writing and testing evaluations
  and starting analyses need the Debug role with Allow evaluation writes, Allow
  evaluation previews and Allow analysis starts, which only a workspace owner grants. On
  a local machine, `metergraph login --runtime local --role debug
  --allow-evaluation-writes --allow-evaluation-previews --allow-analysis-starts` asks
  for them in the browser. Otherwise a workspace owner creates a coding-agent key on the
  Keys page by choosing "Debug with all three permissions", or with `bin/agent-key
  create` and the same flags on the customer-local bundle; save it as
  `METERGRAPH_AGENT_TOKEN`, and the same key serves the read commands and an MCP client
  configuration. `--workspace` takes a workspace's slug (on its Settings page) or name.
  `metergraph status --json` reports the role and each permission in `data.access`.
  Clients without a shell connect through the
  [MCP server](https://www.metergraph.dev/docs/guides/mcp-server/) instead.

Suggested `AGENTS.md` or `CLAUDE.md` lines for a project that uses Metergraph:

```md
- Metergraph CLI: `npx --yes metergraph-cli@latest <command> --json`. Check exit codes;
  follow `data.next_action` on failure.
- After changing instrumented code, run the app once and confirm the trace with
  `metergraph verify` before reporting that tracing works.
```

## Commands

| Command | What it does | Network |
| --- | --- | --- |
| `pricing models`, `pricing lookup`, `pricing calculate` (`cost` alias) | Discover models, look up rates and calculate costs through the public API without sign in | Yes |
| `pricing market`, `pricing history` | Current public market board; historical terminal/HTML charts require the local reference adapter ([guide](docs/pricing.md)) | Yes |
| `setup` | Sign in, choose a workspace, write the ingest key to `.env`, record the repository, install the skill | Yes |
| `verify` | Confirm that one exact trace, by trace ID or request ID, reached the workspace | Yes |
| `usage` | Daily calls, errors, cost, tokens and latency per route, or cost grouped by provider, model, route or UTC day with exact filters, rankings and a prior-period comparison; filtered by exact metadata or grouped by one metadata key | Yes |
| `traces` | One page of trace metadata, filtered by route, status or exact metadata, with a cursor for the next page | Yes |
| `routes` | Routes with call counts and evaluation contract status | Yes |
| `status` | Whether the project is signed in, and to which workspace | Yes |
| `context` | Workspace details and retention | Yes |
| `capabilities` | What the workspace makes available to this project | Yes |
| `experiments list`, `estimate`, `start`, `get` | Replay a workload's recent production calls on 1 to 3 other models or settings: price it, start it, poll it and read cost, latency and output statistics per treatment next to production | Yes |
| `tools list`, `tools call` | Any Agent Access tool the credential can use, as an MCP client calls it: classified workloads, readiness, evaluations, analysis runs and reports. A tool that writes, starts work or calls a model provider runs only with `--yes` | Yes |
| `login`, `logout` | Sign a project in or out without the rest of `setup` | Yes |
| `doctor` | Check that a service is reachable, healthy and supported, without credentials | Yes |
| `skill install`, `skill update` | Install or update the Metergraph skill for one agent | No |
| `skills install`, `skills update`, `skills list` | Install, update or list the workflow skills, such as model swap | No |

Run `metergraph` for a grouped command menu and quick-start examples.
`metergraph COMMAND --help` (or `metergraph help COMMAND`) lists that command's options.
For command groups, narrow the help to an action: `metergraph pricing lookup --help`,
`metergraph experiments estimate --help`, or `metergraph help skills list`.
Add `--advanced` to show connection settings and operational details, for example
`metergraph experiments get --help --advanced`. JSON help keeps the full option catalog.

In a local interactive terminal, run `metergraph setup`: the CLI uses the local
runtime and asks whether to install a skill for Codex, Claude Code or Cursor, or
skip it. `metergraph login` also infers the local runtime. Browser approval still
controls workspace access and ingest-key creation. Ctrl+C or end-of-input at the
client choice cancels before setup runs. JSON, redirected streams, CI, SSH and
cloud workspaces never prompt; supply `--runtime local` and `--client CLIENT` or
`--skip-skill` explicitly where setup is supported.

`metergraph help agents` covers local and cloud agent connections;
`metergraph help exit-codes` is the offline scripting reference. Human status
headlines describe the result without internal outcome names or numeric codes.
`--json` retains the stable envelope, including `outcome` and `exit_code`.
Color follows terminal detection and `NO_COLOR`; piped output stays plain.

The
[CLI reference](https://github.com/metergraph/cli/blob/main/docs/reference.md) covers every option, what each command reads and
writes, and full JSON examples.

## Public pricing preview

```sh
metergraph pricing models --limit 10
metergraph pricing lookup --model gpt-5 --provider openai --region global --json
metergraph pricing calculate --model claude-sonnet-5 --provider anthropic \
  --input-tokens 1000 --cache-read-tokens 800 --output-tokens 200
metergraph pricing market --channel openai-api --limit 5
```

These commands use the public Pricing API without an account or workspace.
`cost` is an alias for `calculate`. Inspect status and missing dimensions: an HTTP
success may still be partial or unpriced. The current market board uses discovery
plus bounded lookups; it does not invent historical prices or returns.

The stock-style history visualization is preserved in explicit local reference mode:

```sh
metergraph pricing history --model openai/gpt-5.6-terra --channel openai-api \
  --api reference --url http://127.0.0.1:8765 --format html > history.html
```

See [the pricing guide](docs/pricing.md) for the API contract, input semantics and
local adapter. The public service does not document a history endpoint. This is
an exploratory preview; supplier pricing coverage and storage claims are not
independently verified by these command tests.

## Exit codes

Exit codes are stable. Changing one is a breaking change. Codes 10 to 18 are not in
`0.1.0`, and codes 19 and 20 are not in `0.2.2` or earlier.

| Code | Outcome | Meaning |
| --- | --- | --- |
| 0 | `ok` | Command succeeded. `doctor` does not return this in this release. For `skill`, the file is in place; discovery is still pending. |
| 1 | `internal_error` | Unexpected failure inside the CLI. |
| 2 | `invalid_input` | Unknown command or argument, or an invalid option value. No request was made. |
| 3 | `authentication_required` | Service is reachable, healthy and supported, and requires authentication. No workspace is connected. |
| 4 | `connection_failed` | The origin could not be reached, the connection failed, or the probe timed out. For `verify`, the deadline expired before any valid answer arrived. A trace that is still pending is exit 11, not 4. |
| 5 | `unhealthy` | The service answered but reported that it is not healthy, or answered with a server error. |
| 6 | `unsupported` | The service answered with a response, deployment profile or status this CLI does not support, or the skill client or runtime cannot use project skill files, or sign in cannot run in this environment. Nothing was written. |
| 7 | `redirect_rejected` | The service answered with a redirect. Redirects are never followed. |
| 8 | `conflict` | The skill target is not owned by this CLI, was modified, is unsafe, is locked or needs an explicit update, or the project is bound to a different origin or workspace. Nothing was changed. |
| 9 | `filesystem_error` | Project or credential files could not be read or written. Partial changes were rolled back unless the message says otherwise. |
| 10 | `authorization_failed` | Browser authorization did not finish: it was denied, cancelled, timed out or returned an invalid callback. Nothing was saved. |
| 11 | `verification_failed` | The service issued a grant that does not match the requested origin, workspace, client, resource or Metadata scope. Nothing was saved. For `verify`, the exact trace was not confirmed: for example `trace_not_found_within_bounds` when the service kept answering but the trace was not visible before attempts or the deadline ran out. |
| 12 | `login_required` | No usable sign in for this project: none was saved, it expired, was revoked, lost access or could not be refreshed safely. Run login again. |
| 13 | `revocation_unconfirmed` | Local credentials were removed, but the service did not confirm that the grant was revoked. |
| 14 | `capability_unavailable` | The service does not make this read available to the project's Metadata grant. No data was read. |
| 15 | `permission_denied` | The service refused this read for the signed in grant, for example for a missing scope or permission. |
| 16 | `rate_limited` | The service asked the CLI to slow down. Try again later. Only setup retries, after a short Retry-After, to keep its approval. |
| 17 | `cancelled` | A read command was interrupted before it finished. Read commands never change workspace configuration or telemetry. |
| 18 | `action_required` | A person must act before the command can finish; `data.next_action` says what to do. `login` and `setup` with `--json --no-browser` exit with this as soon as an approval URL exists (`next_action.kind: "open_url"`), while a background process waits for the approval until `--timeout-ms`. After approval, run the same command again to continue. |
| 19 | `refused` | The service refused an experiment for a stated reason, such as its budget, the daily cap, experiments already running or a model it cannot price; `data.refusal` says which. Nothing was started. |
| 20 | `unconfirmed` | An `experiments start` request reached the service but its result was not confirmed (a timeout, a dropped connection, a server error or an answer that does not match the contract), so an experiment may exist and may run. List experiments before starting again; each start creates one. |
| 21 | `eval_failed` | At least one local check failed. |
| 22 | `eval_unavailable` | A check could not be scored. |

## Security and privacy

- **No usage telemetry.** The CLI collects no analytics about how you use it. Local recording and replay can contact providers and the pricing service as described above.
- **Least access.** Sign in grants only the Metadata scope, `agent:metadata`. The CLI
  never requests Debug or Replay access, never falls back to broader access, and the read
  commands never read retained prompts, responses or other content, whichever credential
  they use. Metadata reads call no model provider. A coding-agent key a workspace owner created with
  the Debug role and workflow permissions is accepted, so one key serves an agent;
  the read commands still send only their Metadata requests with it. `experiments start`
  needs Debug access and Allow analysis starts; the service then replays the sampled calls
  on the chosen providers within its own budget. A key with Replay access is refused.
- **Credentials.** The sign in grant is stored per user in `~/.config/metergraph`
  (`AppData\Roaming\Metergraph` on Windows), as owner-only files on Linux and macOS and
  encrypted with DPAPI on Windows. The ingest key goes only into the project's private
  `.env`, which `setup` adds to `.gitignore`. Local replay uses provider environment variables separately from workspace sign in.
- **Workspace setup files:** `.env` (from `setup`), the skill file, and
  secret-free state under `.metergraph/` that is safe to commit. The skill installer
  never replaces a file it did not write and has no force option.
- **Public pricing.** Pricing reads send no credentials and return public catalog data.
  `--format html` emits a standalone document; it does not launch a browser.
- **Network.** Workspace reads use `GET`; experiments estimate and start use `POST`.
  Public pricing lookup/calculation use unauthenticated `POST` with metadata-only
  inputs. Fixed paths, no redirects followed,
  bounded response sizes and fixed timeouts. Mistyped arguments are never echoed, since
  they may hold a secret. `--help`, `--version` and `skill` make no network requests.

The [CLI reference](https://github.com/metergraph/cli/blob/main/docs/reference.md) states what each command does and does not do.
Report vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/metergraph/cli/security/advisories/new),
not in a public issue, and leave real credentials, tokens and customer data out of the
report. See [SECURITY.md](https://github.com/metergraph/cli/blob/main/SECURITY.md).

## Deployments

`--url ORIGIN` selects the service; the default is `https://app.metergraph.dev`. It
accepts a bare `https://` origin, or `http://` on `localhost`, `127.0.0.1` or `[::1]`.
Plain HTTP loopback origins support unauthenticated connection probes and public
pricing only. Credential requests, login and setup fail closed with
`local_docker_transport_required`, including manual browser approval. A host
loopback listener does not prove the identity of the local bundle. Update the
bundle and use its Docker-mediated `bin/agent-key` command for local credentials;
this CLI requires an authenticated HTTPS deployment for credential operations
until it supports the bundle's verified Docker transport.
`setup --deployment` routes to the hosted service (`managed`), the commercial
`customer-local` bundle, customer-owned cloud (`byoc`) or the open source server
(`oss`). The hosted service and released customer-local bundle are the release
targets; `byoc` and `oss` are not yet verified against a live deployment. See
[self-hosting](https://www.metergraph.dev/docs/self-host/local/) and the
[setup reference](https://github.com/metergraph/cli/blob/main/docs/reference.md#setup).

## Links

- [Documentation](https://www.metergraph.dev/docs/)
- [CLI reference](https://github.com/metergraph/cli/blob/main/docs/reference.md) and [changelog](https://github.com/metergraph/cli/blob/main/CHANGELOG.md)
- [Issues](https://github.com/metergraph/cli/issues)
- [Contributing](https://github.com/metergraph/cli/blob/main/CONTRIBUTING.md) and [releasing](https://github.com/metergraph/cli/blob/main/RELEASING.md)

## License

Apache-2.0. See [LICENSE](https://github.com/metergraph/cli/blob/main/LICENSE).

### Checkout-bound sign in

New saved sign-ins belong to the canonical project directory on this machine.
Copying a project binding does not adopt its grant or authorize revocation of
another checkout's grant. Moving a checkout or upgrading a legacy sign-in
requires a fresh browser sign-in. Legacy grants are kept for their original
owner to revoke from the deployment's Keys page; a copied binding cannot remove
them. No credential or absolute project path is stored in the public binding.

### Take a comparison into a workspace

After reviewing labels and replaying the same dataset, run

```sh
metergraph eval handoff checks.json --dataset data --input run.json --out comparison.json --portable
```

Review the file locally. It holds paired and excluded counts, baseline disagreements,
failed cases by arm and rounded cost and latency changes versus the first baseline.
No upload happens. Open the printed link, select the file, sign in or sign up, confirm
the workspace and save. Identical summaries share a snapshot in that workspace.

Omit `--portable` for a snapshot alone. With it, a suite checking one common field
(quantity, label, category, status, score, answer or success) with one JSON type
(number, string or boolean) proposes a separate required-field check. The CLI tests this rule locally and prints its own score separately from the original checks. It does
not transfer expected values or test semantic correctness. Review the proposed
schema before adding it to Evals. Use a verified workload and review the estimate
and content permissions before starting any hosted analysis.


To check values as well as types, add one preset to the handoff command.
Use `--portable --constraint positive-integer` for counts from 1 through
9007199254740991, `unit-interval` for numbers from 0 through 1 inclusive,
`nonempty` for strings with at least one character, or `must-be-true` for
boolean success. A wrong but positive count still passes the first rule.
Always compare the separate rule score to the original exact checks.
