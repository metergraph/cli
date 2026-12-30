import { binary, describeBinary } from "./local-metrics.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, lstatSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDataset, LocalError, options } from "./local-dataset.js";
import { read, save, limit } from "./local-files.js";

const scripts = fileURLToPath(new URL("../assets/training/", import.meta.url));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const adapterFiles = ["adapter_config.json", "adapter_model.safetensors"];
const files = { response: adapterFiles, multilabel: ["models.json"], classifier: ["model.json"], lora: adapterFiles };
const fail = message => { throw new LocalError(message); };

function examples(dir, labels, target) {
  const { rows, manifest, revision } = loadDataset(dir);
  if (manifest.purpose === "failure-eval") fail("Failure reports are evaluation-only. Train on reviewed pre-action examples.");
  const suite = read(labels);
  if (target && Array.isArray(suite.checks)) suite.checks = suite.checks.filter(c => c.field === target);
  if (suite.version !== 2 || suite.dataset !== revision || suite.split !== "all" ||
      !Array.isArray(suite.checks) || suite.checks.length !== rows.length) {
    fail("Create one check per case with eval create DIR --split all. Verify the dataset revision.");
  }
  const field = suite.checks[0].field;
  if (typeof field !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(field)) fail("Use a public boolean field name.");
  const keys = new Map();
  for (const check of suite.checks) {
    if (keys.has(check.caseId) || check.field !== field ||
        !(check.expected === null || typeof check.expected === "boolean")) fail("Use one boolean field. Leave unknown labels null.");
    keys.set(check.caseId, check.expected);
  }
  const split = { train: [], validation: [], heldout: [] };
  const seen = new Map();
  let excluded = 0;
  for (const [i, row] of rows.entries()) {
    if (!keys.has(row.id)) fail("Missing case label.");
    const value = keys.get(row.id);
    if (value === null) { excluded++; continue; }
    const text = row.request.messages.findLast(m => m.role === "user").content.trim();
    const part = manifest.rows[i].split;
    // The predictor sees only this text. Different system prompts must never
    // put the very same training input into a test partition.
    const normalized = text.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(normalized)) fail("Duplicate final user input. Select one occurrence and rebuild the dataset.");
    seen.set(normalized, part);
    if (text.length > 4096) fail("Limit each final user message to 4096 characters.");
    split[part].push([text, value]);
  }
  if (split.train.length < 4 || new Set(split.train.map(x => x[1])).size !== 2 ||
      !split.validation.length || !split.heldout.length) {
    fail("Need at least four reviewed training rows covering both classes and reviewed validation and held-out cases.");
  }
  return { field, split, excluded, revision, labels: sha(JSON.stringify(suite)) };
}

function responses(dir) {
  const { rows, manifest, revision } = loadDataset(dir);
  if (manifest.purpose === "failure-eval") fail("Failure reports are evaluation-only.");
  const split = { train: [], validation: [], heldout: [] };
  for (const [i, row] of rows.entries()) {
    const messages = row.request.messages;
    const answer = row.response?.choices?.[0]?.message?.content;
    if (messages?.at(-1)?.role !== "user" || typeof answer !== "string" || !answer.trim()) {
      fail("Each conversation needs a final user request and a text answer.");
    }
    split[manifest.rows[i].split].push([messages, answer]);
  }
  if (split.train.length < 4 || !split.validation.length || !split.heldout.length) {
    fail("Include four training examples and both evaluation splits.");
  }
  return { split, excluded: 0, revision };
}

function fit(python, payload, cache) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(python, ["-I", "-B", join(scripts, "train.py")], {
      env: { HF_HOME: cache, HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
        TOKENIZERS_PARALLELISM: "false", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      stdio: ["pipe", "pipe", "ignore"], timeout: 1800000,
    });
    let result = "";
    const stop = () => child.kill("SIGTERM");
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
    child.stdout.setEncoding("utf8").on("data", chunk => { result += chunk; });
    child.on("error", () => reject(new LocalError("Choose a working Python interpreter with --python /absolute/path.")));
    child.once("close", (code, signal) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      try {
        if (code !== 0) throw Error();
        resolveResult(JSON.parse(result));
      } catch {
        reject(new LocalError(signal ? "Training interrupted. No result saved. Retry from the original dataset." :
          "Worker failed. Check the Python runtime, dependency versions, pinned base files and 256-token limit."));
      }
    });
  });
}

function member(dir, name) {
  const path = join(dir, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > limit) fail("Invalid model file.");
  return readFileSync(path);
}

