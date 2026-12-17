import test from "node:test";
import assert from "node:assert/strict";
import { digest, parseAttempts, schema } from "../src/analysis-input.js";

const row = { schema, task: "order-17", id: "a", order: 1, event: "rejected", reason: "invalid_arguments" };
const retry = { schema, task: row.task, id: "b", order: 2, parent: "a", event: "completed" };
const parse = (...rows) => parseAttempts(rows.map(r => JSON.stringify(r)).join("\n"));

test("offline attempts retain pointers after sorting without captured content", () => {
  const data = parse(retry, { ...row, prompt: "sensitive" });
  assert.deepEqual(data.rows.map(r => [r.id, r.record, r.event]), [["a", 2, "rejected"], ["b", 1, "completed"]]);
  assert.ok(!JSON.stringify(data).includes("sensitive"));
  assert.equal(parse(retry).rows[0].missingParent, true);
});

test("reject ambiguous identity, cycles and invalid inputs", () => {
  for (const bad of [row, { ...retry, order: 1 }, { ...retry, parent: "b" },
    { ...retry, order: -1 }, { ...retry, costUsd: -2 }, { ...retry, id: "\n" },
    { ...retry, event: "rejected", before: digest("1"), after: digest("2") }]) {
    assert.throws(() => parse(row, bad));
  }
  assert.throws(() => parse({}));
  assert.throws(() => parseAttempts("{"));
});
