import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { digest } from "./analysis-input.js";
import { options } from "./local-dataset.js";
import { read, readText } from "./local-files.js";

export function approval(plan, token) {
  const fingerprint = digest(JSON.stringify([process.cwd(),plan]));
  if (token === fingerprint) return null;
  if (token) return { outcome:"refused", reason:"stale_approval",
    message:"Approval does not match this plan. Preview the command again." };
  const data = { preview:true, ...plan, approval:fingerprint };
  return { outcome:"ok", data, message:[
    "Preview only. No command or external request was started.",
    JSON.stringify(plan,null,2), "Review the effects and cost. To proceed add --approve " + fingerprint +
    " before any -- separator."
  ].join("\n") };
}

export function agentPlan(args) {
  const [action, ...rest] = args;
  const common = ["--no-config","--json","--yes"];
  if (action === "judge") {
    const [file,...flags] = rest;
    const opts = options(flags, ["--approve"]);
    if (!file || file.startsWith("-")) throw Error();
    const text = readText(file);
    const run = JSON.parse(text);
    // The pinned engine judges each pending pair in both orders. Some
    // replies may already be judged, identical or ineligible.
    const possiblePairs = Array.isArray(run.tasks) && Array.isArray(run.arms)
      ? run.tasks.length * Math.max(0,run.arms.length-1)
      : Array.isArray(run.replays) ? run.replays.length : null;
    const preview = approval({ action, file, sha256:digest(text), provider:"Vercel AI Gateway", model:"typesafe-ai/jev",
      transfer:"The gateway and judge provider receive the request, paired outputs and judging instructions. Updates the run and report.",
      possiblePairs, estimatedUsd:possiblePairs === null ? null : possiblePairs * 0.00005,
      cost:"Rough engine estimate at $0.00005 per pair before filtering. No spend cap. Similarity is not a task verdict." },opts["--approve"]);
    return { preview, argv:[action,file,"--json"] };
  }
  const split = rest.indexOf("--");
  if (split < 0 || !rest[split+1]) throw Error();
  const command = rest.slice(split+1);
  const flags = options(rest.slice(0,split),["--models","--upstream","--effects","--out","--port","--approve"]);
  const provider = new URL(flags["--upstream"]);
  if (provider.username || provider.password || provider.search || provider.hash ||
      !(provider.protocol === "https:" || (provider.protocol === "http:" &&
        ["127.0.0.1","[::1]","localhost"].includes(provider.hostname)))) throw Error();
  const models = flags["--models"]?.split(","), effects = flags["--effects"]?.split(",");
  const out = flags["--out"], port = flags["--port"] ?? "8787";
  if (!models?.every(m => /^[\w][\w./:-]*$/.test(m)) || !effects?.every(t => /^[\w.-]+$/.test(t)) ||
      !out || existsSync(out) || !/^\d{1,5}$/.test(port) || Number(port)>65535) throw Error();
  const plan = { action, command, models, provider:provider.href, port, effects, out:resolve(out),
    passes:models.length+2, judge:false,
    cost:"Unknown and uncapped. Every pass runs your command and real tools. Effects only select what to compare." };
  const preview = approval(plan,flags["--approve"]);
  return { preview, out, argv:[action,...common,"--models",models.join(","),"--effects",effects.join(","),
    "--upstream",provider.href,"--out",out,"--port",port,"--",...command] };
}

export function engineSummary(plan, data) {
  if (!plan.out) {
    if (!data.judge || !Number.isInteger(data.judge.failed)) throw Error();
    const partial = data.judge.failed > 0;
    return { outcome:partial ? "eval_unavailable" : "ok", reason:partial ? "partial_judge" : null,
      data:{judge:data.judge}, message:(partial ? "Some pairs could not be judged." : "Judge completed.") +
        " Answer similarity alone cannot establish task success." };
  }
  const report = read(join(plan.out,"rerun.json"));
  const tasks = report.tasks.map((task,i) => ({ number:i+1,
    passes:report.arms.map(arm => {
      const entry = task.runs[arm.id];
      return { arm:arm.id, finished:entry?.finished === true, turns:entry?.turns?.length ?? 0,
        sameEffects:!arm.baseline && entry?.finished ? entry.same : null };
    }) }));
  const incomplete = !tasks.length || tasks.some(t => t.passes.some(p => !p.finished));
  return { outcome:incomplete ? "eval_unavailable" : "ok",
    reason:incomplete ? "partial_agent_run" : null, data:{tasks,incomplete},
    message:tasks.length+" tasks. See rerun.json for per-task effects. Matching effects alone do not establish success." };
}
