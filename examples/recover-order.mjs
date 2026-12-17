// Trusted offline example for "analyze --sample". One process per trial.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

const hash = x => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const request = JSON.parse(readFileSync(0,"utf8"));
assert.equal(request.schema,"metergraph.trial/v1");
assert.equal(request.task,"order-17");
assert.equal(request.attempt,"call-2");
assert.equal(request.field,"quantity");
assert.ok(["repeat","recount"].includes(request.strategy));

// Restore a two-item order. The old strategy retries the rejected value.
// Verify the resulting reservation against the actual order lines.
const lines = ["A","B"];
const reservations = [];
const before = hash({lines,reservations});
const quantity = request.strategy === "repeat" ? 0 : lines.length;
if (Number.isSafeInteger(quantity) && quantity > 0) reservations.push(quantity);

const failed = reservations.length === 1 && reservations[0] === lines.length
  ? [] : [hash("one reservation covering the order")];
console.log(JSON.stringify({
  trial:request.trial, before, after:hash({lines,reservations}),
  action:hash(["reserve",{quantity}]), suite:hash("order check v1"),
  value:quantity, complete:true, failed,
  modelCalls:0, costUsd:0, effects:["reserve"]
}));
