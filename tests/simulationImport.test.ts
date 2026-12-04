import test from "node:test";
import assert from "node:assert/strict";
import {
  readSimulation,
  validateSimulation,
  normalizeSimulation,
} from "../backend/importSimulation.ts";
import { matchApplicableRateForSchedule } from "../shared/oceanDomain.ts";

test("synthetic normalization preserves raw linkage, unknowns, scope, expiry and duplicate provider references", async () => {
  const m = await readSimulation(),
    rows = normalizeSimulation(m);
  assert.equal(rows.flatMap((x) => x.schedules).length, 14);
  assert.equal(rows.flatMap((x) => x.offers).length, 12);
  const normal = rows[0],
    rate = normal.offers[0];
  assert.equal(rate.scheduleId, normal.schedules[0].id);
  assert.equal(rate.offerValidTo, "2026-11-30");
  assert.equal(rate.validFrom, "2026-12-02");
  assert.equal(
    matchApplicableRateForSchedule(
      normal.schedules[0],
      { equipmentType: "40HC", containerQuantity: 2 },
      normal.offers,
    )?.totalEstimatedPrice,
    8200,
  );
  assert.equal(
    matchApplicableRateForSchedule(
      normal.schedules[0],
      { equipmentType: "20GP", containerQuantity: 2 },
      normal.offers,
    ),
    null,
  );
  assert.equal(
    matchApplicableRateForSchedule(
      normal.schedules[0],
      { equipmentType: "40HC", containerQuantity: 1 },
      normal.offers,
    ),
    null,
  );
  assert.equal(
    matchApplicableRateForSchedule(
      normal.schedules[0],
      { equipmentType: "40HC" },
      normal.offers,
    ),
    null,
  );
  assert.equal(rows[2].offers.length, 0);
  assert.equal(rows[3].offers[0].offerValidTo, "2026-11-08");
  assert.ok(rows[6].offers.every((x) => !x.isCompleteComparable));
  assert.equal(rows[7].schedules[0].vesselName, "");
  assert.equal(rows[7].schedules[0].legs[0].imoNumber, "");
  assert.equal(rows[7].schedules[0].cutOffs[0].status, "NOT_IN_SNAPSHOT");
  assert.notEqual(rows[8].schedules[0].id, rows[8].schedules[1].id);
  assert.equal(
    rows[4].vessels[0].payload.transportCalls[1].arrivalDateTime,
    "2026-11-29 14:00",
  );
  assert.equal(
    rows[4].vessels[1].payload.transportCalls[1].arrivalDateTime,
    "2026-12-02 14:00",
  );
  assert.equal(rows[11].schedules.length, 0);
  assert.equal(rows[11].offers.length, 0);
  assert.deepEqual(
    m,
    await readSimulation(),
    "normalization must not mutate source",
  );
});

test("versioned simulation validator fails closed for malformed, ambiguous, LIVE and cross-source data", async () => {
  const original = await readSimulation();
  const mutations: ((m: any) => void)[] = [
    (m) => (m.sourceMode = "LIVE"),
    (m) => (m.version = "unknown"),
    (m) => (m.scenarios[0].rfq.extracted.quantity = "0"),
    (m) =>
      (m.scenarios[0].adapterEnvelope.carrierSchedules.response.schedules[0].etaLocal =
        "2027-02-30 14:00"),
    (m) =>
      (m.scenarios[0].adapterEnvelope.carrierPrices.response.offers[0].unitPrice =
        -1),
    (m) =>
      (m.scenarios[0].adapterEnvelope.carrierPrices.response.offers[0].scheduleSourceKey =
        "SIM-002-S1"),
    (m) =>
      (m.scenarios[0].adapterEnvelope.carrierPrices.response.offers[0].carrierCode =
        "MAEU"),
    (m) =>
      (m.scenarios[0].adapterEnvelope.carrierPrices.response.offers[0].containerQuantity = 99),
    (m) =>
      (m.scenarios[0].customer.sourceKey = m.scenarios[1].customer.sourceKey),
    (m) =>
      (m.scenarios[0].adapterEnvelope.carrierSchedules.request.polCode =
        "VNSGN"),
    (m) => (m.scenarios[0].unexpected = "unvalidated"),
    (m) =>
      (m.scenarios[0].adapterEnvelope.carrierSchedules.response.schedules[0].cutoffLocal =
        "2026-12-03 10:00"),
    (m) =>
      (m.scenarios[4].adapterEnvelope.monitoringEvents[0].newEtaLocal =
        "2026-11-20 10:00"),
    (m) =>
      (m.scenarios[0].adapterEnvelope.carrierPrices.response.offers[0].unitPrice = 1.001),
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(original);
    mutate(changed);
    assert.throws(() => validateSimulation(changed));
  }
});
