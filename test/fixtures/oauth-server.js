// A synthetic Metergraph service on loopback for sign in tests. It speaks the
// public wire contract: deployment probe, OAuth protected resource and
// authorization server metadata, dynamic client registration, authorization
// with PKCE, token exchange and rotation, RFC 7009 revocation, and the
// bearer-protected workspace and capabilities documents. Its authorize
// endpoint stands in for a signed in person who consents in the browser.
// Every value is synthetic. Tests change behavior through server.behavior.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "./https-server.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WORKSPACE_A = "0b5c7c1e-1a2b-4c3d-8e4f-5a6b7c8d9e01";
export const WORKSPACE_B = "6f1e2d3c-4b5a-4968-8776-655443322110";

const b64 = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

export async function startOAuthServer(initial = {}) {
  const behavior = {
    profile: "local",
    // What GET /v1/deployment reports, when it should differ from profile,
    // and its status.
    deploymentProfile: null,
    deploymentStatus: 200,
    workspaceId: WORKSPACE_A,
    // Hooks that may rewrite a document or response just before it is sent.
    prm: (doc) => doc,
    asm: (doc) => doc,
    registration: (doc) => doc,
    token: (doc) => doc,
    claims: (claims) => claims,
    workspace: (doc) => doc,
    capabilities: (doc) => doc,
    // "consent", "deny", "ignore" (never redirect) or "bad-request".
    authorize: "consent",
    includeIss: true,
    // "rotate", "hang", "server-error" or "drop".
    refresh: "rotate",
    // HTTP status for revocation, or "drop" to close the socket.
    revokeStatus: 200,
    // Status for bearer endpoints when the token is otherwise valid, for
    // example 403 after membership loss.
    bearerStatus: 200,
    expiresIn: 3600,
    // Metadata read endpoints: hooks that rewrite each document, a status
    // used instead of 200 (with readHeaders), and readRaw, which may answer
    // the request itself and return true.
    usage: (doc) => doc,
    routes: (doc) => doc,
    traces: (doc) => doc,
    readStatus: 200,
    readHeaders: {},
    readRaw: null,
    setup: false,
    setupMetadata: (doc) => doc,
    setupAuthorize: () => {},
    setupRedeem: "issue", // issue, drop-before-issue, drop-after-issue, reject
    // The issuance budget: refuse this many redemptions with 429 (keeping the
    // receipt) before issuing, with this Retry-After; or refuse with the
    // active-key cap (409 setup_key_limit).
    setupSlowDown: 0,
    setupRetryAfter: "1",
    setupKeyLimit: false,
    setupCredentialReject: false,
    // "combined": discovery advertises one approval for sign in and the first
    // ingest key and the sign-in consent honors it. "advertise-only": it is
    // advertised but the consent returns no receipt. false: an older service.
    loginSetup: false,
    // A pre-registered CLI client ID that both metadata documents offer, or
    // null for a service that only supports dynamic registration.
    cliClientId: null,
    // Static agent read tokens an operator configured, accepted on the
    // bearer documents for the behavior's workspace, as MG_AGENT_TOKENS are.
    agentTokens: [],
    // Coding-agent keys with Debug access and the experiment start grant
    // (agent:read with agent:analysis-run), for experiments start.
    startTokens: [],
    // Keys with the Debug role and all three workflow permissions.
    debugTokens: [],
    // null: discovery does not advertise workspace hints. "match": it does
    // and the consent page matches the hint; "ambiguous" or "unknown": it
    // refuses the hint.
    workspaceHint: null,
    // The MCP endpoint: whether tools/list carries annotations, and the
    // structured result of a tools/call (null for a fixed one).
    annotations: true,
    toolCall: () => null,
    // Experiments: a hook that rewrites each document (kind is list,
    // estimate, start or get), and experimentsRaw, which may answer the
    // request itself and return true. experimentStatus is what get reports.
    experiments: (doc) => doc,
    experimentsRaw: null,
    experimentStatus: "done",
    ...initial,
  };

  const state = {
    // The workspace_hint and scope of each authorization request.
    hints: [],
    scopes: [],
    clients: new Map(),
    codes: new Map(),
    refresh: new Map(),
    access: new Map(),
    requests: [],
    // Every credential value the server issued, so tests can prove none of
    // them is ever printed.
    issued: [],
    setupFamilies: new Map(),
    setupReceipts: new Map(),
  };

  const sockets = new Set();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://fixture.invalid");
    const body = await readBody(request);
    state.requests.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: request.headers,
      body,
    });
    try {
      route(request, response, url, body);
    } catch {
      send(response, 500, { error: "server_error", detail: "SYNTHETIC_BODY_MARKER" });
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `https://127.0.0.1:${server.address().port}`;
  const issuer = `${origin}/v1/oauth`;
  const resource = `${origin}/v1/agent/mcp`;
  const audience = () => behavior.fullAccess ? `${origin}/v1` : resource;
  // Configures a pre-registered CLI client and offers its ID, as a service
  // does once an operator adds it. Its loopback redirect matches any port.
  function configureCliClient(clientId) {
    behavior.cliClientId = clientId;
    state.clients.set(clientId, { redirectUri: "http://127.0.0.1/callback", anyPort: true });
  }
  if (behavior.cliClientId !== null) configureCliClient(behavior.cliClientId);

  function route(request, response, url, body) {
    const path = url.pathname;
    if (path === "/healthz") return send(response, 200, { ok: true });
    if (path === "/v1/deployment") {
      if (behavior.deploymentStatus !== 200) return send(response, behavior.deploymentStatus, { error: "not_found" });
      return send(response, 200, { deployment_profile: behavior.deploymentProfile ?? behavior.profile });
    }
    // A hook that returns null emulates a server without that document.
    if (path === "/.well-known/oauth-protected-resource/v1/agent/mcp") {
      const doc = behavior.prm(protectedResource());
      return doc === null ? send(response, 404, { error: "not_found" }) : send(response, 200, doc);
    }
    if (path === "/.well-known/oauth-authorization-server/v1/oauth") {
      const doc = behavior.asm(authorizationServer());
      return doc === null ? send(response, 404, { error: "not_found" }) : send(response, 200, doc);
    }
    if (path === "/v1/oauth/register" && request.method === "POST") return registerClient(response, body);
    if (behavior.setup && path.startsWith("/v1/cli/setup/")) return setupRoute(request, response, path, url, body);
    if (path === "/v1/oauth/authorize" && request.method === "GET") return authorize(response, url.searchParams);
    if (path === "/v1/auth/signup" && request.method === "GET") {
      const returnTo = url.searchParams.get("return_to") ?? "";
      if (behavior.profile !== "managed" || !returnTo.startsWith("/v1/oauth/authorize?")) {
        return send(response, 400, { error: "invalid_request" });
      }
      response.writeHead(302, { location: returnTo });
      return response.end();
    }
    if (path === "/v1/oauth/token" && request.method === "POST") return token(response, new URLSearchParams(body));
    if (path === "/v1/oauth/revoke" && request.method === "POST") return revokeToken(response, new URLSearchParams(body));
    if (path === "/v1/agent/workspace" || path === "/v1/agent/capabilities" || READ_DOCUMENTS[path] ||
        path === "/v1/agent/experiments" || path.startsWith("/v1/agent/experiments/") ||
        (path === "/v1/agent/mcp" && request.method === "POST")) {
      return bearer(request, response, path, url.searchParams, body);
    }
    return send(response, 404, { error: "not_found" });
  }

  function setupRoute(request, response, path, url, body) {
    const base = `${origin}/v1/cli/setup`;
    if (path === "/v1/cli/setup/metadata" && request.method === "GET") return send(response, 200,
      behavior.setupMetadata({ schema_version: "metergraph.cli-setup/v1", supported: true, unsupported_reason: null,
        resource: base, authorization_endpoint: `${base}/authorize`, redemption_endpoint: `${base}/redeem`,
        credential_endpoint: `${base}/credential`, registration_endpoint: `${origin}/v1/oauth/register`,
        deployment_profile: behavior.profile, profiles_supported: ["local", "managed", "byoc-core"],
        purpose: "ingest-bootstrap-v1", intents_supported: ["create", "replace_pending", "repair"],
        code_challenge_methods_supported: ["S256"], credential_scope: "ingest", receipt_lifetime_seconds: 300,
        ...(behavior.loginSetup ? { login_ingest_setup_supported: true } : {}),
        ...offered() }));
    if (path === "/v1/cli/setup/authorize" && request.method === "GET") {
      const params = url.searchParams;
      behavior.setupAuthorize(params);
      const family = state.setupFamilies.get(params.get("family_id"));
      const intent = params.get("intent");
      if (!state.clients.has(params.get("client_id")) || !["create", "replace_pending", "repair"].includes(intent) ||
          params.get("workspace_id") !== behavior.workspaceId || params.get("code_challenge_method") !== "S256" ||
          (intent === "create" && family) || (intent === "replace_pending" && family && family.delivery !== "pending") ||
          (intent === "repair" && (family?.delivery !== "acknowledged" || family?.keyId !== params.get("expected_key_id")))) {
        return send(response, 409, { error: "setup_state_mismatch" });
      }
      const resolvedIntent = intent === "replace_pending" && !family ? "create" : intent;
      const receipt = `mgbs_${randomBytes(32).toString("base64url")}`;
      state.setupReceipts.set(receipt, { familyId: params.get("family_id"), intent: resolvedIntent, challenge: params.get("code_challenge"),
        clientId: params.get("client_id"), redirectUri: params.get("redirect_uri"), workspaceId: params.get("workspace_id") });
      const target = new URL(params.get("redirect_uri"));
      target.searchParams.set("code", receipt);
      target.searchParams.set("state", params.get("state"));
      response.writeHead(302, { location: target.href });
      return response.end();
    }
    if (path === "/v1/cli/setup/redeem" && request.method === "POST") {
      if (behavior.setupRedeem === "drop-before-issue") return response.socket.destroy();
      const form = new URLSearchParams(body);
      // Budget refusals leave the receipt redeemable, as the service does.
      if (behavior.setupKeyLimit && state.setupReceipts.has(form.get("code"))) {
        return send(response, 409, { error: "setup_key_limit", error_description: "SYNTHETIC_BODY_MARKER" });
      }
      if (behavior.setupSlowDown > 0 && state.setupReceipts.has(form.get("code"))) {
        behavior.setupSlowDown -= 1;
        response.writeHead(429, { "content-type": "application/json", "retry-after": behavior.setupRetryAfter });
        return response.end(JSON.stringify({ error: "slow_down", error_description: "SYNTHETIC_BODY_MARKER" }));
      }
      const receipt = state.setupReceipts.get(form.get("code"));
      state.setupReceipts.delete(form.get("code"));
      if (receipt === undefined || behavior.setupRedeem === "reject" ||
          form.get("client_id") !== receipt.clientId || form.get("redirect_uri") !== receipt.redirectUri ||
          form.get("family_id") !== receipt.familyId || form.get("workspace_id") !== receipt.workspaceId ||
          createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== receipt.challenge) {
        return send(response, 400, { error: "invalid_grant" });
      }
      const token = `mg_${randomBytes(32).toString("base64url")}`;
      const keyId = randomUUID();
      state.issued.push(token);
      state.setupFamilies.set(receipt.familyId, { keyId, token, delivery: "pending" });
      if (behavior.setupRedeem === "drop-after-issue") return response.socket.destroy();
      return send(response, 200, { schema_version: "metergraph.cli-setup/v1", token_type: "ingest",
        ingest_token: token, scope: "ingest", delivery_state: "pending", workspace_id: receipt.workspaceId,
        family_id: receipt.familyId, key_id: keyId, deployment: { origin, profile: behavior.profile } });
    }
    if (path === "/v1/cli/setup/credential") {
      if (behavior.setupCredentialReject) return send(response, 401, { error: "invalid_token" });
      const familyId = request.method === "GET" ? url.searchParams.get("family_id") : new URLSearchParams(body).get("family_id");
      const family = state.setupFamilies.get(familyId);
      if (!family || request.headers.authorization !== `Bearer ${family.token}`) return send(response, 401, { error: "invalid_token" });
      if (request.method === "POST") family.delivery = "acknowledged";
      return send(response, 200, { schema_version: "metergraph.cli-setup/v1",
        provenance: { origin, deployment_profile: behavior.profile, purpose: "ingest-bootstrap-v1" },
        workspace_id: behavior.workspaceId, family_id: familyId, key_id: family.keyId,
        delivery_state: family.delivery, scopes: ["ingest"] });
    }
    return send(response, 404, { error: "not_found" });
  }

  function protectedResource() {
    return {
      resource,
      authorization_servers: [issuer],
      scopes_supported: ["agent:metadata", "agent:read", "agent:replay"],
      bearer_methods_supported: ["header"],
    };
  }

  function authorizationServer() {
    return {
      issuer,
      authorization_endpoint: `${origin}/v1/oauth/authorize`,
      token_endpoint: `${origin}/v1/oauth/token`,
      registration_endpoint: `${origin}/v1/oauth/register`,
      revocation_endpoint: `${origin}/v1/oauth/revoke`,
      scopes_supported: ["agent:metadata", "agent:read", "agent:replay"],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      ...offered(),
      ...(behavior.workspaceHint === null ? {} : { metergraph_workspace_hint_supported: true }),
    };
  }

  function offered() {
    return behavior.cliClientId === null ? {} : { metergraph_cli_client_id: behavior.cliClientId, metergraph_cli_access_levels: behavior.fullAccess ? ["full"] : [] };
  }

  // Exact match, or any port on the registered loopback redirect for the
  // pre-registered client (RFC 8252 section 7.3).
  function redirectMatches(client, requested) {
    if (requested === client.redirectUri) return true;
    if (!client.anyPort || requested === null) return false;
    const want = new URL(client.redirectUri);
    const got = URL.canParse(requested) ? new URL(requested) : null;
    return got !== null && got.protocol === "http:" && got.hostname === want.hostname &&
      got.pathname === want.pathname && got.search === "" && got.hash === "";
  }

  function registerClient(response, body) {
    let request;
    try {
      request = JSON.parse(body);
    } catch {
      return send(response, 400, { error: "invalid_client_metadata" });
    }
    // The service's prefix for dynamically registered clients.
    const clientId = `mgc_${randomBytes(8).toString("hex")}`;
    state.clients.set(clientId, { redirectUri: request.redirect_uris?.[0] });
    return send(
      response,
      201,
      behavior.registration({
        client_id: clientId,
        client_name: request.client_name,
        redirect_uris: request.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    );
  }

  function authorize(response, params) {
    const client = state.clients.get(params.get("client_id"));
    const valid =
      client !== undefined &&
      redirectMatches(client, params.get("redirect_uri")) &&
      params.get("response_type") === "code" &&
      grantable(params.get("scope")) &&
      params.get("code_challenge_method") === "S256" &&
      /^[A-Za-z0-9_-]{43}$/.test(params.get("code_challenge") ?? "") &&
      params.get("resource") === audience() &&
      (params.get("state") ?? "").length >= 32;
    if (!valid || behavior.authorize === "bad-request") {
      return send(response, 400, { error: "invalid_request", detail: "SYNTHETIC_BODY_MARKER" });
    }
    if (behavior.authorize === "ignore") return send(response, 200, { waiting: true });
    const redirectUri = params.get("redirect_uri");
    const target = new URL(redirectUri);
    target.searchParams.set("state", params.get("state"));
    if (behavior.includeIss) target.searchParams.set("iss", issuer);
    state.hints.push(params.get("workspace_hint"));
    state.scopes.push(params.get("scope"));
    // A consent page that matched no single workspace for the hint offers
    // only Cancel, which reports why.
    if (params.get("workspace_hint") !== null && behavior.workspaceHint !== null && behavior.workspaceHint !== "match") {
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", `workspace_hint_${behavior.workspaceHint}`);
    } else if (behavior.authorize === "deny") {
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", "SYNTHETIC_BODY_MARKER");
    } else {
      const code = `code-${randomBytes(16).toString("hex")}`;
      state.issued.push(code);
      state.codes.set(code, {
        clientId: params.get("client_id"),
        redirectUri,
        challenge: params.get("code_challenge"),
        workspaceId: behavior.workspaceId,
        scope: params.get("scope"),
      });
      target.searchParams.set("code", code);
      // A server without the combined approval ignores the extra fields, as
      // the real one does, and returns only the sign-in code.
      if (params.get("ingest_setup") !== null) {
        if (behavior.loginSetup === "combined") {
          const family = params.get("ingest_setup_family_id");
          const challenge = params.get("ingest_setup_code_challenge") ?? "";
          if (params.get("ingest_setup") !== "1" || state.setupFamilies.has(family) ||
              !/^[A-Za-z0-9_-]{43}$/.test(challenge) || challenge === params.get("code_challenge")) {
            return send(response, 400, { error: "invalid_request" });
          }
          const receipt = `mgbs_${randomBytes(32).toString("base64url")}`;
          state.setupReceipts.set(receipt, { familyId: family, intent: "create", challenge,
            clientId: params.get("client_id"), redirectUri, workspaceId: behavior.workspaceId });
          target.searchParams.set("ingest_setup_code", receipt);
        }
      }
    }
    response.writeHead(302, { location: target.href });
    return response.end();
  }

  function issue(clientId, workspaceId, family, scope = METADATA) {
    if (scope === "full") scope = behavior.fullGrant ?? "future:write training:write workspace:read";
    const claims = behavior.claims({
      iss: issuer,
      aud: audience(),
      sub: "synthetic-user",
      client_id: clientId,
      tenant_id: workspaceId,
      scope,
      exp: Math.floor(Date.now() / 1000) + behavior.expiresIn,
      jti: randomUUID(),
    });
    const accessToken = `${b64({ alg: "none", typ: "at+jwt" })}.${b64(claims)}.${b64("SYNTHETIC_SIGNATURE")}`;
    const refreshToken = `refresh-${randomBytes(24).toString("hex")}`;
    state.issued.push(accessToken, refreshToken);
    // A Debug grant reads its workspace document as a key with the same
    // scopes does.
    const scopes = scope === METADATA ? null : scope.split(" ").sort();
    state.access.set(accessToken, { clientId, workspaceId, family, scopes });
    state.refresh.set(refreshToken, { clientId, workspaceId, family, used: false, scope });
    return behavior.token({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: behavior.expiresIn,
      refresh_token: refreshToken,
      scope,
    });
  }

  function token(response, form) {
    const invalid = () => send(response, 400, { error: "invalid_grant", error_description: "SYNTHETIC_BODY_MARKER" });
    if (form.get("resource") !== audience()) return invalid();
    if (form.get("grant_type") === "authorization_code") {
      const code = state.codes.get(form.get("code"));
      state.codes.delete(form.get("code"));
      if (code === undefined) return invalid();
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (
        code.clientId !== form.get("client_id") ||
        code.redirectUri !== form.get("redirect_uri") ||
        challenge !== code.challenge
      ) {
        return invalid();
      }
      return send(response, 200, issue(code.clientId, code.workspaceId, randomUUID(), code.scope));
    }
    if (form.get("grant_type") === "refresh_token") {
      if (behavior.refresh === "hang") return;
      if (behavior.refresh === "drop") return response.socket.destroy();
      if (behavior.refresh === "server-error") return send(response, 500, { error: "server_error" });
      const grant = state.refresh.get(form.get("refresh_token"));
      if (grant === undefined || grant.clientId !== form.get("client_id")) return invalid();
      if (grant.used || grant.revoked) {
        revokeFamily(grant.family);
        return invalid();
      }
      grant.used = true;
      return send(response, 200, issue(grant.clientId, grant.workspaceId, grant.family, grant.scope));
    }
    return send(response, 400, { error: "unsupported_grant_type" });
  }

  function revokeFamily(family) {
    for (const map of [state.refresh, state.access]) {
      for (const entry of map.values()) if (entry.family === family) entry.revoked = true;
    }
  }

  function revokeToken(response, form) {
    if (behavior.revokeStatus === "drop") return response.socket.destroy();
    const grant = state.refresh.get(form.get("token"));
    if (grant !== undefined && grant.clientId === form.get("client_id")) revokeFamily(grant.family);
    response.writeHead(behavior.revokeStatus, { "content-type": "application/json" });
    return response.end("{}");
  }

  // A small Agent Access MCP endpoint: tools/list offers the tools the
  // grant's access allows, with the service's annotations, and tools/call
  // answers from behavior.toolCall or a fixed result.
  function mcp(response, body, grant) {
    let message;
    try {
      message = JSON.parse(body);
    } catch {
      return send(response, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (behavior.mcp) {
      const reply = behavior.mcp(message);
      if (reply) return send(response, reply.status ?? 200, reply.body ?? { jsonrpc: "2.0", id: message.id, ...reply }, reply.headers);
    }
    const tools = MCP_TOOLS.filter((tool) => tool.scope === "agent:metadata" || grant.scopes?.includes(tool.scope))
      .map(({ scope, ...tool }) => (behavior.annotations ? tool : { ...tool, annotations: undefined }));
    if (message.method === "tools/list") return send(response, 200, { jsonrpc: "2.0", id: message.id, result: { tools } });
    if (message.method !== "tools/call") {
      return send(response, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }
    if (!tools.some((tool) => tool.name === message.params?.name)) {
      return send(response, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown tool" } });
    }
    const document = behavior.toolCall(message.params) ?? { schema_version: CONTRACT_VERSION, called: message.params.name };
    const isError = Object.hasOwn(document, "error");
    return send(response, 200, {
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: JSON.stringify(document) }], structuredContent: document, isError },
    });
  }

  function bearer(request, response, path, query, body = "") {
    const header = request.headers.authorization ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice(7) : null;
    const grant = presented === null ? undefined : state.access.get(presented) ??
      (behavior.agentTokens.includes(presented) ? { workspaceId: behavior.workspaceId, revoked: false } : undefined) ??
      (behavior.startTokens.includes(presented)
        ? { workspaceId: behavior.workspaceId, revoked: false, scopes: START_SCOPES } : undefined) ??
      (behavior.debugTokens.includes(presented)
        ? { workspaceId: behavior.workspaceId, revoked: false, scopes: DEBUG_SCOPES } : undefined);
    if (grant === undefined || grant.revoked) {
      response.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="SYNTHETIC_CHALLENGE_MARKER"',
      });
      return response.end(JSON.stringify({ error: "unauthorized", detail: "SYNTHETIC_BODY_MARKER" }));
    }
    if (behavior.bearerStatus !== 200) return send(response, behavior.bearerStatus, { error: "forbidden" });
    const provenance = {
      deployment_profile: behavior.profile,
      workspace_id: grant.workspaceId,
      generated_at: new Date().toISOString(),
      source: "synthetic-fixture",
    };
    if (path === "/v1/agent/workspace") {
      const doc = workspaceDocument(provenance, grant.workspaceId);
      if (grant.scopes) doc.access = { scopes: grant.scopes };
      served.workspace = behavior.workspace(doc);
      return send(response, 200, served.workspace);
    }
    if (path === "/v1/agent/experiments" || path.startsWith("/v1/agent/experiments/")) {
      return experiments(request, response, path, query, body, grant, provenance);
    }
    if (path === "/v1/agent/mcp") return mcp(response, body, grant);
    if (READ_DOCUMENTS[path]) {
      if (behavior.readRaw !== null && behavior.readRaw(request, response, path, query)) return undefined;
      if (behavior.readStatus !== 200) {
        response.writeHead(behavior.readStatus, { "content-type": "application/json", ...behavior.readHeaders });
        return response.end(JSON.stringify({ error: "refused", detail: "SYNTHETIC_BODY_MARKER" }));
      }
      const { name, build } = READ_DOCUMENTS[path];
      const built = build(provenance, query);
      if (built === null) {
        // No recorded document answers this query: refuse it as the service
        // refuses arguments it cannot read.
        return send(response, 422, {
          schema_version: CONTRACT_VERSION,
          error: { code: "invalid_argument", message: "SYNTHETIC_BODY_MARKER" },
        });
      }
      served.read = behavior[name](built, query);
      return send(response, 200, served.read);
    }
    served.capabilities = behavior.capabilities(capabilitiesDocument(provenance, { start: canStart(grant) }));
    return send(response, 200, served.capabilities);
  }

  // The experiments endpoints, answered as the service answers them.
  function experiments(request, response, path, query, body, grant, provenance) {
    if (behavior.experimentsRaw !== null && behavior.experimentsRaw(request, response, path, query, body, grant)) return undefined;
    const refuse = (status, code, extra = {}) => send(response, status, {
      schema_version: CONTRACT_VERSION, error: { code, message: "SYNTHETIC_BODY_MARKER", ...extra },
    });
    let payload = null;
    if (request.method === "POST") {
      try {
        payload = JSON.parse(body);
      } catch {
        return refuse(422, "invalid_argument");
      }
    }
    const workspace = grant.workspaceId;
    if (request.method === "POST" && path === "/v1/agent/experiments/estimate") {
      served.experiment = behavior.experiments(experimentEstimateDocument(provenance, payload, origin, workspace), "estimate");
      return send(response, 200, served.experiment);
    }
    if (request.method === "POST" && path === "/v1/agent/experiments") {
      if (!canStart(grant)) return refuse(403, "forbidden");
      served.experiment = behavior.experiments(experimentStartDocument(provenance, payload, origin, workspace), "start");
      return send(response, 202, served.experiment);
    }
    if (request.method === "GET" && path === "/v1/agent/experiments") {
      served.experiment = behavior.experiments(experimentListDocument(provenance, query, origin, workspace), "list");
      return send(response, 200, served.experiment);
    }
    const id = path.slice("/v1/agent/experiments/".length);
    if (request.method === "GET" && id === EXPERIMENT_ID) {
      served.experiment = behavior.experiments(
        experimentSummaryDocument(provenance, behavior.experimentStatus, origin, workspace), "get");
      return send(response, 200, served.experiment);
    }
    return refuse(404, "not_found");
  }

  // The last bearer documents actually sent, so tests can assert the wire shape.
  const served = { workspace: null, capabilities: null, read: null, experiment: null };

  return {
    origin,
    issuer,
    resource,
    behavior,
    state,
    served,
    requests: state.requests,
    issued: state.issued,
    requestsTo: (path) => state.requests.filter((entry) => entry.path === path),
    configureCliClient,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// The service's agent access contract version. Both bearer documents send
// this exact string in schema_version; it is not a number.
export const CONTRACT_VERSION = "metergraph.agent-access/v1";

// The real workspace document shape. The name and slug carry a marker so
// tests prove server text is never printed.
export function workspaceDocument(provenance, workspaceId) {
  return {
    schema_version: CONTRACT_VERSION,
    provenance,
    // Output names a workspace by slug and name, so these are plain
    // synthetic values; the marker stays in text the CLI must never print.
    workspace: {
      id: workspaceId,
      slug: "example-workspace",
      name: "Example Workspace",
      created_at: "2026-01-01T00:00:00Z",
    },
    retention: { metadata_days: 90 },
    content: { captured: true, included: false },
    access: { scopes: ["agent:metadata"] },
  };
}

// The real capabilities document shape for a Metadata grant: no access
// field, external_calls is a boolean, and the content, evidence and replay
// entries are listed but unavailable. Entry names and field types follow
// what the service sends; descriptions and field lists are shortened.
const capability = (available, content, privacyClass, requiredScope, schema, externalCalls) => ({
  available,
  content,
  mutates: false,
  privacy_class: privacyClass,
  required_scope: requiredScope,
  schema,
  external_calls: externalCalls,
});

const METADATA = "agent:metadata";
const WORKFLOW = ["agent:analysis-run", "agent:eval-preview", "agent:eval-write"];
// The scopes each kind of key carries; a sign in's come from its grant.
const START_SCOPES = ["agent:analysis-run", "agent:read"];
const DEBUG_SCOPES = [...WORKFLOW, "agent:read"];
const canStart = (grant) => grant.scopes?.includes("agent:analysis-run") === true;
// What a sign in may ask for, as the service's CLI client allows: Metadata,
// or Debug with any of the workflow permissions.
function grantable(value) {
  if (value === "full") return true;
  const scopes = (value ?? "").split(" ");
  if (new Set(scopes).size !== scopes.length) return false;
  if (scopes.length === 1 && scopes[0] === METADATA) return true;
  return scopes.includes("agent:read") && scopes.every((scope) => scope === "agent:read" || WORKFLOW.includes(scope));
}

// Tools the fixture's MCP endpoint offers, with the service's annotations. A
// Metadata grant sees the agent:metadata ones; a grant with Debug and every
// workflow permission sees all.
const MCP_TOOLS = Object.freeze([
  {
    name: "metergraph_list_classified_workloads",
    title: "List classified Metergraph workloads",
    description: "Synthetic list of classified workloads.",
    inputSchema: { type: "object", properties: { limit: { type: "integer" } }, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    scope: "agent:metadata",
  },
  {
    name: "metergraph_save_evaluation_draft",
    title: "Save an evaluation draft",
    description: "Synthetic save.",
    inputSchema: { type: "object", properties: { draft: { type: "object" } }, required: ["draft"] },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    scope: "agent:eval-write",
  },
  {
    name: "metergraph_start_analysis",
    title: "Start a Metergraph analysis",
    description: "Synthetic start.",
    inputSchema: { type: "object", properties: { selection_reference: { type: "object" } } },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    scope: "agent:analysis-run",
  },
]);

// A start key (Debug with the start grant) is offered content, replay and the
// experiment start too; a Metadata grant sees them listed but unavailable.
export function capabilitiesDocument(provenance, { start = false } = {}) {
  const metadata = (schema) => capability(true, false, "metadata", "agent:metadata", schema, false);
  return {
    schema_version: CONTRACT_VERSION,
    provenance,
    deployment_profile: provenance.deployment_profile,
    deployment_capabilities: ["agent_api", "telemetry", "workspace_settings"],
    agent: {
      workspace_context: metadata("agent-access/workspace-context"),
      capability_discovery: metadata("agent-access/capabilities"),
      routes: metadata("agent-access/routes"),
      usage: metadata("agent-access/usage"),
      usage_aggregates: metadata("agent-access/usage-aggregates"),
      trace_metadata: metadata("agent-access/trace-metadata"),
      report_evidence: capability(false, false, "content", "agent:read", "agent-access/report-evidence", false),
      trace_content: capability(false, true, "content", "agent:read", "trace-debug/trace", false),
      trace_replay: capability(false, false, "replay", "agent:replay", "trace-debug/replay", true),
      experiments: metadata("agent-access/experiments"),
      experiment_estimate: metadata("agent-access/experiment-estimate"),
      experiment: metadata("agent-access/experiment"),
      experiment_cases: capability(start, true, "content", "agent:read", "agent-access/experiment-cases", false),
      experiment_start: {
        ...capability(start, true, "replay", "agent:analysis-run", "agent-access/experiment-start", true),
        mutates: true,
      },
    },
    privacy_classes: {
      content: { description: "Synthetic content class.", fields: ["identifiers", "spans[].content.request.text"] },
      metadata: { description: "Synthetic metadata class.", fields: ["identifiers", "status"] },
      replay: { description: "Synthetic replay class.", fields: ["identifiers", "comparison.replay.output"] },
    },
    contracts: { agent_access: CONTRACT_VERSION, trace_debug: "metergraph.trace-debug/v1" },
    bounds: { max_days: 90, max_rows: 200, max_response_bytes: 5242880, content_included_by_default: false },
  };
}

// Synthetic Metadata read documents in the service's actual field types:
// schema_version is the contract string, latency may be null, cost is a
// number (nullable on traces), counts are integers. Route descriptions,
// constraints and evaluation contracts carry a marker so tests prove they are
// never printed.
const DAY_MS = 24 * 60 * 60 * 1000;

export const USAGE_ROWS = Object.freeze([
  {
    date: "2026-01-02",
    route: "checkout-summary",
    calls: 40,
    cost_usd: 0.0125,
    input_tokens: 12000,
    output_tokens: 3400,
    avg_latency_ms: 820,
    p95_latency_ms: 1900,
    error_calls: 2,
  },
  {
    date: "2026-01-02",
    route: "support-triage",
    calls: 12,
    cost_usd: 0.004,
    input_tokens: 3000,
    output_tokens: 900,
    avg_latency_ms: null,
    p95_latency_ms: null,
    error_calls: 0,
  },
  {
    date: "2026-01-03",
    route: "checkout-summary",
    calls: 25,
    cost_usd: 0.0081,
    input_tokens: 7600,
    output_tokens: 2100,
    avg_latency_ms: 790,
    p95_latency_ms: 1650,
    error_calls: 1,
  },
]);

// Synthetic metadata per usage group: one route carries several prompt IDs.
export const PROMPT_GROUPS = Object.freeze([
  { value: "reply-v3", calls: 40, cost_usd: 0.04, routes: ["checkout-summary"] },
  { value: "reply-v2", calls: 12, cost_usd: 0.012, routes: ["checkout-summary"] },
  { value: "triage=a:b/c", calls: 5, cost_usd: 0.005, routes: ["checkout-summary", "support-triage"] },
]);

// Echoes the metadata pairs a request applied, sorted by key, as the service does.
function metadataEcho(query) {
  if (!query.has("metadata")) return [];
  return Object.entries(JSON.parse(query.get("metadata")))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => ({ key, value }));
}

const PRICED = (calls) => ({
  priced_calls: calls, zero_cost_calls: 0, partial_calls: 0, unpriced_calls: 0, unknown_calls: 0, cost: "exact",
});

// The shared coverage envelope, added only to metadata reads so the existing
// read tests keep exercising a service that does not report coverage.
function metadataCoverage(query, { shape, returned, limit, truncated, matched, totalsScope, ordering = null }) {
  return {
    as_of: new Date().toISOString(),
    requested_window: null,
    effective_window: null,
    filters: { environments: null, metadata: metadataEcho(query) },
    rows: { shape, ordering, returned, limit, truncated, matched },
    next_cursor: null,
    totals_scope: totalsScope,
    completeness: truncated ? "partial" : "complete",
    reasons: truncated ? ["row_limit"] : [],
  };
}

export function usageDocument(provenance, query) {
  const days = Number(query.get("days"));
  const limit = Number(query.get("limit"));
  const window = {
    days,
    since: new Date(Date.now() - days * DAY_MS).toISOString(),
    until: new Date().toISOString(),
  };
  const items = USAGE_ROWS.slice(0, limit).map((row) => ({ ...row }));
  return {
    schema_version: CONTRACT_VERSION,
    provenance,
    window: {
      days,
      since: new Date(Date.now() - days * DAY_MS).toISOString(),
      until: new Date().toISOString(),
    },
    evidence: { sources: ["telemetry"], rows: items.length, complete: true },
    warnings: [],
    days,
    content_included: false,
    ...(query.has("metadata")
      ? {
          coverage: metadataCoverage(query, {
            shape: "top_n",
            returned: items.length,
            limit,
            truncated: USAGE_ROWS.length > limit,
            matched: USAGE_ROWS.length,
            totalsScope: "population",
          }),
        }
      : {}),
    group_by: null,
    truncated: USAGE_ROWS.length > limit,
    items,
  };
}

export function routesDocument(provenance) {
  return {
    schema_version: CONTRACT_VERSION,
    provenance,
    routes: [
      {
        route: "checkout-summary",
        description: "SYNTHETIC_BODY_MARKER description",
        constraints: { max_cost_usd: 0.01, note: "SYNTHETIC_BODY_MARKER constraint" },
        evaluation_contract: { rubric: "SYNTHETIC_BODY_MARKER rubric" },
        evaluation_contract_version: 3,
        evaluation_contract_hash: "sha256:0f1e2d3c4b5a",
        updated_at: "2026-01-01T00:00:00Z",
        calls: 65,
        replay_eligible_calls: 10,
      },
      {
        route: "support-triage",
        description: null,
        constraints: {},
        evaluation_contract: null,
        evaluation_contract_version: null,
        evaluation_contract_hash: null,
        updated_at: "2026-01-01T00:00:00Z",
        calls: 12,
        replay_eligible_calls: 0,
      },
      {
        route: "nightly-digest",
        description: "SYNTHETIC_BODY_MARKER digest",
        constraints: {},
        evaluation_contract: { checks: ["SYNTHETIC_BODY_MARKER"] },
        evaluation_contract_version: "2",
        evaluation_contract_hash: "sha256:a1b2c3d4e5f6",
        updated_at: "2026-01-02T00:00:00.123456+00:00",
        calls: 3,
        replay_eligible_calls: 3,
      },
    ],
  };
}

export const TRACE_ROWS = Object.freeze(
  [
    ["0001", "success", ["checkout-summary"], 0.0031],
    ["0002", "error", ["support-triage"], null],
    ["0003", "success", ["checkout-summary", "support-triage"], 0.0012],
  ].map(([n, status, routes, cost], index) => ({
    id: `7d1c2b3a-0000-4000-8000-00000000${n}`,
    trace_id: `trace-${n}`,
    trace_name: `synthetic trace ${n}`,
    started_at: `2026-01-0${3 - index}T10:00:00Z`,
    last_span_at: `2026-01-0${3 - index}T10:00:05.250000+00:00`,
    span_count: 4,
    input_tokens: 1200,
    output_tokens: 300,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: cost,
    status,
    routes,
    providers: ["example-provider"],
    models: ["example-model-small"],
  })),
);

// Synthetic SDK tags per trace. Rows never carry them; only the echo does.
const TRACE_METADATA = Object.freeze({
  "trace-0001": { prompt_id: "reply-v3", "a=b": "x" },
  "trace-0002": { prompt_id: "reply-v30" },
  "trace-0003": { prompt_id: "" },
});

// The cursor is opaque to the CLI. Here it is "page:OFFSET".
export function tracesDocument(provenance, query) {
  const days = Number(query.get("days"));
  const limit = Number(query.get("limit"));
  const offset = query.has("cursor") ? Number(query.get("cursor").slice(5)) : 0;
  const metadata = query.has("metadata") ? JSON.parse(query.get("metadata")) : {};
  const rows = TRACE_ROWS.filter(
    (row) =>
      (!query.has("status") || row.status === query.get("status")) &&
      (!query.has("route") || row.routes.includes(query.get("route"))) &&
      Object.entries(metadata).every(([key, value]) => TRACE_METADATA[row.trace_id]?.[key] === value),
  );
  const traces = rows.slice(offset, offset + limit).map((row) => ({ ...row }));
  const truncated = offset + limit < rows.length;
  const next = truncated ? `page:${offset + limit}` : null;
  return {
    schema_version: CONTRACT_VERSION,
    provenance,
    window: {
      days,
      since: new Date(Date.now() - days * DAY_MS).toISOString(),
      until: new Date().toISOString(),
    },
    evidence: { sources: ["telemetry"], rows: traces.length, complete: true },
    warnings: [],
    page: { limit, truncated, next_cursor: next },
    content_included: false,
    ...(query.has("metadata")
      ? {
          coverage: metadataCoverage(query, {
            shape: "page",
            returned: traces.length,
            limit,
            truncated,
            matched: null,
            totalsScope: "page",
          }),
        }
      : {}),
    truncated,
    next_cursor: next,
    traces,
  };
}

// GET /v1/agent/usage/aggregates for one metadata.<key> dimension. The null
// group holds the calls without an eligible value, so groups add up to totals.
function syntheticMetadataAggregates(provenance, query) {
  const days = Number(query.get("days"));
  const limit = Number(query.get("limit"));
  const dimension = query.get("group_by");
  // A key no call carries: every call is in the null group.
  const absent = dimension === "metadata.activity_name";
  const groups = absent
    ? [{ value: null, calls: 64, cost_usd: 0.064 }]
    : [...PROMPT_GROUPS, { value: null, calls: 7, cost_usd: 0.007 }].sort((a, b) => b.cost_usd - a.cost_usd);
  const listed = groups.slice(0, limit);
  const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
  const metrics = (calls, cost) => ({
    calls,
    error_calls: 0,
    cost_usd: cost,
    cost_per_call_usd: calls ? cost / calls : null,
    input_tokens: calls * 100,
    output_tokens: calls * 20,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    latency: { avg_ms: 500, p95_ms: 900, p95_method: "histogram_estimate", samples: calls },
  });
  const allCalls = sum(groups, "calls");
  const window = {
    days,
    // The current UTC day so far and the days - 1 whole UTC days before it.
    since: new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - (days - 1) * DAY_MS).toISOString(),
    until: new Date().toISOString(),
    preset: "utc_days",
    until_is_request_time: true,
    timezone: "UTC",
  };
  return {
    schema_version: CONTRACT_VERSION,
    provenance,
    window,
    evidence: { sources: ["calls"], rows: listed.length, complete: listed.length === groups.length },
    warnings: [
      ...(listed.length === groups.length ? [] : [{ code: "truncated", message: "SYNTHETIC_BODY_MARKER" }]),
      ...(absent ? [{ code: "metadata_key_mostly_missing", message: "SYNTHETIC_BODY_MARKER" }] : []),
      { code: "pricing_incomplete", message: "SYNTHETIC_BODY_MARKER" },
    ],
    coverage: {
      ...metadataCoverage(query, {
        ordering: "cost_usd desc, calls desc, group key asc",
        shape: "top_n",
        returned: listed.length,
        limit,
        truncated: listed.length < groups.length,
        matched: groups.length,
        totalsScope: "population",
      }),
      requested_window: { since: window.since, until: window.until, days: window.days },
      effective_window: { since: window.since, until: window.until, days: window.days },
      rows: {
        shape: "top_n", ordering: "cost_usd desc, calls desc, group key asc", returned: listed.length, limit,
        truncated: listed.length < groups.length, matched: groups.length,
      },
      reasons: [
        ...(listed.length < groups.length ? ["row_limit"] : []),
        "metadata_key_missing",
      ],
    },
    completeness: { mode: "top_n", complete: listed.length === groups.length, limit, returned: listed.length },
    totals: { scope: "population", ...metrics(allCalls, sum(groups, "cost_usd")) },
    pricing: PRICED(allCalls),
    attribution: {
      level: "call", cost_basis: "call", per_provider_exact: true, mixed_provider_rows: 0, mixed_model_rows: 0,
    },
    content_included: false,
    metadata_groups: {
      key: dimension.slice("metadata.".length),
      unlisted: {
        other_values: {
          groups: groups.slice(limit).filter((group) => group.value !== null).length,
          calls: sum(groups.slice(limit).filter((group) => group.value !== null), "calls"),
          cost_usd: sum(groups.slice(limit).filter((group) => group.value !== null), "cost_usd"),
        },
        missing_key: {
          calls: sum(groups.filter((group) => group.value === null), "calls"),
          cost_usd: sum(groups.filter((group) => group.value === null), "cost_usd"),
        },
        ineligible_value: { calls: 0, cost_usd: 0 },
      },
    },
    group_by: [dimension],
    items: listed.map((group) => ({
      [dimension]: group.value,
      ...metrics(group.calls, group.cost_usd),
      pricing: PRICED(group.calls),
    })),
  };
}

// Grouped usage replays documents the service returned for one synthetic
// dataset (test/fixtures/usage-aggregates, recorded over HTTP with the MCP
// tool returning the same document). parity.json maps each recorded query to
// its document. The bound workspace and profile replace the recorded ones.
//
// The documents were recorded on one UTC day, and the CLI checks that a window
// ending "now" ends on the UTC day of the request. So every date in them (and
// in the recorded queries) is moved forward by whole days to today: the same
// documents, translated in time, with every UTC-day alignment unchanged.
const AGGREGATE_FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "usage-aggregates");
const readFixture = (name) => fs.readFileSync(path.join(AGGREGATE_FIXTURES, `${name}.json`), "utf8");
const RECORDED_DAY = Date.parse(`${JSON.parse(readFixture("route-today")).window.until.slice(0, 10)}T00:00:00Z`);
const SHIFT_DAYS = Math.round((Math.floor(Date.now() / DAY_MS) * DAY_MS - RECORDED_DAY) / DAY_MS);
const shiftDates = (text) =>
  SHIFT_DAYS === 0
    ? text
    : text.replace(/\b(\d{4})-(\d{2})-(\d{2})(?=T|")/g, (match, year, month, day) =>
      new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)) + SHIFT_DAYS * DAY_MS).toISOString().slice(0, 10));
