import test from "node:test";
import assert from "node:assert/strict";
import { digest, parseAttempts, schema } from "../src/analysis-input.js";
import { detect } from "../src/analysis-detect.js";
const analyze = (...rows) => detect(parseAttempts(JSON.stringify(rows)).rows);
const call = (id, name = "check") => ({ id, function: { name, arguments: '{"text":"secret"}' } });
const send = (...tools) => ({ role: "assistant", tool_calls: tools });
const result = (id, value) => ({ role: "tool", tool_call_id: id, content: JSON.stringify(value) });

test("recorder histories fold once by trace, preserve the last tool receipt and reject forks", () => {
  const recorded = (messages, message) => ({ trace_id:"private-id", request:{messages}, response:{choices:[{message}]} });
  const first = recorded([],send(call("a")));
  const second = recorded([send(call("a")), result("a",{ok:false})],send(call("b")));
  const third = recorded([...second.request.messages, send(call("b")), result("b",{ok:true})],{role:"assistant"});
  const rows = analyze(third,first,second);
  assert.deepEqual(rows.map(r=>r.outcome),["tool_error","tool_ok"]);
  assert.equal(rows[1].afterFailure,"call-1");
  assert.equal(rows[1].record,1);
  assert.doesNotMatch(JSON.stringify(rows),/private-id/);
  assert.throws(() => analyze(first,recorded([],send(call("other")))));
  assert.equal(analyze(first)[0].outcome,"missing_result");
  assert.equal(parseAttempts(JSON.stringify({...first,trace_id:null})).unlinked,1);
});

test("parallel calls join by ID and tolerate reversed results and missing observations", () => {
  const rows = analyze({ messages: [send(call("1"), call("2"), call("3")), result("2",{ok:true}), result("1",{ok:false})] });
  assert.deepEqual(rows.map(r => r.outcome), ["tool_error", "tool_ok", "missing_result"]);
  assert.deepEqual(rows.map(r => r.step), [3, 2, 1]);
  assert.ok(rows.every(r => !r.parent && r.verdict === "unavailable"));
  assert.ok(!JSON.stringify(rows).includes("secret"));
  assert.throws(() => analyze({ messages: [send(call("1"), call("1"))] }));
  assert.throws(() => analyze({ messages: [send(call("1")), result("1",{}), result("1",{})] }));
});

test("text alone, orphan and ambiguous tool output do not prove execution", () => {
  const native = {schema: "metergraph.replay-trace/v1", request:{messages:[]}, response:{text:"ok"}};
  const rows = analyze(native, { messages:[result("orphan",{ok:true})] },
    {messages:[send(call("1")), result("1",{ok:true,error:"conflict"})]});
  assert.deepEqual(rows.map(r => r.outcome), ["missing_result", "unknown", "unknown"]);
});

test("intentional polling stays a successful operation, no implied task pass", () => {
  const rows = analyze({ messages: [send(call("1")), result("1",{ok:true}), send(call("2")), result("2",{ok:true})] });
  assert.equal(rows[1].outcome,"tool_ok");
  assert.deepEqual(rows[1].findings,["repeated_action"]);
  assert.equal(rows[1].verdict,"unavailable");
});

const suite=digest("suite"), after=digest("next"), before=digest("initial");
const receipt = { state:after, run:digest("run"), suite, original:[digest("A")], failed:[digest("A"),digest("B")], complete:true };
const applied = { schema, task:"t", id:"a", order:1, event:"applied", before, after, suite, receipt };

test("fresh tests report both outstanding and additional failures", () => {
  const [r] = analyze(applied);
  assert.deepEqual(r.tests,{remaining:1,resolved:0,added:1});
  assert.equal(r.verdict,"fail");
  assert.deepEqual(r.findings,["new_failing_tests","still_failing"]);
  assert.equal(analyze({...applied, receipt:{...receipt,failed:[]}})[0].verdict,"unavailable");
  assert.equal(analyze({...applied, receipt:{...receipt,failed:[],countsMatch:true}})[0].verdict,"pass");
});

test("stale, duplicated and partial results cannot establish success", () => {
  for (const change of [{state:before},{suite:before},{complete:false},{run:undefined},{original:undefined}]) {
    const [r] = analyze({...applied, receipt:{...receipt,...change}});
    assert.equal(r.verdict,"unavailable");
    assert.equal(r.tests, undefined);
  }
  assert.ok(analyze(applied, {...applied, id:"b",order:2}).every(r=>r.outcome==="unverified_receipt"));
  const [r] = analyze({...applied, after:before, event:"rejected",editor:"No change. secret"});
  assert.equal(r.outcome,"noop");
  assert.equal(r.stage,"not_run");
  assert.equal(r.tests,undefined);
  assert.ok(!JSON.stringify(r).includes("secret"));
});

test("different starts and unknown timeout effects are explicit", () => {
  const base = { ...applied, action:digest("same"), event:"timeout" };
  const rows = analyze(base, {...base, before:after, id:"b",order:2,parent:"a"});
  assert.ok(rows.every(r=>r.verdict==="unavailable"));
  assert.ok(rows[1].findings.includes("repeated_action"));
  assert.ok(!rows[1].findings.includes("repeated_same_start"));
});