function writeBundle(out, meta, contents) {
  const hashes = Object.fromEntries(Object.entries(contents).map(([name, bytes]) => [name, sha(bytes)]));
  mkdirSync(out, { mode: 0o700 });
  for (const [name, bytes] of Object.entries(contents)) save(join(out, name), bytes);
  save(join(out, "manifest.json"), JSON.stringify({ ...meta, sha256: hashes }, null, 2) + "\n");
}

function exportModel(dir, out) {
  const meta = read(join(dir, "manifest.json"));
  if (meta.format !== "local-model/v1" || typeof meta.kind !== "string" || !Object.hasOwn(files, meta.kind)) fail("Unsupported training result.");
  const contents = {};
  for (const name of files[meta.kind]) {
    const bytes = member(dir, name);
    if (sha(bytes) !== meta.sha256[name]) fail("Model checksum mismatch. Export from an unchanged training result.");
    contents[name] = bytes;
  }
  contents["predict.py"] = member(scripts, "predict.py");
  const adapter = meta.kind === "lora" || meta.kind === "response";
  if (adapter) contents["requirements.txt"] = member(scripts, "requirements.txt");
  contents["LICENSE"] = readFileSync(new URL("../LICENSE", import.meta.url));
  const cmd = adapter ? "python -I predict.py /path/to/pinned/base" : "python3 -I -S predict.py";
  contents["README.md"] = meta.kind === "response" ?
    "# Short responses\n\nInstall requirements.txt. Use the pinned base in manifest.json separately. From this directory pipe a JSON array of complete chat message arrays into " + cmd +
    ". Returns one string per request, up to 64 generated tokens. To prepare a standalone Transformers model, run python -I predict.py --merge /path/to/pinned/base NEW_DIRECTORY. Serve the new directory with a chat server using the saved tokenizer and template. Verify outputs before routing traffic.\n" :
    meta.kind === "multilabel" ?
    "# Local multi-label classifier\n\nPipe a JSON array of strings to python3 -I -S predict.py for one boolean object per input. Use --traces with chat JSONL to emit candidate records. Keep those records private.\n" :
    "# Local binary classifier\n\nTarget field: " + meta.field +
    "\n\nFrom this directory pipe a JSON array of final user messages into " + cmd +
    ". Output is an array of booleans in input order. Review the manifest and model before deployment.\n" +
    (meta.kind === "lora" ? "Install requirements.txt separately. This PEFT adapter requires the exact base named in manifest.json. Only yes/no next-token logits are compared. Base weights are not bundled.\n" : "");
  writeBundle(out, meta, contents);
  return { outcome: "ok", data: { kind: meta.kind, files: Object.keys(contents) },
    message: "Exported " + meta.kind + ". From the export directory, pipe a JSON array of " + (meta.kind === "response" ? "chat conversations" : "strings") + " into " + cmd };
}

