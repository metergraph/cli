import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { agentPlan, engineSummary } from "./local-execution.js";

// SHA-256 of executables extracted from the verified ezswap v0.4.0 archives.
const pins = {
  "darwin-x64": "4b3ecbcf2137acedb4b7baab9e6ac303a369568b6ebd722343b3afc5dfea68b9",
  "darwin-arm64": "c081da8c5b3a0e91a0996929deae18fa170d587d7a01b347ff2ad09ec0a4c49a",
  "linux-x64": "2499d2ca85a8552274ca60b2dda1e11faea8627e92e72e4174429e6fffb1bd70",
  "linux-arm64": "ac2d28d9ac284b88e9e12d6c3793650de53f394cfa5a710855f1ec90f17a0077",
  "win32-x64": "76dd0bc73627f76eb93f0033c7d1e35e04f66a596c309cc094400aac8832e1e1",
  "win32-arm64": "65a2797a7d8db84d2101ec56da35dfc098af8f15943438e1510ed6acb46ea420",
};
const unavailable = { outcome: "unsupported", reason: "engine_unavailable",
  message: "Set METERGRAPH_EZSWAP to the absolute executable path from https://github.com/metergraph/ezswap/releases/tag/v0.4.0" };
const invalid = { outcome: "invalid_input", reason: "invalid_replay_arguments",
  message: "Check your replay arguments. Run metergraph replay --help." };

function engineArgs(command, args, json) {
  const [action, ...rest] = command === "record" ? ["record", ...args] : args;
  if (!["record", "estimate", "map", "run", "report"].includes(action)) return null;
  if (action !== "record" && (!rest[0] || rest[0].startsWith("-"))) return null;
  const flags = new Set();
  const options = action === "record" ? ["--out", "--upstream", "--port"] :
    ["--models", "--endpoint", "--floor-endpoint", "--budget", "--sample", "--per-part", "--concurrency", "--out", "--html", "--adapter"];
  for (let i = action === "record" ? 0 : 1; i < rest.length; i++) {
    const key = rest[i];
    if (flags.has(key)) return null;
    flags.add(key);
    if (action !== "record" && ["--yes", "--map", "--no-price-lookup"].includes(key)) continue;
    if (!options.includes(key) || !rest[++i] || rest[i].startsWith("-")) return null;
  }
  const map = action === "map" || (action === "estimate" && flags.has("--map"));
  if (map && flags.has("--sample") || !map && flags.has("--per-part")) return null;
  if (["run", "map", "estimate"].includes(action)) {
    if (!flags.has("--models")) return null;
    rest.push("--no-config"); // A checkout cannot silently select an endpoint.
  }
  if (json && action === "record" && flags.has("--port") && rest[rest.indexOf("--port") + 1] === "0") return null;
  if (json) rest.push("--json");
  return [action, ...rest];
}

function enginePath(root, exe) {
  const bundled = process.platform + "-" + process.arch + "/" + exe;
  return existsSync(new URL(bundled, root)) ? bundled : exe;
}

export async function runEngine({ command, args, json }) {
  let plan;
  if (command === "replay" && ["rerun","judge"].includes(args[0])) {
    try { plan = agentPlan(args); } catch { return invalid; }
    if (plan.preview) return plan.preview;
    json = true;
  }
  const argv = plan?.argv ?? engineArgs(command, args, json);
  if (!argv) return args.includes("--sample") || args.includes("--per-part") ?
    { ...invalid, message: "Use --per-part 10..200 with replay map or estimate --map. Use --sample with replay run." } : invalid;
  const exe = process.platform === "win32" ? "ezswap.exe" : "ezswap";
  const root = new URL("../engine/", import.meta.url);
  const path = process.env.METERGRAPH_EZSWAP ?? fileURLToPath(new URL(
    enginePath(root, exe), root));
  try {
    if (!path || !isAbsolute(path)) return unavailable;
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024 ||
        createHash("sha256").update(readFileSync(path)).digest("hex") !== pins[process.platform + "-" + process.arch]) return unavailable;
  } catch { return unavailable; }

  const env = { DO_NOT_TRACK: "1", EZSWAP_TELEMETRY: "0" };
  const allowed = ["SystemRoot", "TERM", "NO_COLOR", "LANG", "EZSWAP_NO_PRICE_LOOKUP"];
  if (plan) {
    if (argv[0] === "judge") allowed.push("AI_GATEWAY_API_KEY");
    else allowed.push("PATH", "TMPDIR");
  }
  if (["map", "run"].includes(argv[0])) {
    allowed.push("OPENAI_API_KEY", "OPENROUTER_API_KEY", "AI_GATEWAY_API_KEY", "LITELLM_API_KEY", "LITELLM_BASE_URL");
  }
  for (const key of allowed) if (process.env[key]) env[key] = process.env[key];
  if (plan) env.EZSWAP_NO_PRICE_LOOKUP = "1";
  return new Promise(resolve => {
    const child = spawn(path, argv, { env, stdio: json ? ["ignore", "pipe", "ignore"] : "inherit" });
    let interrupted = false;
    const stop = () => { interrupted = true; child.kill("SIGINT"); };
    const terminate = () => { interrupted = true; child.kill("SIGTERM"); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", terminate);
    let failed = false, size = 0;
    const chunks = [];
    child.on("error", () => { failed = true; });
    child.stdout?.on("data", chunk => {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) child.kill();
      else chunks.push(chunk);
    });
    child.once("close", (code, signal) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", terminate);
      if (failed) return resolve(unavailable);
      // SIGINT finishes a recording normally. The rerun engine may return
      // a partial report when interrupted, even with a zero exit status.
      if ((interrupted && plan) || signal || size > 32 * 1024 * 1024) return resolve({ outcome: "cancelled", reason: "interrupted", message: "Engine interrupted." });
      if (code === 2) return resolve(invalid);
      if (code === 4) return resolve({ outcome: "refused", reason: "replay_refused", message: argv[0] === "judge"
        ? "Judge refused. Check AI_GATEWAY_API_KEY." : "Replay refused. Check budget and spend approval." });
      if (code === 130 || code === 143) return resolve({ outcome: "cancelled", reason: "interrupted", message: "Replay interrupted." });
      if (code !== 0) return resolve({ outcome: "internal_error", reason: "engine_failed",
        message: "Replay engine exited with code " + code + ". Review local output before retrying." });
      if (!json) return resolve({ outcome: "ok" });
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString());
        if (!data.ok || data.command !== argv[0]) throw Error();
        if (plan) return resolve(engineSummary(plan, data));
        resolve({ outcome: "ok", data });
      } catch { resolve({ outcome: "internal_error", reason: "engine_response", message: "Invalid engine response." }); }
    });
  });
}