export const aggregateFixture = (name) => JSON.parse(shiftDates(readFixture(name)));
const AGGREGATE_PARITY = aggregateFixture("parity");

function sameAggregateQuery(recorded, query) {
  const instant = (value) => (value === undefined || value === null ? null : Date.parse(value));
  const list = (value) => (value === undefined ? [] : String(value).split(",")).sort().join(",");
  const many = (key) => [...query.getAll(key)].sort().join(",");
  return (
    [recorded.group_by].flat().join("\u0000") === query.getAll("group_by").join("\u0000") &&
    (recorded.days === undefined ? null : String(recorded.days)) === query.get("days") &&
    instant(recorded.since) === instant(query.get("since")) &&
    instant(recorded.until) === instant(query.get("until")) &&
    String(recorded.limit) === query.get("limit") &&
    JSON.stringify(recorded.metadata === undefined ? null : JSON.parse(recorded.metadata)) ===
      JSON.stringify(query.has("metadata") ? JSON.parse(query.get("metadata")) : null) &&
    ["route", "provider", "model", "environment"].every((key) => list(recorded[key]) === many(key))
  );
}

// A recorded window that ended at request time ends at this replay's request
// time instead, as the service would answer now; only those end times move.
function atRequestTime(doc, until) {
  const days = (since) => (Date.parse(until) - Date.parse(since)) / DAY_MS;
  const coverage = doc.coverage;
  return {
    ...doc,
    window: { ...doc.window, until },
    coverage: {
      ...coverage,
      as_of: until,
      requested_window: { ...coverage.requested_window, until, days: days(coverage.requested_window.since) },
      effective_window: { ...coverage.effective_window, until, days: days(coverage.effective_window.since) },
    },
    completeness: doc.completeness ? { ...doc.completeness, to: until } : doc.completeness,
  };
}