async function trainMany(opts, dry) {
  const suite = read(opts["--labels"]);
  const fields = [...new Set(suite.checks.map(c => c.field))];
  if (!fields.length || fields.length > 32 || suite.checks.length > 1000) fail("Use up to 32 fields and 1000 total checks.");
  const models = new Map(), reports = [], lines = [];
  const temp = mkdtempSync(join(tmpdir(),"local-bundle-"));
  try {
    for (const field of fields) {
      if (typeof field !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(field)) fail("Review the boolean field names.");
      const out = join(temp,String(reports.length));
      const args = ["--dataset",opts["--dataset"],"--labels",opts["--labels"],"--field",field,
        "--python",opts["--python"] ?? "/usr/bin/python3",...(dry ? ["--dry-run"] : ["--approve","--out",out])];
      const r = await train("classifier",args);
      reports.push(r.data);
      if (!dry) models.set(field, read(join(out,"model.json")));
      lines.push(field + "   " + r.message.split("\nExport with")[0]);
    }
    const meta = {format:"local-model/v1",kind:"multilabel",fields,reports,
      datasetRevision:reports[0].datasetRevision,labels:sha(JSON.stringify(suite))};
    if (!dry) writeBundle(opts["--out"], meta, {"models.json":JSON.stringify(Object.fromEntries(models))});
    return {outcome:"ok",data:{...meta,dryRun:dry},message:lines.join("\n")};
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
}

async function train(kind, flags) {
  if (!["classifier","lora","response"].includes(kind)) fail("Choose classifier, lora or response.");
  const switches = flags.filter(x => ["--approve", "--dry-run"].includes(x));
  if (switches.length !== 1) fail("Choose --dry-run to inspect or --approve to confirm rights to train on this dataset locally.");
  const dry = switches[0] === "--dry-run";
  const multi = flags.includes("--multi");
  if (multi) flags.splice(flags.indexOf("--multi"),1);
  const opts = options(flags.filter(x => x !== switches[0]), ["--dataset", "--labels", "--python", "--out", "--base", "--field"]);
  const python = opts["--python"] ?? "/usr/bin/python3";
  const response = kind === "response";
  if (response && (opts["--labels"] || opts["--field"] || multi)) fail("Response training uses the reviewed answers in the dataset.");
  if (!response && !opts["--labels"]) fail("Specify --labels FILE with reviewed booleans.");
  if (!isAbsolute(python) || !opts["--dataset"] || (!dry && !opts["--out"])) {
    fail("Specify --dataset DIR, an absolute Python path and --out NEW_DIR for training.");
  }
  if (!dry && existsSync(opts["--out"])) fail("Training output already exists. Choose a new directory.");
  if (multi) {
    if (kind !== "classifier" || opts["--field"] || opts["--base"]) fail("Use --multi with classifier only, without --field or --base.");
    return trainMany(opts,dry);
  }
  const { field, split, excluded, revision, labels } = response ? responses(opts["--dataset"]) : examples(opts["--dataset"], opts["--labels"],opts["--field"]);
  if (kind !== "classifier" && (!opts["--base"] || totalmem() < 4 * 1024 ** 3 || split.train.length > 200)) {
    fail("LoRA requires --base DIR, at least 4 GiB of host RAM and at most 200 training examples.");
  }
  if (kind === "classifier" && split.train.some(([text]) => !/[a-z0-9]/i.test(text))) {
    fail("The classifier requires ASCII words or numbers in training messages.");
  }
  const test = [...split.validation, ...split.heldout];
  const cache = mkdtempSync(join(tmpdir(), "local-fit-"));
  try {
    const result = await fit(python, { kind, field, train: split.train, test: test.map(r => r[0]),
      base: opts["--base"] ? resolve(opts["--base"]) : null, out: dry ? null : cache }, cache);
    const { predictions, ...details } = result;
    const counts = Object.fromEntries(Object.entries(split).map(([k,v]) => [k,v.length]));
    const meta = { format: "local-model/v1", kind, field, counts, excluded, datasetRevision: revision, labels, ...details };
    const lines = ["CPU " + kind + "   No provider fees" + (response ? "" : "   Unknown labels excluded: " + excluded),
      "Train " + counts.train + "   Validation " + counts.validation + "   Held out " + counts.heldout];
    if (dry) return { outcome: "ok", data: { ...meta, dryRun: true, device: "cpu", providerCostUsd: 0, requiresApproval: true }, message: lines.join("\n") + "\nNo training performed." };
    if (predictions.length !== test.length || predictions.some(p => typeof p !== (response ? "string" : "boolean"))) {
      fail("Invalid trainer response.");
    }
    const majority = !response && split.train.filter(r => r[1]).length > split.train.length / 2;
    let offset = 0;
    meta.evaluation = {};
    for (const group of ["validation", "heldout"]) {
      const rows = split[group];
      const pairs = rows.map((r,i) => [r[1], predictions[offset+i]]);
      offset += rows.length;
      const correct = pairs.filter(([expected, actual]) => expected === actual).length;
      if (response) {
        meta.evaluation[group] = { exactMatches: correct, total: rows.length };
        lines.push(group + " exact matches " + correct + "/" + rows.length);
        continue;
      }
      const baseline = rows.filter(r => r[1] === majority).length;
      const metrics = binary(pairs);
      meta.evaluation[group] = { correct, baseline, total: rows.length, beatsBaseline: correct > baseline, ...metrics };
      lines.push(group + " " + correct + "/" + rows.length + "   majority " + baseline + "/" + rows.length +
        (correct <= baseline ? "   No improvement" : ""),describeBinary(metrics));
    }
    writeBundle(opts["--out"], meta, Object.fromEntries(files[kind].map(name => [name, member(cache, name)])));
    return { outcome: "ok", data: meta, message: lines.join("\n") + "\nExport with metergraph export RUN --out NEW_DIR" };
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

export async function training({command, args:[first, ...flags]}) {
  try {
    if (command === "train") return await train(first, flags);
    const out = options(flags, ["--out"])["--out"];
    if (!first || !out) fail("Use metergraph export RUN --out NEW_DIR.");
    return exportModel(first, out);
  } catch (error) {
    return { outcome: "invalid_input", reason: "local_model", message: error instanceof LocalError ? error.message :
      "Check local files and flags. Output directories must be new and writable. Run metergraph " + command + " --help." };
  }
}
