# Local evals, replay and training

[Run a complete local benchmark with keyed labels and multi-label exports](local-workflow.md)

[Back to MeterGraph CLI](../README.md)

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

Use strings for large IDs. Exact checks reject integers outside the JavaScript safe range.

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

### Filter examples before splitting

Use the same optional filters for preview and build. For example, to select
one model in January from a local export, review the preview before building.

```sh
metergraph dataset preview traces.jsonl --model desk --from 2026-01-01 --until 2026-02-01
metergraph dataset build traces.jsonl --model desk --from 2026-01-01 --until 2026-02-01 --rows all --out reviewed
```

Match the model ID exactly. UTC dates include the start and exclude the end.
When filtering by date, records need a timestamp with an explicit time zone.
Preview reports missing or invalid timestamps separately from rows outside
the selected model or date range. Row numbers refer to the original file. The same selection feeds both
classifier and adapter training.

### Compare the same cases across models

The CLI matches case IDs, model and message content. Check generation settings
such as temperature, token limit and response format separately before
interpreting a comparison. A matching case does not prove identical settings.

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
omitted by replay sampling. Choose an appropriate `--per-part` (10 to 200) before running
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

## Train and export a local model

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

### Train and serve short responses

For short extraction tasks, review the captured answers instead of creating
boolean labels. Use the pinned base and dependencies above. Training uses
the complete chat and computes loss only on the assistant answer. Allow up
to 200 training examples, 256 tokens per conversation and 64 generated
tokens including the end token. Exact matches on held-out answers measure
agreement with the examples. Include different phrasings, lengths and
value ranges in your review. A model can match every held-out answer on
one template and still invent identifiers on new inputs. For extraction,
check that returned values actually occur in the source.

```sh
metergraph train response --dataset reviewed --base base --python "$PWD/.training/bin/python" --dry-run
metergraph train response --dataset reviewed --base base --python "$PWD/.training/bin/python" --approve --out run
metergraph export run --out bundle
echo '[[{"role":"system","content":"Extract the order number. Return JSON with key order."},{"role":"user","content":"Shipment for order 420 delayed."}]]' | .training/bin/python -I bundle/predict.py base
```

### Serve the exported response model

Run this on a machine with the local export, pinned base and dependencies.
The command checks the bundle and base files and combines the adapter with
the base weights. Use a new directory with at least 600 MB free. The resulting
Transformers directory includes the tokenizer and chat template. You can copy
it to a separate machine and serve it without the CLI, the original base
directory or a Metergraph connection. Keep the original adapter for rollback.

```sh
.training/bin/python -I bundle/predict.py --merge base merged
```

This command accepts local `train response` exports only. A downloaded
workspace model has its own manifest, base revision and serving instructions.

For a local smoke test, install the serving dependencies once. Start
the server on loopback. It has no authentication in this example.

```sh
.training/bin/python -m pip install fastapi==0.119.1 uvicorn==0.58.0 openai==1.109.1
HF_HUB_OFFLINE=1 .training/bin/transformers serve --force_model ./merged --host 127.0.0.1 --port 18739 --device cpu --dtype float32
```

In another terminal, use the streaming chat API with the same input as
above. The client uses a placeholder key and connects only to localhost.

```python
import json
import re
from openai import OpenAI

request = "Shipment for order 420 delayed."

client = OpenAI(base_url="http://127.0.0.1:18739/v1", api_key="local")
stream = client.chat.completions.create(
    model="./merged", stream=True, max_tokens=64,
    messages=[
        {"role": "system", "content": "Extract the order number. Return JSON with key order."},
        {"role": "user", "content": request},
    ],
)
answer = "".join(chunk.choices[0].delta.content or "" for chunk in stream if chunk.choices)
order = json.loads(answer)["order"]
if str(order) not in re.findall(r"\d+", request):
    raise ValueError("Review this prediction. The order number is absent from the request.")
print(order)
```

Match your training prompts and verify parity before deployment. This
example is for response adapters only. Decision models need the feature
extraction or yes/no scoring in their exported predictor.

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
The official npm release and platform previews include a verified copy. For source builds,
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

### Take a comparison into a workspace

After reviewing labels and replaying the same dataset, run

```sh
metergraph eval handoff checks.json --dataset orders --input run.json --out comparison.json --portable
```

Review the file locally. It holds paired and excluded counts, baseline disagreements,
failed cases by arm and rounded cost and latency changes versus the first baseline.
Creating the file does not upload it. The printed link opens MeterGraph.
If you see only sign-in or no import option, keep the file locally and continue
running checks in CI. On deployments with CLI imports enabled, select the file,
review its contents, confirm the workspace and save. Identical summaries share a snapshot in that workspace.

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