export function usageAggregatesDocument(provenance, query) {
  let entry = AGGREGATE_PARITY.find((recorded) => sameAggregateQuery(recorded.http_query, query));
  // The prior window "to the same elapsed time" ends wherever the current
  // replay ended; match the recorded one by its start and end day.
  let explicitUntil = null;
  if (entry === undefined && query.has("until")) {
    entry = AGGREGATE_PARITY.find((recorded) =>
      recorded.fixture === "compare-prior-same-time" &&
      sameAggregateQuery({ ...recorded.http_query, until: query.get("until") }, query) &&
      recorded.http_query.until.slice(0, 10) === new Date(Date.parse(query.get("until"))).toISOString().slice(0, 10));
    if (entry !== undefined) explicitUntil = new Date(Date.parse(query.get("until"))).toISOString();
  }
  if (entry === undefined) {
    // A metadata grouping without a recorded document: the synthetic one.
    const dimensions = query.getAll("group_by");
    return dimensions.length === 1 && dimensions[0].startsWith("metadata.")
      ? syntheticMetadataAggregates(provenance, query)
      : null;
  }
  let doc = aggregateFixture(entry.fixture);
  if (doc.window.until_is_request_time) doc = atRequestTime(doc, new Date().toISOString());
  if (explicitUntil !== null) doc = atRequestTime(doc, explicitUntil);
  return {
    ...doc,
    provenance: {
      ...doc.provenance,
      workspace_id: provenance.workspace_id,
      deployment_profile: provenance.deployment_profile,
      generated_at: new Date().toISOString(),
    },
  };
}

