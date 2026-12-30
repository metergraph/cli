// Packs the package into temporary storage, installs the tarball into a clean
// project and runs the installed CLI. Nothing is written inside the checkout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { healthyRoutes, parseJsonLine, startServer } from "../helpers.js";
import { TARGETS, binaryFor } from "../../native/targets.mjs";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const sourcePackage = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
const isWindows = process.platform === "win32";

const bundled = existsSync(path.join(PACKAGE_ROOT, "engine"));
const engineFiles = bundled ? ["linux", "darwin", "win32"].flatMap(os =>
  ["arm64", "x64"].flatMap(cpu => ["LICENSE", os === "win32" ? "ezswap.exe" : "ezswap"]
    .map(file => `engine/${os}-${cpu}/${file}`))) : [];
const EXPECTED_FILES = [
  ...engineFiles,
  "LICENSE",
  "README.md",
  "assets/local/support.json",
  "assets/training/predict.py",
  "assets/training/train.py",
  "assets/training/requirements.txt",
  "assets/skill/SKILL.md",
  "assets/skill/manifest.json",
  "assets/skills/manifest.json",
  "assets/skills/metergraph-analyze/SKILL.md",
  "assets/skills/metergraph-candidates/SKILL.md",
  "assets/skills/metergraph-evals/SKILL.md",
  "assets/skills/metergraph-evidence/SKILL.md",
  "assets/skills/metergraph-feature/SKILL.md",
  "assets/skills/metergraph-investigate/SKILL.md",
  "assets/skills/metergraph-iterate/SKILL.md",
  "assets/skills/metergraph-local-bundle/SKILL.md",
  "assets/skills/metergraph-model-swap/SKILL.md",
  "assets/skills/metergraph-onboarding/SKILL.md",
  "assets/skills/metergraph-price-check/SKILL.md",
  "assets/skills/metergraph-report/SKILL.md",
  "assets/skills/metergraph-setup/SKILL.md",
  "assets/skills/metergraph-train/SKILL.md",
  "assets/skills/metergraph-workloads/SKILL.md",
  "bin/metergraph.js",
  "docs/analysis.md",
  "examples/recover-order.mjs",
  "native/README.md",
  "native/anchored-fs.c",
  "native/build.mjs",
  "native/manifest.json",
  "native/targets.mjs",
  "package.json",
  "src/action-help.js",
  "src/agent-key.js",
  "src/analysis-compare.js",
  "src/analysis-detect.js",
  "src/analysis-export.js",
  "src/analysis-input.js",
  "src/analysis-report.js",
  "src/analysis-recover.js",
  "src/analysis-trial.js",
  "src/analysis-tools.js",
  "src/anchored-fs.js",
  "src/approval-handoff.js",
  "src/args.js",
  "src/auth-binding.js",
  "src/auth-browser.js",
  "src/auth-callback.js",
  "src/auth-login.js",
  "src/auth-oauth.js",
  "src/auth-session.js",
  "src/auth-store.js",
  "src/callback-page.js",
  "src/cli.js",
  "src/constants.js",
  "src/deployment-credential.js",
  "src/deployment-route.js",
  "src/doctor.js",
  "src/environment.js",
  "src/experiments-contract.js",
  "src/experiments-output.js",
  "src/experiments.js",
  "src/http.js",
  "src/local-dataset.js",
  "src/local-analysis.js",
  "src/local-execution.js",
  "src/local-capture.js",
  "src/local-reference.js",
  "src/local-metrics.js",
  "src/local-files.js",
  "src/local-engine.js",
  "src/local-eval.js",
  "src/executions.js",
  "src/local-help.js",
  "src/local-training.js",
  "src/origin.js",
  "src/output.js",
  "src/pricing-args.js",
  "src/pricing-output.js",
  "src/pricing-reference.js",
  "src/pricing.js",
  "src/read-contract.js",
  "src/read-output.js",
  "src/read.js",
  "src/repository-identity.js",
  "src/setup-deployment.js",
  "src/setup-env-acl.js",
  "src/setup-env-git.js",
  "src/setup-env-parse.js",
  "src/setup-env.js",
  "src/setup-interactive.js",
  "src/setup-refusal.js",
  "src/setup-state.js",
  "src/setup.js",
  "src/skill-bundle.js",
  "src/skill-trusted.js",
  "src/skill.js",
  "src/style.js",
  "src/tools-output.js",
  "src/tools.js",
  "src/trace-contract.js",
  "src/trace-open.js",
  "src/transport.js",
  "src/usage-aggregates.js",
  "src/verify-output.js",
  "src/verify.js",
];
const SKILL_SHA256 = "7472c69a1559c947a1a659cab73f7eefd0535f7025319b5566965d875088d7eb";
const NO_NETWORK = fileURLToPath(new URL("../fixtures/no-network.js", import.meta.url));

