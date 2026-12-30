import { readFileSync } from "node:fs";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

export const PACKAGE_NAME = packageJson.name;
export const VERSION = packageJson.version;

export const SCHEMA_VERSION = 1;
export const DEFAULT_ORIGIN = "https://app.metergraph.dev";

export const DEFAULT_TIMEOUT_MS = 5000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 30000;
export const MAX_BODY_BYTES = 32 * 1024;

// The public guide a person follows to connect an application to Metergraph.
// It is the next action wherever the CLI itself cannot help, such as doctor
// results and sign in from a cloud runtime.
export const CONNECTION_GUIDE_URL =
  "https://www.metergraph.dev/docs/guides/agent-access/";

// Deployment profiles recognized by the probe contract. Any other value,
// including a well-formed one, is reported as unsupported and never echoed.
export const SUPPORTED_PROFILES = Object.freeze([
  "local",
  "managed",
  "byoc-core",
]);

// Clients that load project skills from a native directory, from each
// client's own documentation. Every client has its own directory, so
// installing for one never touches another client's files.
export const SKILL_CLIENTS = Object.freeze({
  codex: Object.freeze({ label: "Codex", dir: ".agents" }),
  claude: Object.freeze({ label: "Claude Code", dir: ".claude" }),
  cursor: Object.freeze({ label: "Cursor", dir: ".cursor" }),
});
export const SKILL_RUNTIMES = Object.freeze(["local", "cloud"]);

// Where every Metergraph skill is published. Claude Desktop installs the
// skills from here as a plugin marketplace instead of from project files.
export const SKILLS_REPOSITORY_URL = "https://github.com/metergraph/skills";

// Recognized values that cannot load project skill files. They get a pointer
// to the connection guide instead of a usage error, and nothing is written.
export const HANDOFF_SKILL_CLIENTS = Object.freeze({
  "claude-desktop": "Claude Desktop",
  chatgpt: "ChatGPT",
});
export const HANDOFF_SKILL_RUNTIMES = Object.freeze(["cloud-no-shell"]);

// Sign in needs a browser on the same machine as the CLI, because the browser
// hands the authorization back to a loopback listener. Other runtimes are
// recognized so they get a handoff instead of a usage error.
export const LOGIN_RUNTIMES = Object.freeze(["local"]);
export const HANDOFF_LOGIN_RUNTIMES = Object.freeze(["cloud", "cloud-no-shell"]);

// How long login waits for the browser to finish, and the fixed deadline for
// each group of HTTP requests around it.
export const LOGIN_DEFAULT_TIMEOUT_MS = 300000;
export const LOGIN_MIN_TIMEOUT_MS = 1000;
export const LOGIN_MAX_TIMEOUT_MS = 900000;
export const AUTH_HTTP_TIMEOUT_MS = 15000;

// Metadata remains the default for older servers and setup.
export const METADATA_SCOPE = "agent:metadata";
// Explicit Debug grants use legacy workflow scope names.
export const DEBUG_SCOPE = "agent:read";
export const REPLAY_SCOPE = "agent:replay";
export const WORKFLOW_PERMISSIONS = Object.freeze([
  Object.freeze({ field: "allow_evaluation_writes", scope: "agent:eval-write", resource: "evaluations:write", label: "Allow evaluation writes" }),
  Object.freeze({ field: "allow_evaluation_previews", scope: "agent:eval-preview", resource: "evaluation-previews:write", label: "Allow evaluation previews" }),
  Object.freeze({ field: "allow_analysis_starts", scope: "agent:analysis-run", resource: "runs:write", label: "Allow analysis starts" }),
]);
export function workflowPermissions(scopes) {
  return Object.fromEntries(WORKFLOW_PERMISSIONS.map(({ field, scope, resource }) =>
    [field, scopes.includes(scope) || scopes.includes(resource)]));
}
export const WORKFLOW_SCOPES = Object.freeze(WORKFLOW_PERMISSIONS.map(({ scope }) => scope).sort());
// The permissions are offered where the deployment reports managed
// evaluations; customer-owned AWS (byoc-core) and the open-source server do not.
export const WORKFLOW_DEPLOYMENT_CAPABILITY = "evaluations";