const READ_DOCUMENTS = {
  "/v1/agent/usage": { name: "usage", build: usageDocument },
  // Grouped usage shares the usage hook, so tests rewrite either the same way.
  "/v1/agent/usage/aggregates": { name: "usage", build: usageAggregatesDocument },
  "/v1/agent/routes": { name: "routes", build: routesDocument },
  "/v1/agent/traces": { name: "traces", build: tracesDocument },
};

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", () => resolve(""));
  });
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

// Experiments, in the service's field types. The case content the dashboard
// and metergraph_get_experiment_cases show never appears in these Metadata
// documents; a stray content field carries a marker so tests prove an
// unknown field is never printed.
export const EXPERIMENT_ID = "3f2b8c1d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const EXPERIMENT_CREATED = "2026-10-14T12:00:00+00:00";

const experimentLink = (origin, workspace, query) =>
  `${origin}/#experiments?${new URLSearchParams({ ...query, workspace }).toString()}`;

function normalizedRequest(payload) {
  return {
    workload_id: payload.workload_id,
    sample: { last_n: payload.sample?.last_n ?? 20, ...(payload.sample?.model ? { model: payload.sample.model } : {}) },
    treatments: payload.treatments.map((arm, index) => ({
      label: arm.label ?? `Treatment ${String.fromCharCode(65 + index)}`,
      provider: arm.provider,
      model: arm.model,
      settings: arm.settings ?? {},
    })),
    tracked_fields: payload.tracked_fields ?? [],
  };
}