let workDir;
let tarball;
let packedFiles;
let projectDir;
let npmEnv;

// Runs npm without a shell where possible. Under "npm run", npm_execpath
// points at npm's JavaScript entry point, which works the same on every OS.
function npm(args, cwd) {
  const execPath = process.env.npm_execpath;
  const viaNode = execPath && /\.c?js$/.test(execPath);
  const command = viaNode ? process.execPath : isWindows ? "npm.cmd" : "npm";
  const commandArgs = viaNode ? [execPath, ...args] : args;
  return run(command, commandArgs, { cwd, shell: !viaNode && isWindows });
}

function run(command, args, { cwd, shell = false, env = npmEnv }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function check(result, label) {
  assert.equal(result.code, 0, `${label} failed:\n${result.stderr}`);
  return result;
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), "metergraph-cli-pack-"));
  const packDir = path.join(workDir, "pack");
  projectDir = path.join(workDir, "project");
  for (const dir of [packDir, projectDir]) mkdirSync(dir, { recursive: true });

  npmEnv = {
    ...process.env,
    npm_config_cache: path.join(workDir, "cache"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
  };
  // Strip npm lifecycle variables so nested npm calls do not inherit them.
  for (const key of Object.keys(npmEnv)) {
    if (key.startsWith("npm_lifecycle_") || key === "npm_package_json") delete npmEnv[key];
  }

  const packed = check(
    await npm(["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], PACKAGE_ROOT),
    "npm pack",
  );
  const [info] = JSON.parse(packed.stdout);
  tarball = path.join(packDir, info.filename);
  packedFiles = info.files.map((file) => file.path.replaceAll("\\", "/")).sort();

  writeFileSync(
    path.join(projectDir, "package.json"),
    JSON.stringify({ name: "metergraph-cli-smoke", version: "0.0.0", private: true }),
  );
  check(
    await npm(["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball], projectDir),
    "npm install of the packed tarball",
  );
});

after(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test("the tarball contains exactly the allowlisted files", () => {
  const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "native", "manifest.json"), "utf8"));
  assert.equal(manifest.schema, 1);
  const artifacts = Object.entries(manifest.artifacts);
  assert.ok(artifacts.length > 0);
  for (const [name, digest] of artifacts) {
    assert.ok(TARGETS.some(target => binaryFor(target) === name), "unrecognised native artifact");
    const bytes = readFileSync(path.join(PACKAGE_ROOT, "native", "bin", name));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
  }
  assert.deepEqual(packedFiles, [...EXPECTED_FILES, ...artifacts.map(([name]) => `native/bin/${name}`)].sort());
  assert.ok(path.basename(tarball).startsWith("metergraph-cli-"));
});

test("the installed package has the expected metadata and no dependencies", () => {
  const installedRoot = path.join(projectDir, "node_modules", "metergraph-cli");
  const installed = JSON.parse(readFileSync(path.join(installedRoot, "package.json"), "utf8"));
  assert.equal(installed.name, "metergraph-cli");
  assert.equal(installed.version, sourcePackage.version);
  assert.equal(installed.license, "Apache-2.0");
  assert.deepEqual(installed.bin, { metergraph: "bin/metergraph.js" });
  assert.equal(installed.engines.node, ">=22");
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies"]) {
    const value = installed[field];
    assert.ok(value === undefined || Object.keys(value).length === 0, `${field} must be empty`);
  }
  const license = readFileSync(path.join(installedRoot, "LICENSE"), "utf8");
  assert.match(license, /Apache License\s+Version 2\.0, January 2004/);

  const lock = JSON.parse(readFileSync(path.join(projectDir, "package-lock.json"), "utf8"));
  assert.deepEqual(Object.keys(lock.packages).sort(), ["", "node_modules/metergraph-cli"]);
});

