import test from "node:test";
import assert from "node:assert/strict";
import { findContextWatch, hasSameRequest, isInWatchContext, type WatchRow } from "../shared/watchContext.ts";

const sailing = "SCH-1";
const row = (over: Partial<WatchRow>): WatchRow => ({
  id: over.id ?? "m",
  state: "ACTIVE",
  target_kind: "ITINERARY",
  rfq_id: null,
  customer_id: null,
  is_creator: true,
  baseline: { scheduleId: sailing },
  ...over,
});

test("Planner watch matching respects the request/customer context, never the sailing alone", () => {
  const customerA = row({ id: "A", rfq_id: "rfq-A", customer_id: "cust-A", is_creator: true });
  const customerB = row({ id: "B", rfq_id: "rfq-B", customer_id: "cust-B", is_creator: true });
  const mine = row({ id: "P" });
  const rows = [customerA, mine];

  // Customer B's Planner context has no watch yet: Customer A's watch of the same sailing is not "saved" there.
  assert.equal(findContextWatch(rows, { scheduleId: sailing, rfqId: "rfq-B" }), undefined);
  assert.equal(findContextWatch([customerA, customerB], { scheduleId: sailing, rfqId: "rfq-B" })?.id, "B");
  assert.equal(findContextWatch([customerA, customerB], { scheduleId: sailing, rfqId: "rfq-A" })?.id, "A");
  // No request: only the caller's own private watch counts, not a request-bound one.
  assert.equal(findContextWatch(rows, { scheduleId: sailing, rfqId: null })?.id, "P");
  assert.equal(findContextWatch([customerA], { scheduleId: sailing, rfqId: undefined }), undefined);
  // Rows the caller did not create (workspace-owned/legacy contextless) are not "mine saved".
  assert.equal(findContextWatch([row({ id: "W", is_creator: false })], { scheduleId: sailing }), undefined);
  // Customer-bound watches without a request never match a request-less Planner.
  assert.equal(isInWatchContext(row({ customer_id: "cust-A" }), null), false);
  // Explicit id (watchlist panel, history) bypasses the sailing context but still requires an ACTIVE watch.
  assert.equal(findContextWatch(rows, { scheduleId: "other", monitorId: "A" })?.id, "A");
  assert.equal(findContextWatch([row({ id: "A", state: "CLOSED" })], { scheduleId: sailing, monitorId: "A" }), undefined);
  // Paused/closed watches and route requirements are never an itinerary toggle target.
  assert.equal(findContextWatch([row({ state: "PAUSED" })], { scheduleId: sailing }), undefined);
  assert.equal(findContextWatch([row({ target_kind: "ROUTE_REQUIREMENT" })], { scheduleId: sailing }), undefined);
});

test("the same sailing priced for other cargo/equipment/DG/product is another watch", () => {
  const forty = { equipmentType: "40HC", quantity: 1, productType: "QUICK_QUOTES", cargoGrossWeightKg: 20000 } as const;
  const twenty = { ...forty, equipmentType: "20GP" } as const;
  const dg = { ...forty, imoClass: "4.2", unNumber: "1361", isHazardous: true } as const;
  const base = { id: "A", state: "ACTIVE", target_kind: "ITINERARY", rfq_id: null, customer_id: null, is_creator: true };
  const w40 = { ...base, id: "w40", baseline: { scheduleId: sailing, request: { ...forty, receiptType: "CY", deliveryType: "CY" } } };
  const w20 = { ...base, id: "w20", baseline: { scheduleId: sailing, request: { ...twenty, receiptType: "CY", deliveryType: "CY" } } };
  const plain = { ...base, id: "plain", baseline: { scheduleId: sailing } };
  const rows = [w40, w20, plain];
  assert.equal(findContextWatch(rows, { scheduleId: sailing, request: forty as any })?.id, "w40");
  assert.equal(findContextWatch(rows, { scheduleId: sailing, request: twenty as any })?.id, "w20");
  assert.equal(findContextWatch(rows, { scheduleId: sailing, request: dg as any }), undefined, "DG is not saved yet");
  assert.equal(findContextWatch(rows, { scheduleId: sailing, request: null })?.id, "plain", "unconfirmed cargo only matches a watch without a request");
  assert.equal(findContextWatch([w40], { scheduleId: sailing, request: null }), undefined);
  assert.equal(hasSameRequest(w40 as any, { ...forty, receiptType: "CY", deliveryType: "CY" } as any), true);
  // Key order and defaults do not matter (same normalization as the server's stored request).
  assert.equal(hasSameRequest(w40 as any, { quantity: 1, productType: "QUICK_QUOTES", equipmentType: "40HC", cargoGrossWeightKg: 20000 } as any), true);
});
