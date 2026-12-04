import test from "node:test";
import assert from "node:assert/strict";
import { AI_PROPOSAL_CAPABILITIES, AI_PROPOSAL_KINDS } from "../shared/aiProposals.ts";
import { discoveryRefs, lookupCall, lookupDescriptions, lookupItemSchema, readCapabilities, recordKinds } from "../backend/copilotDiscovery.ts";

const id = "22222222-2222-4222-8222-222222222222";

test("read registrations generate the advertised tool schema and match strict execution inputs", () => {
  const samples = {
    FIND_LOCATION: { query: "VNHPH" },
    FIND_SHIPMENT: { query: "DEMO shipment" },
    FIND_RECORDS: { kind: "rfq", recordId: id, unquoted: true },
    READ_RECORD: { recordId: id, equipment: "40HC", offset: 2, scheduleId: "saved-route" },
  } satisfies Record<keyof typeof readCapabilities, object>;
  assert.deepEqual(lookupItemSchema.properties.tool.enum, Object.keys(readCapabilities));
  for (const [tool, sample] of Object.entries(samples)) {
    const registered = readCapabilities[tool as keyof typeof readCapabilities];
    assert.ok(lookupDescriptions.includes(`${tool}(`));
    assert.equal(lookupCall.safeParse({ tool, ...sample }).success, true);
    for (const field of registered.parameters)
      assert.ok(field in lookupItemSchema.properties);
    for (const field of registered.required)
      assert.equal(lookupCall.safeParse({ tool, ...sample, [field]: undefined }).success, false);
  }
  for (const candidate of [
    { tool: "FIND_LOCATION", query: "VNHPH", offset: 2 },
    { tool: "FIND_RECORDS", kind: "customer", status: "ISSUED" },
    { tool: "FIND_RECORDS", kind: "quote", unquoted: true },
    { tool: "FIND_RECORDS", kind: "rfq", query: "name", url: "/outside" },
    { tool: "READ_RECORD", recordId: id, offset: 1001 },
    { tool: "READ_RECORD", recordId: "invented" },
    { tool: "RFQ_EDIT", recordId: id },
  ]) assert.equal(lookupCall.safeParse(candidate).success, false, JSON.stringify(candidate));
});

test("all staff-confirmed capabilities are advertised separately and use registered operational targets", () => {
  assert.equal(AI_PROPOSAL_KINDS.length, 16);
  assert.deepEqual(AI_PROPOSAL_KINDS, Object.keys(AI_PROPOSAL_CAPABILITIES));
  for (const [kind, registration] of Object.entries(AI_PROPOSAL_CAPABILITIES)) {
    assert.equal(lookupItemSchema.properties.tool.enum.some(tool => tool === kind), false);
    assert.ok(registration.description.trim());
    for (const target of registration.targets) {
      assert.ok(recordKinds.includes(target));
      assert.ok(discoveryRefs({ id, kind: target, label: "Synthetic record" }));
    }
  }
});