test("npm exposes the metergraph bin for this platform", async () => {
  const binDir = path.join(projectDir, "node_modules", ".bin");
  if (isWindows) {
    assert.ok(existsSync(path.join(binDir, "metergraph.cmd")));
    assert.ok(existsSync(path.join(binDir, "metergraph.ps1")));
  } else {
    assert.ok(existsSync(path.join(binDir, "metergraph")));
  }
  const result = check(await npm(["exec", "--offline", "--", "metergraph", "--version", "--json"], projectDir), "npm exec");
  const parsed = parseJsonLine(result.stdout);
  assert.equal(parsed.data.version, sourcePackage.version);
});

test("npm exec runs the packed artifact from an empty directory", async () => {
  const emptyDir = path.join(workDir, "empty");
  mkdirSync(emptyDir, { recursive: true });
  const result = check(
    await npm(
      ["exec", "--yes", "--offline", `--package=${tarball}`, "--", "metergraph", "--help", "--json"],
      emptyDir,
    ),
    "npm exec --package",
  );
  const parsed = parseJsonLine(result.stdout);
  assert.equal(parsed.command, "help");
  assert.equal(parsed.ok, true);
});

test("the packed CLI analyzes a booking and inspects its retries offline", async () => {
  const root = path.join(projectDir, "node_modules", "metergraph-cli");
  for (const file of ["docs/analysis.md", "examples/recover-order.mjs"]) {
    assert.deepEqual(readFileSync(path.join(root, file)), readFileSync(path.join(PACKAGE_ROOT, file)));
  }
  const cwd = path.join(workDir, "booking");
  mkdirSync(cwd);
  const analyze = async (...args) => parseJsonLine(check(await npm(
    ["exec", "--yes", "--offline", `--package=${tarball}`, "--", "metergraph", "analyze", ...args, "--json"],
    cwd,
  ), "npm exec analyze").stdout);
  const report = await analyze("--sample", "--out", "booking.json");
  assert.equal(report.data.attempts, 3);
  assert.equal(report.data.findings.invalid_arguments.count, 2);
  const task = await analyze("show", "booking.json", "--task", "order-17");
  assert.equal(task.ok, true);
});

test("the packed skill asset is byte-identical to the pinned source", () => {
  const assetDir = path.join(projectDir, "node_modules", "metergraph-cli", "assets", "skill");
  const skill = readFileSync(path.join(assetDir, "SKILL.md"));
  const manifest = JSON.parse(readFileSync(path.join(assetDir, "manifest.json"), "utf8"));
  assert.equal(createHash("sha256").update(skill).digest("hex"), SKILL_SHA256);
  assert.equal(manifest.sha256, SKILL_SHA256);
  assert.equal(manifest.size, skill.length);
  assert.deepEqual(skill, readFileSync(path.join(PACKAGE_ROOT, "assets", "skill", "SKILL.md")));
});

test("the installed CLI installs the skill offline into a project with spaces", async () => {
  const target = path.join(workDir, "skill project");
  mkdirSync(target, { recursive: true });
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const args = [
    "--import",
    pathToFileURL(NO_NETWORK).href,
    bin,
    "skill",
    "install",
    "--client",
    "claude",
    "--runtime",
    "local",
    "--project",
    target,
    "--json",
  ];
  const noTools = path.join(workDir, "no compilers or download tools");
  mkdirSync(noTools);
  const result = check(await run(process.execPath, args, { cwd: workDir, env: { ...npmEnv, PATH: noTools } }), "packed skill install without compiler or download tools");
  const parsed = parseJsonLine(result.stdout);
  assert.equal(parsed.data.status, "installed");
  assert.equal(parsed.data.discovery, "pending");
  assert.equal(parsed.data.authenticated, false);
  assert.equal(parsed.data.source.sha256, SKILL_SHA256);
  const installed = readFileSync(path.join(target, ".claude", "skills", "metergraph", "SKILL.md"));
  assert.equal(createHash("sha256").update(installed).digest("hex"), SKILL_SHA256);
  assert.ok(existsSync(path.join(target, ".metergraph", "skill-installations.json")));

  const rerun = check(await run(process.execPath, args, { cwd: workDir }), "packed skill rerun");
  assert.equal(parseJsonLine(rerun.stdout).data.status, "reused");
});