// The scope login asks for and a saved sign in records: Metadata, or Debug
// followed by the chosen workflow permissions in WORKFLOW_SCOPES order.
export const FULL_LOGIN = "full";
export function isWorkspaceGrant(scope) {
  if (typeof scope !== "string") return false;
  const scopes = scope.split(" ");
  return scopes.includes("workspace:read") && new Set(scopes).size === scopes.length &&
    scopes.every(value => /^[a-z-]+:(read|write)$/.test(value) && !value.startsWith("agent:"));
}
export const loginResource = scope => scope === FULL_LOGIN || isWorkspaceGrant(scope) ? "/v1" : AUTH_PATHS.resource;

export function loginScope(role, permissions = []) {
  if (role !== "debug") return METADATA_SCOPE;
  return [DEBUG_SCOPE, ...WORKFLOW_SCOPES.filter((scope) => permissions.includes(scope))].join(" ");
}

// Whether a saved sign in's scope is one login asks for, in that exact form.
export function isLoginScope(scope) {
  if (scope === METADATA_SCOPE || isWorkspaceGrant(scope)) return true;
  if (typeof scope !== "string") return false;
  const [first, ...rest] = scope.split(" ");
  return first === DEBUG_SCOPE && scope === loginScope("debug", rest);
}

// The service's agent access contract version, as sent in schema_version by
// GET /v1/agent/workspace and GET /v1/agent/capabilities. It is the
// service's own string and is unrelated to SCHEMA_VERSION, the version of
// this CLI's JSON output.
export const AGENT_CONTRACT_VERSION = "metergraph.agent-access/v1";

// Exact paths on the chosen origin. Discovered metadata must name exactly
// these, so a tampered document cannot send the CLI anywhere else.
export const AUTH_PATHS = Object.freeze({
  resource: "/v1/agent/mcp",
  issuer: "/v1/oauth",
  authorization: "/v1/oauth/authorize",
  token: "/v1/oauth/token",
  registration: "/v1/oauth/register",
  revocation: "/v1/oauth/revoke",
  signup: "/v1/auth/signup",
  workspace: "/v1/agent/workspace",
  capabilities: "/v1/agent/capabilities",
});