function armEstimates(request) {
  return request.treatments.map((arm) => ({ label: arm.label, gateway_model: `${arm.provider}/${arm.model}`, estimate_usd: 0.0123 }));
}

const SAMPLE = (request) => ({ last_n: request.sample.last_n, model: request.sample.model ?? null, cases: 12, models_seen: { "gpt-5.4": 12 } });

export function experimentEstimateDocument(provenance, payload, origin, workspace) {
  const request = normalizedRequest(payload);
  return {
    schema_version: CONTRACT_VERSION, provenance, warnings: [], content_included: false,
    request,
    estimate: {
      estimate_usd: 0.0123 * request.treatments.length, budget_usd: 5, over_budget: false, daily_budget_usd: 20,
      spent_24h_usd: 1.5, daily_budget_exhausted: false, sample: SAMPLE(request), arms: armEstimates(request),
    },
    blocking_reasons: [],
    start: { tool: "metergraph_start_experiment", arguments: request, required_scope: "agent:analysis-run", granted: false },
    metergraph_links: {
      new_experiment: experimentLink(origin, workspace, { workload: request.workload_id, view: "new" }),
      experiments: experimentLink(origin, workspace, { workload: request.workload_id }),
    },
  };
}

export function experimentStartDocument(provenance, payload, origin, workspace) {
  const request = normalizedRequest(payload);
  return {
    schema_version: CONTRACT_VERSION, provenance, warnings: [], content_included: false,
    request,
    experiment: {
      id: EXPERIMENT_ID, status: "queued", terminal: false, workload_id: request.workload_id, error_code: null,
      estimate_usd: 0.0123, budget_usd: 5, sample: SAMPLE(request), arms: armEstimates(request),
    },
    app_url: experimentLink(origin, workspace, { workload: request.workload_id, id: EXPERIMENT_ID }),
    follow: { tool: "metergraph_get_experiment", arguments: { experiment_id: EXPERIMENT_ID }, poll_after_seconds: 15 },
  };
}