test("missing or altered helper artifacts refuse without writing the project", async () => {
  const installedRoot = path.join(projectDir, "node_modules", "metergraph-cli");
  const manifestFile = path.join(installedRoot, "native", "manifest.json");
  const original = readFileSync(manifestFile);
  const bin = path.join(installedRoot, "bin", "metergraph.js");
  for (const artifacts of [{}, { [`anchored-fs-${process.platform}-${process.arch}`]: "0".repeat(64) }]) {
    const target = path.join(workDir, `helper refusal ${Object.keys(artifacts).length}`);
    mkdirSync(target);
    try {
      writeFileSync(manifestFile, JSON.stringify({ schema: 1, artifacts }));
      const result = await run(process.execPath, [bin, "skill", "install", "--client", "codex", "--project", target, "--json"], { cwd: workDir });
      assert.notEqual(result.code, 0);
      assert.equal(parseJsonLine(result.stdout).error.reason, "secure_writes_unavailable");
      assert.equal(existsSync(path.join(target, ".agents")), false);
      assert.equal(existsSync(path.join(target, ".metergraph")), false);
    } finally {
      writeFileSync(manifestFile, original);
    }
  }
});

test("the installed CLI installs the workflow skills offline from the packed pack", async () => {
  const target = path.join(workDir, "skills project");
  mkdirSync(target, { recursive: true });
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const args = ["--import", pathToFileURL(NO_NETWORK).href, bin, "skills", "install",
    "--client", "codex", "--runtime", "local", "--project", target, "--json"];
  const result = check(await run(process.execPath, args, { cwd: workDir }), "packed skills install");
  const parsed = parseJsonLine(result.stdout);
  const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "assets", "skills", "manifest.json"), "utf8"));
  assert.deepEqual(parsed.data.skills.map((skill) => skill.name), manifest.skills.map((skill) => skill.name));
  for (const skill of parsed.data.skills) {
    assert.equal(skill.status, "installed");
    const installed = readFileSync(path.join(target, ".agents", "skills", skill.name, "SKILL.md"));
    const pinned = manifest.skills.find((entry) => entry.name === skill.name).sha256;
    assert.equal(createHash("sha256").update(installed).digest("hex"), pinned);
  }
});

test("the installed CLI hands a cloud sign in off offline and writes nothing", async () => {
  const target = path.join(workDir, "login project");
  const config = path.join(workDir, "login config");
  mkdirSync(target, { recursive: true });
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const args = [
    "--import",
    pathToFileURL(NO_NETWORK).href,
    bin,
    "login",
    "--runtime",
    "cloud",
    "--url",
    "http://127.0.0.1:9",
    "--project",
    target,
    "--config-dir",
    config,
    "--json",
  ];
  const result = await run(process.execPath, args, { cwd: workDir });
  assert.equal(result.code, 6);
  assert.equal(result.stderr, "");
  const parsed = parseJsonLine(result.stdout);
  assert.equal(parsed.command, "login");
  assert.equal(parsed.error.reason, "runtime_not_supported");
  assert.equal(parsed.data.authenticated, false);
  assert.equal(parsed.data.next_action.kind, "use_agent_key");
  assert.equal(parsed.data.next_action.credential_env, "METERGRAPH_AGENT_TOKEN");
  // --json --no-browser runs through the installed package's detached
  // waiter and relays its one line and exit code.
  const relayed = await run(process.execPath, [...args, "--no-browser"], { cwd: workDir });
  assert.equal(relayed.code, 6);
  assert.equal(relayed.stderr, "");
  assert.deepEqual(parseJsonLine(relayed.stdout), parsed);
  assert.equal(existsSync(config), false);
  assert.equal(existsSync(path.join(target, ".metergraph")), false);
});

