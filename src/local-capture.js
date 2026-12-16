// Opt-in adapters. Pull request text never becomes an argument to Git.
import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";
import { LocalError, options, records } from "./local-dataset.js";
import { read, readText, save, limit } from "./local-files.js";
import { percentiles } from "./local-metrics.js";

const lines = rows => rows.map(r => JSON.stringify(r)).join("\n") + "\n";
const fail = message => { throw new LocalError(message); };

function github(file, args) {
  const opts = options(args, ["--repo", "--config", "--out"]);
  const dir = opts["--out"], repo = opts["--repo"];
  if (!dir || !repo || !opts["--config"]) fail("Specify --repo DIR --config FILE --out NEW_DIR.");
  const { system, routes, bodyLimit = 1200 } = read(opts["--config"]);
  if (typeof system !== "string" || !system.trim() || !Number.isInteger(bodyLimit) ||
      bodyLimit < 1 || bodyLimit > 16000 || !routes || !Object.keys(routes).length) fail("Review the routing configuration.");
  const matchers = Object.entries(routes).map(([key, patterns]) => {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) || !Array.isArray(patterns) || !patterns.length ||
        patterns.some(p => typeof p !== "string" || !p || p.startsWith("*") && p.length === 1 || p.slice(1).includes("*"))) {
      fail("Use public route names and literal paths, directory prefixes ending in / or suffixes starting with *.");
    }
    return [key, path => patterns.some(p => p.startsWith("*") ? path.endsWith(p.slice(1)) :
      p.endsWith("/") ? path.startsWith(p) : path === p)];
  });
  const prs = read(file), ids = new Set(), inputs = [], labels = [];
  if (!Array.isArray(prs) || !prs.length || prs.length * matchers.length > 1000) fail("Provide 1 to 1000 total route checks.");
  let truncated = 0;
  for (const pr of prs) {
    const sha = pr.mergeCommit?.oid, id = String(pr.number);
    if (!Number.isSafeInteger(pr.number) || pr.number < 1 || ids.has(id) || typeof pr.title !== "string" ||
        typeof sha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) fail("Expected unique merged PRs with full commit IDs.");
    ids.add(id);
    const paths = execFileSync("git", ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z",
      sha + "^1", sha, "--"], { cwd: repo, encoding: "utf8", stdio: ["ignore","pipe","ignore"], timeout: 10000 }).split("\0").filter(Boolean);
    if (!paths.length) fail("Empty merge diff. Review the selected PRs.");
    const body = Array.from((pr.body ?? "").replace(/\s+/gu, " "));
    if (body.length > bodyLimit) truncated++;
    inputs.push({ id, messages: [{ role: "system", content: system },
      { role: "user", content: pr.title + "\n" + body.slice(0, bodyLimit).join("") }] });
    labels.push({ caseId: id, expected: Object.fromEntries(matchers.map(([k, match]) => [k, paths.some(match)])) });
  }
  mkdirSync(dir, { mode: 0o700 });
  save(join(dir, "inputs.jsonl"), lines(inputs));
  save(join(dir, "labels.jsonl"), lines(labels));
  return { outcome: "ok", data: { cases: inputs.length, truncated },
    message: inputs.length + " cases, " + truncated + " shortened descriptions. Review inputs.jsonl and labels.jsonl locally." };
}

// Never follow redirects or inherit a proxy or credentials for a local run.
function localRequest(port, payload) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: payload ? "/api/chat" : "/api/ps", method: payload ? "POST" : "GET", agent: false,
      signal: AbortSignal.timeout(120000), headers: { "Content-Type": "application/json" } }, res => {
      const chunks = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        size += chunk.length;
        if (size > limit) req.destroy(new Error());
        else chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw Error();
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch { reject(new LocalError("Check the local Ollama model and port. No redirect followed.")); }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

async function infer(file, args) {
  if (!args.includes("--approve")) fail("Review the inputs and pass --approve to call a local-only Ollama server.");
  args.splice(args.indexOf("--approve"), 1);
  const opts = options(args, ["--model","--port","--out","--context","--max-tokens"]);
  const model = opts["--model"], port = Number(opts["--port"] ?? 11434), out = opts["--out"];
  const context = Number(opts["--context"] ?? 4096), cap = Number(opts["--max-tokens"] ?? 110);
  if (!out || existsSync(out) || !model || !/^[\w.:-]+$/.test(model) || /cloud/i.test(model) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(context) || context < 256 || context > 131072 ||
      !Number.isInteger(cap) || cap < 1 || cap >= context) fail("Choose a local model tag, valid limits, port and new output file.");
  const inputs = records(readText(file)), ids = new Set(), traces = [], warm = [];
  if (!inputs.length || inputs.length > 1000) fail("Provide 1 to 1000 inputs.");
  for (const { id, messages } of inputs) {
    if (typeof id !== "string" || !id.trim() || ids.has(id) || !Array.isArray(messages) ||
        !messages.some(m => m.role === "user") || messages.some(m => !["system","user","assistant"].includes(m.role) ||
          typeof m.content !== "string" || !m.content.trim())) fail("Use unique string IDs and text chat messages.");
    ids.add(id);
  }
  let inputTokens = 0, outputTokens = 0, elapsedMs = 0;
  for (const { id, messages } of inputs) {
    const chat = messages.map(({role,content}) => ({role,content}));
    const start = performance.now();
    const answer = await localRequest(port, { model, messages: chat, format: "json", stream: false,
      options: { temperature: 0, num_ctx: context, num_predict: cap } });
    const ms = performance.now() - start;
    if (typeof answer.message?.content !== "string" || !answer.message.content.trim() || answer.done_reason !== "stop") fail("Incomplete answer. Check the model and token limits.");
    if (Number.isFinite(answer.load_duration) && answer.load_duration < 5e8) warm.push(ms);
    elapsedMs += ms;
    inputTokens += Number(answer.prompt_eval_count ?? 0);
    outputTokens += Number(answer.eval_count ?? 0);
    traces.push({ id, trace_id: id, model, request: { model, messages: chat, temperature: 0, max_tokens: cap,
      response_format: { type: "json_object" } }, response: { choices: [{ message: { role: "assistant",
      content: answer.message.content }, finish_reason: "stop" }] }, latencyMs: ms });
  }
  save(out, lines(traces));
  const snapshot = await localRequest(port).catch(() => null);
  const current = snapshot?.models?.find?.(m => m.name === model || m.name === model + ":latest");
  const modelBytes = Number.isSafeInteger(current?.size) ? current.size : null;
  const data = { modelBytes, calls: traces.length, context, cap, temperature: 0, concurrency: 1, elapsedMs,
    warm: percentiles(warm), loadCutoffMs: 500, inputTokens, outputTokens, clientPeakRssKiB: process.resourceUsage().maxRSS };
  return { outcome: "ok", data, message: traces.length + " calls. Warm p50/p95 ms " +
    [data.warm.p50, data.warm.p95].join("/") + ". Client peak RSS KiB " + data.clientPeakRssKiB +
    ". Model allocation bytes " + (modelBytes ?? "unknown") + ". Concurrency 1. Warm excludes loads of 500 ms or more." };
}

export async function capture([action,file,...args]) {
  try { return action === "github" ? github(file,args) : await infer(file,args); }
  catch (e) {
    return { outcome: "invalid_input", reason: "local_capture", message: e instanceof LocalError ? e.message :
      "Check the input, local repository history or loopback service and choose a new output path." };
  }
}