// Bearer-protected Metadata read endpoints. They are fixed paths on the bound
// origin; the transport accepts a query string only on the paths listed in
// READ_QUERY_KEYS, and only with those keys. GET /v1/agent/routes takes no
// query at all, so its rows are bounded by the response size limit and cut to
// --limit locally.
export const READ_PATHS = Object.freeze({
  usage: "/v1/agent/usage",
  usageAggregates: "/v1/agent/usage/aggregates",
  routes: "/v1/agent/routes",
  traces: "/v1/agent/traces",
});
const PRICING_QUERY_KEYS = Object.freeze(["model", "provider", "channel", "region", "at", "limit",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens", "batch"]);
export const READ_QUERY_KEYS = Object.freeze({
  "/v1/pricing/lookup": PRICING_QUERY_KEYS,
  "/v1/pricing/cost": PRICING_QUERY_KEYS,
  "/v1/pricing/history": PRICING_QUERY_KEYS,
  "/v1/pricing/market": PRICING_QUERY_KEYS,
  "/v1/agent/usage": Object.freeze(["days", "limit", "metadata"]),
  "/v1/agent/experiments": Object.freeze(["workload_id", "limit"]),
  "/v1/agent/usage/aggregates": Object.freeze([
    "group_by", "days", "since", "until", "limit", "route", "provider", "model", "environment", "metadata",
  ]),
  "/v1/agent/traces": Object.freeze(["days", "limit", "route", "status", "cursor", "metadata"]),
  "/v1/cli/setup/credential": Object.freeze(["family_id"]),
});

// Query keys that may repeat on a path, one value each, as the service reads
// list parameters. Every other key may appear at most once.
export const READ_QUERY_REPEATABLE = Object.freeze({
  // One group_by per dimension, so a metadata key is never split on a comma.
  "/v1/agent/usage/aggregates": Object.freeze(["group_by", "route", "provider", "model", "environment"]),
});

// Grouped usage (GET /v1/agent/usage/aggregates). Dimensions the service can
// group by (plus at most one "metadata.<key>"), the most values one filter may name, and how far apart the two
// ends of an explicit window may be.
export const USAGE_DIMENSIONS = Object.freeze(["provider", "model", "route", "day"]);
export const USAGE_DEFAULT_GROUP_BY = Object.freeze(["provider", "model"]);
export const USAGE_MAX_FILTER_VALUES = 20;
export const USAGE_SORTS = Object.freeze(["cost", "cost-per-call", "calls", "errors", "avg-latency", "p95-latency", "day"]);
export const USAGE_COMPARISONS = Object.freeze(["previous", "previous-same-time"]);

// Experiments: replay a workload's recent production calls on 1 to 3
// treatments and compare them with production. The list, estimate and
// summary are Metadata reads at these fixed paths (one experiment is
// EXPERIMENT_PATHS.list plus "/" and its UUID). Starting one needs a
// coding-agent key with Debug access and the EXPERIMENT_START_SCOPE grant.
// The limits match the service's own.
export const EXPERIMENT_PATHS = Object.freeze({
  list: "/v1/agent/experiments",
  estimate: "/v1/agent/experiments/estimate",
  start: "/v1/agent/experiments",
});
export const EXPERIMENT_START_SCOPE = "agent:analysis-run";
// The scopes a start key must carry: Debug and the start grant. It may also
// carry the other workflow permissions; a key with
// Replay, Metadata only or any other scope is refused.
export const EXPERIMENT_START_KEY_SCOPES = Object.freeze([DEBUG_SCOPE, EXPERIMENT_START_SCOPE]);
export const EXPERIMENT_LAST_N = Object.freeze({ min: 10, max: 40, default: 20 });
export const EXPERIMENT_MAX_TREATMENTS = 3;
export const EXPERIMENT_MAX_TRACKED_FIELDS = 10;
export const EXPERIMENT_LIST_DEFAULT_LIMIT = 20;
export const EXPERIMENT_LIST_MAX_LIMIT = 50;
export const EXPERIMENT_TEXT_LIMITS = Object.freeze({ workload: 500, provider: 60, model: 200, label: 40, path: 200 });
export const EXPERIMENT_MAX_TOKENS = 32000;
export const EXPERIMENT_REASONING_EFFORTS = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

// Read commands share one total deadline for every request they make,
// including a token refresh. It is never reset per request or page.
export const READ_DEFAULT_TIMEOUT_MS = 15000;
export const READ_MIN_TIMEOUT_MS = 1000;
export const READ_MAX_TIMEOUT_MS = 60000;
// A client bound below the service's own max_response_bytes. A larger body is
// discarded and reported as response_too_large, never read further.
export const READ_MAX_BYTES = 1024 * 1024;
export const READ_MAX_DAYS = 90;
export const READ_MAX_LIMIT = 200;
export const READ_DEFAULT_DAYS = 7;
export const READ_DEFAULT_LIMIT = 50;
export const TRACES_DEFAULT_LIMIT = 20;
export const MAX_CURSOR_LENGTH = 512;
export const MAX_FILTER_LENGTH = 256;
// Exact customer-metadata filters, matching the service's bounds. The service
// also refuses credential-like keys; the CLI checks the same rule first.
export const MAX_METADATA_FILTERS = 5;
export const MAX_METADATA_KEY_LENGTH = 200;
export const MAX_METADATA_VALUE_LENGTH = 1000;
// The longest query string the transport sends. Read arguments are checked
// against the exact query they produce, so a long one is an input error
// before any request rather than a failure after sign in.
export const MAX_QUERY_LENGTH = 2048;

// One exit code per outcome. Documented in README.md; changing a value is a
// breaking change for scripts. New outcomes are appended.
export const EXIT_CODES = Object.freeze({
  ok: 0,
  internal_error: 1,
  invalid_input: 2,
  authentication_required: 3,
  connection_failed: 4,
  unhealthy: 5,
  unsupported: 6,
  redirect_rejected: 7,
  conflict: 8,
  filesystem_error: 9,
  authorization_failed: 10,
  verification_failed: 11,
  login_required: 12,
  revocation_unconfirmed: 13,
  capability_unavailable: 14,
  permission_denied: 15,
  rate_limited: 16,
  cancelled: 17,
  action_required: 18,
  refused: 19,
  unconfirmed: 20,
  eval_failed: 21,
  eval_unavailable: 22,
});

export const EXIT_CODE_MEANINGS = Object.freeze({
  ok: "Command succeeded. Doctor does not return this in this preview.",
  internal_error: "Unexpected internal failure in the CLI.",
  invalid_input: "Unknown command or argument, or an invalid option value. No request was made.",
  authentication_required:
    "Service is reachable, healthy and supported, and requires authentication. No workspace is connected.",
  connection_failed: "The origin could not be reached, the connection failed, or the probe timed out.",
  unhealthy:
    "The service answered but reported that it is not healthy, or answered with a server error.",
  unsupported:
    "The service answered with a response, deployment profile or status this CLI does not support, " +
    "or the skill client or runtime cannot use project skill files, " +
    "or sign in cannot run in this environment. Nothing was written.",
  redirect_rejected: "The service answered with a redirect. Redirects are never followed.",
  conflict:
    "The skill target is not owned by this CLI, was modified, is unsafe, is locked or needs an explicit update, " +
    "or the project is bound to a different origin or workspace. Nothing was changed.",
  filesystem_error:
    "Project or credential files could not be read or written. Partial changes were rolled back unless the message says otherwise.",
  authorization_failed:
    "Browser authorization did not finish: it was denied, cancelled, timed out or returned an invalid callback. Nothing was saved.",
  verification_failed:
    "The service issued a grant that does not match the requested origin, workspace, client, resource or Metadata scope. Nothing was saved.",
  login_required:
    "No usable sign in for this project: none was saved, it expired, was revoked, lost access or could not be refreshed safely. Run login again.",
  revocation_unconfirmed:
    "Local credentials were removed, but the service did not confirm that the grant was revoked.",
  capability_unavailable:
    "The service does not make this read available to the project's Metadata grant. No data was read.",
  permission_denied:
    "The service refused this read for the signed in grant, for example for a missing scope or permission.",
  rate_limited: "The service asked the CLI to slow down. Try again later. Only setup retries, after a short Retry-After, to keep its approval.",
  cancelled:
    "A read command was interrupted before it finished. Read commands never change workspace configuration or telemetry.",
  action_required:
    "A person must act before this command can finish; data.next_action says what to do. " +
    "With --json --no-browser the command exits as soon as the approval URL exists, and a background " +
    "process waits for approval until --timeout-ms. After approval, run the same command again to continue.",
  refused:
    "The service refused the experiment for a stated reason, such as its budget, the daily cap, experiments " +
    "already running or a request it cannot price; data.refusal says which. Nothing was started.",
  eval_failed: "A local check failed.",
  eval_unavailable: "At least one local check could not be scored.",
  unconfirmed:
    "An experiment start reached the service but its result was not confirmed, so an experiment may have " +
    "been recorded and may run. List the workload's experiments before starting again: each start creates one.",
});