test("the installed CLI exposes setup help and hands cloud setup off offline", async () => {
  const target = path.join(workDir, "setup project");
  mkdirSync(target, { recursive: true });
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const offline = ["--import", pathToFileURL(NO_NETWORK).href, bin];
  const help = check(await run(process.execPath, [...offline, "help", "setup", "--json"], { cwd: workDir }), "packed setup help");
  assert.equal(parseJsonLine(help.stdout).data.topic, "setup");
  const result = await run(process.execPath,
    [...offline, "setup", "--runtime", "cloud", "--skip-skill", "--project", target, "--json"], { cwd: workDir });
  assert.equal(result.code, 6);
  assert.equal(result.stderr, "");
  const parsed = parseJsonLine(result.stdout);
  assert.equal(parsed.command, "setup");
  assert.equal(parsed.error.reason, "run_on_local_machine");
  assert.equal(parsed.data.application_traffic_verified, false);
  assert.equal(existsSync(path.join(target, ".metergraph")), false);
});

test("the installed CLI reports read commands honestly offline without a sign in", async () => {
  const target = path.join(workDir, "read project");
  const config = path.join(workDir, "read config");
  mkdirSync(target, { recursive: true });
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const offline = ["--import", pathToFileURL(NO_NETWORK).href, bin];

  const status = await run(
    process.execPath,
    [...offline, "status", "--project", target, "--config-dir", config, "--json"],
    { cwd: workDir },
  );
  assert.equal(status.code, 12);
  assert.equal(status.stderr, "");
  const parsed = parseJsonLine(status.stdout);
  assert.equal(parsed.command, "status");
  assert.equal(parsed.error.reason, "not_signed_in");
  assert.equal(parsed.data.configured, false);
  assert.equal(parsed.data.authenticated, false);
  assert.equal(parsed.data.application_traffic_verified, false);

  const environment = await run(process.execPath, [...offline, "traces", "--environment", "production", "--json"], {
    cwd: workDir,
  });
  assert.equal(environment.code, 6);
  assert.equal(parseJsonLine(environment.stdout).error.reason, "environment_selector_unsupported");

  // Grouped usage ships in the package: it parses and needs a sign in.
  const grouped = await run(process.execPath, [
    ...offline, "usage", "--group-by", "route", "--today", "--compare", "previous", "--project", target,
    "--config-dir", config, "--json",
  ], { cwd: workDir });
  assert.equal(grouped.code, 12);
  assert.equal(parseJsonLine(grouped.stdout).error.reason, "not_signed_in");
  const help = parseJsonLine((await run(process.execPath, [...offline, "help", "usage", "--json"], { cwd: workDir })).stdout);
  const usageHelp = help.data.commands.find((entry) => entry.name === "usage");
  assert.equal(usageHelp.examples.length, 6);
  assert.equal(existsSync(config), false);
  assert.equal(existsSync(path.join(target, ".metergraph")), false);
});

test("the installed CLI exposes exact trace verification without claiming traffic", async () => {
  const target = path.join(workDir, "verify project");
  const config = path.join(workDir, "verify config");
  mkdirSync(target, { recursive: true });
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const since = new Date(Date.now() - 60000).toISOString();
  const until = new Date(Date.now() - 30000).toISOString();
  const runResult = await run(process.execPath,
    ["--import", pathToFileURL(NO_NETWORK).href, bin, "verify", "--trace-id", "example-trace",
      "--since", since, "--until", until, "--source", "application",
      "--project", target, "--config-dir", config, "--json"], { cwd: workDir });
  assert.equal(runResult.code, 12);
  assert.equal(runResult.stderr, "");
  const parsed = parseJsonLine(runResult.stdout);
  assert.equal(parsed.command, "verify");
  assert.equal(parsed.outcome, "login_required");
  assert.equal(parsed.data, null);
  assert.equal(existsSync(config), false);
  assert.equal(existsSync(path.join(target, ".metergraph")), false);
});

