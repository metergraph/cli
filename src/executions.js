// Trusted server-side integration. Build a fresh allowlisted projection,
// never serialize a caller's object or send individual task labels.
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function requireValid(ok) {
  if (!ok) throw new TypeError("Check execution identity, scope, consent and verifier evidence.");
}

export function executionReceipt({monitor, execution, route, environment, finishedAt, field, consent, attempts}) {
  requireValid([monitor, execution].every(s => typeof s === "string" && uuid.test(s)) &&
    typeof route === "string" && route.length && route.length <= 500 && route.trim() === route && !route.includes("\0") &&
    ["production","prod"].includes(environment) && Number.isSafeInteger(finishedAt) && finishedAt > 0 && finishedAt < 1e13 &&
    ["success","slot","quantity"].includes(field) && typeof consent === "boolean");
  const body = {version:1, monitor, execution, route, environment, finishedAt, field, consent};
  if (!consent) return body;
  requireValid(Array.isArray(attempts) && attempts.length && attempts.length <= 64);
  const actions = new Map();
  body.attempts = Array.from(attempts, ({action, verified, actual, expected}) => {
    requireValid(typeof action === "string" && action.length && (typeof verified === "boolean" || verified === null));
    if (!actions.has(action)) actions.set(action,actions.size);
    const step = {action:actions.get(action), verified};
    if (field !== "success") {
      const typed = x => field === "slot" ? typeof x === "string" : Number.isSafeInteger(x);
      step.matched = expected == null || actual == null ? null : typed(expected) && actual === expected;
      requireValid(expected == null || typed(expected));
    }
    return step;
  });
  return body;
}

// Call only after opt-in. Reuse the same event on transport retries.
export async function reportExecution(event, {ingestUrl, token}) {
  const url = new URL(ingestUrl);
  requireValid(!url.username && !url.password && !url.search && !url.hash &&
    /^\/v1\/ingest\/?$/.test(url.pathname) && typeof token === "string" && token.trim() &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(url.hostname))));
  url.pathname = "/v1/ingest/executions";
  const response = await fetch(url, {
    method:"POST", redirect:"error", signal:AbortSignal.timeout(5000),
    headers:{"Content-Type":"application/json",Authorization:"Bearer " + token},
    body:JSON.stringify(executionReceipt(event))
  });
  await response.body?.cancel();
  if (response.status !== 202) throw new Error("Execution receipt rejected (HTTP " + response.status + ").");
  return {received:true};
}