const LUNA = { label: "Luna", provider: "openai", model: "gpt-6-luna", settings: { temperature: 0.2 } };

export function experimentListDocument(provenance, query, origin, workspace) {
  const limit = Number(query.get("limit"));
  const workload = query.get("workload_id");
  return {
    schema_version: CONTRACT_VERSION, provenance, warnings: [], content_included: false,
    workload_id: workload,
    page: { limit, truncated: false, next_cursor: null },
    experiments: [{
      id: EXPERIMENT_ID, status: "done", terminal: true, workload_id: workload ?? "summarizeTicket",
      sample: { last_n: 20, model: null, cases: 12 }, arms: [LUNA],
      estimate_usd: 0.0123, budget_usd: 5, spent_usd: 0.004, error_code: null,
      created_at: EXPERIMENT_CREATED, finished_at: EXPERIMENT_CREATED,
      app_url: experimentLink(origin, workspace, { workload: workload ?? "summarizeTicket", id: EXPERIMENT_ID }),
    }],
    metergraph_links: { experiments: experimentLink(origin, workspace, workload ? { workload } : {}) },
  };
}

const STATS = (latency, cost) => ({
  cases: 10, errors: 0, cost_per_call_usd: cost, latency_ms_p50: latency, output_tokens_p50: 40, output_chars_p50: 180,
  json_parse_rate: 1, same_keys_rate: 0.9, empty_or_refused_rate: 0, cut_off_rate: 0, temperature_dropped: 0,
  response_format_dropped: 0, temperature_ignored_with_reasoning: 0,
});