test("the packed CLI passes the offline three-client parity matrix", { timeout: 120000 }, async () => {
  const script = path.join(PACKAGE_ROOT, "scripts", "client-parity.mjs");
  const specialDir = path.join(workDir, "packed & parity");
  mkdirSync(specialDir);
  const specialTarball = path.join(specialDir, path.basename(tarball));
  copyFileSync(tarball, specialTarball);
  const standaloneEnv = { ...npmEnv };
  delete standaloneEnv.npm_execpath;
  const result = check(await run(process.execPath, [script, "--tarball", specialTarball],
    { cwd: workDir, env: standaloneEnv }),
    "packed client parity");
  const report = JSON.parse(result.stdout);
  assert.equal(result.stderr, "");
  assert.equal(report.artifact_version, sourcePackage.version);
  assert.equal(report.artifact_sha256, createHash("sha256").update(readFileSync(specialTarball)).digest("hex"));
  assert.deepEqual(report.clients.map(({ client }) => client), ["codex", "claude", "cursor"]);
  assert.ok(report.clients.every(({ discovery, rerun, status, verify }) =>
    discovery === "pending" && rerun === "reused" && status === "login_required" && verify === "login_required"));
  assert.equal(report.grants_created, false);
  assert.equal(report.network, "blocked");
  assert.equal(report.artifact_source, "packed_tarball");
  assert.ok(report.not_checked.includes("published_registry_bytes"));
  assert.ok(report.not_checked.includes("live_client_discovery"));
  // Pending journeys stay listed until the harness has scenarios for them.
  assert.ok(report.not_checked.includes("remote_metadata_key_reads"));
  assert.ok(report.not_checked.includes("usage_cost_questions"));
  assert.equal(report.journey, undefined);
});

test("the parity harness refuses incomplete or unsafe options before installing anything", async () => {
  const script = path.join(PACKAGE_ROOT, "scripts", "client-parity.mjs");
  for (const args of [
    [],
    ["--tarball", tarball, "--package", "metergraph-cli@0.2.0"],
    ["--package", "metergraph-cli@latest; echo"],
    ["--package", "other-package@1.0.0"],
    ["--tarball", tarball, "--journey", "customer-local", "--url", "http://localhost:8080"],
    ["--tarball", tarball, "--journey", "managed", "--url", "https://app.example.com", "--approver", "automated"],
    ["--tarball", tarball, "--journey", "byoc", "--url", "https://app.example.com"],
    ["--tarball", tarball, "--clients", "codex,vim"],
  ]) {
    const result = await run(process.execPath, [script, ...args], { cwd: workDir, env: npmEnv });
    assert.equal(result.code, 2, args.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: /);
  }
});

test("the installed CLI probes a loopback service", async () => {
  const server = await startServer(healthyRoutes("local"));
  try {
    const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
    const result = await run(process.execPath, [bin, "doctor", "--url", server.origin, "--json"], {
      cwd: projectDir,
    });
    assert.equal(result.code, 3);
    const parsed = parseJsonLine(result.stdout);
    assert.equal(parsed.outcome, "authentication_required");
    assert.equal(parsed.data.deployment_profile, "local");
    assert.equal(parsed.data.workspace, null);
  } finally {
    await server.close();
  }
});

test("the installed CLI exposes public pricing actions without requiring login", async () => {
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const offline = ["--import", pathToFileURL(NO_NETWORK).href, bin];
  const help = await run(process.execPath, [...offline, "pricing", "--help"], { cwd: workDir });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /models\|lookup\|calculate\|cost\|history\|market/);
  assert.match(help.stdout, /No account, project or token/);
  assert.match(help.stdout, /--format table\|chart\|html/);
  const bad = await run(process.execPath, [...offline, "pricing", "history", "--model", "example/model", "--json"], { cwd: workDir });
  assert.equal(bad.code, 2);
  assert.equal(parseJsonLine(bad.stdout).error.reason, "missing_channel");
  assert.equal(bad.stderr, "");
});

test("packed local demo and eval work without an engine or account", async () => {
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const local = args => run(process.execPath, [bin, ...args, "--json"], {cwd:projectDir});
  check(await local(["demo", "--out", "."]), "demo");
  for (const [arm, code] of [["floor_a1",0], ["t1",21]]) {
    const result = await local(["eval","run","quantity.json","--sample","--arm",arm]);
    assert.equal(result.code, code);
    assert.equal(parseJsonLine(result.stdout).exit_code, code);
  }
});

