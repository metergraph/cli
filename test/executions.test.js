import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { executionReceipt, reportExecution } from "metergraph-cli/executions";

const event = {
  monitor:randomUUID(), execution:randomUUID(), route:"book", environment:"production", field:"slot",
  consent:true, finishedAt:Date.now(), private:"private",
  attempts:["wrong","wrong","correct"].map(action=>({
    action, actual:action, expected:"correct", verified:action==="correct"
  }))
};

test("projects only aliases, independent verification and local matches",()=>{
  const receipt = executionReceipt(event);
  assert.deepEqual(receipt.attempts,[
    {action:0,matched:false,verified:false},{action:0,matched:false,verified:false},
    {action:1,matched:true,verified:true}
  ]);
  assert.doesNotMatch(JSON.stringify(receipt),/private|wrong|correct/);
  assert.ok(!Object.hasOwn(executionReceipt({...event,consent:false}),"attempts"));
  const attempts = [{action:"test",verified:null}];
  assert.equal(executionReceipt({...event,attempts}).attempts[0].matched,null);
  assert.deepEqual(executionReceipt({...event,field:"success",attempts}).attempts,[{action:0,verified:null}]);
  for (const invalid of [{consent:undefined},{attempts:[]},{attempts:Array(65).fill(attempts[0])},
    {attempts:[{action:"test",verified:1}]},{environment:"local"},{execution:"not-an-id"}]) {
    assert.throws(()=>executionReceipt({...event,...invalid}));
  }
});

test("only explicit telemetry uses the fixed endpoint, no redirects",async t=>{
  let sent;
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    sent = {url:url.href,options};
    return new Response(null,{status:202});
  });
  for(const ingestUrl of ["http://example.com/v1/ingest","https://example.com/elsewhere","https://example.com/v1/ingest?k=v"]) {
    await assert.rejects(reportExecution(event,{ingestUrl,token:"fixture"}));
  }
  assert.equal(sent,undefined);
  await reportExecution(event,{ingestUrl:"https://example.com/v1/ingest",token:"fixture"});
  assert.equal(sent.url,"https://example.com/v1/ingest/executions");
  assert.equal(sent.options.redirect,"error");
  assert.deepEqual(JSON.parse(sent.options.body),executionReceipt(event));
});