export function experimentSummaryDocument(provenance, status, origin, workspace) {
  const terminal = status === "done" || status === "failed";
  return {
    schema_version: CONTRACT_VERSION, provenance, content_included: false,
    warnings: [{ code: "content_omitted", message: "SYNTHETIC_BODY_MARKER" }],
    experiment: {
      id: EXPERIMENT_ID, status, terminal, workload_id: "summarizeTicket", error_code: null,
      created_at: EXPERIMENT_CREATED, started_at: EXPERIMENT_CREATED, finished_at: terminal ? EXPERIMENT_CREATED : null,
      sample: {
        last_n: 20, model: null, cases: 12, replayed: terminal ? 10 : 0, not_replayable: 2,
        not_replayable_reasons: { tool_messages_unsupported: 2 }, limitations: {},
      },
      tracked_fields: ["$.priority"],
      spend: { estimate_usd: 0.0123, budget_usd: 5, spent_usd: 0.004, reserved_usd: 0, replay_spent_usd: 0 },
      control: {
        model: "gpt-5.4", provider: "openai", settings_seen: { temperature: [0.3] }, models_seen: { "gpt-5.4": 12 },
        summary: STATS(1800, 0.0042),
      },
      arms: [{
        ...LUNA, temperature_ignored_with_reasoning: false,
        summary: STATS(420, 0.0004), control_summary: STATS(1800, 0.0042),
      }],
      app_url: experimentLink(origin, workspace, { workload: "summarizeTicket", id: EXPERIMENT_ID }),
    },
    follow: terminal ? null : { tool: "metergraph_get_experiment", arguments: { experiment_id: EXPERIMENT_ID }, poll_after_seconds: 15 },
    cases: { tool: "metergraph_get_experiment_cases", arguments: { experiment_id: EXPERIMENT_ID }, required_scope: "agent:read", granted: false },
    // Not part of the Metadata contract: never read, never printed.
    case_previews: ["SYNTHETIC_CONTENT_MARKER prompt"],
  };
}