test("installed CLI records, replays and scores against a loopback provider", {
  skip: (!bundled && !process.env.METERGRAPH_EZSWAP) || isWindows, timeout: 45000,
}, async t => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const bin = path.join(projectDir, "node_modules", "metergraph-cli", "bin", "metergraph.js");
  const local = args => run(process.execPath, [bin, ...args, "--json"], { cwd: projectDir });
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    calls++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      id: "chatcmpl-synthetic", object: "chat.completion", created: 1772442000, model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant",
        content: JSON.stringify({ quantity: model.includes("gpt-5-mini") ? 6 : 5 }) } }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const upstream = "http://127.0.0.1:" + server.address().port;
  const recorder = spawn(process.execPath, [bin, "record", "--port", "0", "--upstream", upstream, "--out", "capture"],
    { cwd: projectDir, env: npmEnv, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { if (recorder.exitCode === null) recorder.kill("SIGINT"); });
  const stopped = once(recorder, "close");
  let output = "", url;
  for await (const chunk of recorder.stdout.iterator({ destroyOnReturn: false })) {
    output += chunk;
    url = output.match(/http:\/\/127\.0\.0\.1:\d+\/v1/)?.[0];
    if (url) break;
  }
  assert.ok(url, "recorder did not start");
  recorder.stdout.resume();
  for (let i = 0; i < 40; i++) {
    const response = await fetch(url + "/chat/completions", { method: "POST",
      headers: { "content-type": "application/json", "X-Ezswap-Part": "orders" },
      body: JSON.stringify({ model: "gpt-4o-mini", response_format: { type: "json_object" },
        messages: [{ role: "user", content: "Order " + i + " contains 5 units. Return quantity as JSON." }] }),
    });
    assert.equal(response.status, 200);
    await response.text();
  }
  recorder.kill("SIGINT");
  assert.equal((await stopped)[0], 0);
  const preview = await local(["dataset", "preview", "capture/traces.jsonl"]);
  assert.equal(parseJsonLine(preview.stdout).data.counts.eligible, 40);
  check(await local(["dataset", "build", "capture/traces.jsonl", "--rows", "all", "--out", "frozen"]), "build");
  check(await local(["dataset", "verify", "frozen"]), "verify");
  check(await local(["eval", "create", "frozen", "--field", "quantity", "--out", "checks.json", "--split", "all"]), "draft");
  const recorded = ["eval", "run", "checks.json", "--dataset", "frozen"];
  assert.equal((await local(recorded)).code, 2);
  const file = path.join(projectDir, "checks.json");
  const draft = JSON.parse(readFileSync(file, "utf8"));
  for (const c of draft.checks) {
    assert.equal(c.expected, null);
    c.expected = 5; // Independent expectation from the generated request above.
  }
  writeFileSync(file, JSON.stringify(draft));
  check(await local(recorded), "recorded");
  const options = ["frozen/cases.jsonl", "--models", "openai/gpt-5-mini", "--endpoint", upstream + "/v1",
    "--per-part", "40", "--floor-endpoint", upstream + "/v1", "--no-price-lookup", "--budget", "1"];
  const estimate = check(await local(["replay", "estimate", ...options, "--map"]), "estimate");
  assert.equal(parseJsonLine(estimate.stdout).data.sampled, 40);
  assert.equal((await local(["replay","map",...options,"--sample","40"])).code,2);
  assert.equal((await local(["replay", "map", ...options])).code, 19);
  assert.equal(calls, 40);
  const result = check(await local(["replay", "map", ...options, "--yes", "--out", "mapped"]), "map");
  assert.equal(calls, 160);
  const { runFile } = parseJsonLine(result.stdout).data;
  check(await local(["replay", "report", runFile, "--map", "--html", "result.html"]), "report");
  assert.ok(existsSync(path.join(projectDir, "result.html")));
  const cases = JSON.parse(readFileSync(runFile, "utf8")).cases;
  assert.equal(cases.length, 40);
  const comparison = await local(["eval", "compare", "checks.json", "--dataset", "frozen", "--input", runFile]);
  assert.equal(comparison.code, 21);
  const summary = parseJsonLine(comparison.stdout).data;
  assert.equal(summary.paired, 40);
  assert.equal(summary.excluded, 0);
  assert.deepEqual(summary.perPairedCase.map(m => m.failedCases), [0, 0, 40]);
  for (const [arm, code] of [["floor_a1", 0], ["floor_a2", 0], ["t1", 21]]) {
    const r = await local([...recorded, "--input", runFile, "--arm", arm]);
    assert.equal(r.code, code);
    assert.equal(parseJsonLine(r.stdout).data.checks.length, 40);
  }
  assert.equal(calls, 160);
});
