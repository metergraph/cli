import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fresh cwd isolates ordinary runner scratch files. The explicitly supplied
// executable is trusted by the operator and runs with their OS permissions.
export async function trial(command, request, timeout, signal) {
  const cwd = mkdtempSync(join(tmpdir(),"metergraph-trial-"));
  const started = performance.now();
  try {
    return await new Promise(resolve => {
      const child = spawn(command[0],command.slice(1),{
        cwd, detached:true, shell:false, stdio:["pipe","pipe","ignore"],
        env:{ PATH:process.env.PATH, HOME:cwd, TMPDIR:cwd, DO_NOT_TRACK:"1" }
      });
      const chunks = [];
      let size = 0, failure;
      function cleanupGroup() {
        if (child.pid) {
          try { process.kill(-child.pid,"SIGKILL"); } catch { /* already exited */ }
        }
      }
      // A successful runner may leave helpers holding the pipes open.
      child.once("exit", cleanupGroup);
      function stop(reason) {
        failure ??= reason;
        cleanupGroup();
      }
      const cancel = () => stop("cancelled");
      const timer = setTimeout(() => stop("timeout"),timeout);
      signal.addEventListener("abort", cancel, {once:true});
      child.on("error", () => stop("runner_error"));
      child.stdin.on("error", () => stop("runner_input"));
      child.stdout.on("data", chunk => {
        size += chunk.length;
        // Large parameterized suites can return thousands of failed check IDs.
        if (size > 1024 * 1024) stop("output_limit");
        else chunks.push(chunk);
      });
      child.once("close", code => {
        clearTimeout(timer);
        signal.removeEventListener("abort",cancel);
        if (failure || code !== 0) return resolve({ error:failure ?? "runner_error" });
        try {
          const receipt = JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(Buffer.concat(chunks)));
          resolve({ receipt, latencyMs:Math.round(performance.now()-started) });
        } catch { resolve({ error:"malformed_receipt" }); }
      });
      child.stdin.end(JSON.stringify(request) + "\n");
    });
  } finally {
    rmSync(cwd,{recursive:true,force:true});
  }
}

const hash = s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const scalar = v => typeof v === "boolean" || (typeof v === "string" && v.length <= 512) ||
  (Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));

export function validateTrial(request, result, effects) {
  const { receipt:r, latencyMs, error } = result;
  if (error) return {error};
  if (!r || r.trial !== request.trial || ![r.before,r.after,r.suite,r.action].every(hash) ||
      r.complete !== true || !Array.isArray(r.failed) || !r.failed.every(hash) ||
      !Number.isSafeInteger(r.modelCalls) || r.modelCalls < 0 ||
      !Array.isArray(r.effects) || !r.effects.every(e => effects.includes(e)) ||
      r.costUsd !== 0) return {error:"invalid_receipt"};
  const verified = r.failed.length === 0;
  const value = request.field === "success" ? verified : r.value;
  if (!scalar(value)) return {error:"missing_measurement"};
  return {trial:r.trial,before:r.before,after:r.after,suite:r.suite,action:r.action,
    failed:[...new Set(r.failed)].sort(),modelCalls:r.modelCalls,effects:r.effects,latencyMs,costUsd:0,value,verified};
}
