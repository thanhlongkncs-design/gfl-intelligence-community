import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";

const manifestPath = fileURLToPath(
  new URL("../seed-data/simulation/gfl_api_simulation_scenarios_v1.json", import.meta.url),
);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

test("API simulation v1 is explicitly TEST/MOCK source material, not a DB import manifest", () => {
  assert.equal(manifest.version, "gfl-api-simulation-scenarios-v1");
  assert.equal(manifest.classification, "SIMULATED_ADAPTER_CONTRACT_NOT_DIRECT_DB_IMPORT");
  assert.equal(manifest.dataKind, "TEST");
  assert.equal(manifest.sourceMode, "MOCK");
  assert.equal(manifest.scenarios.length, 12);

  const scan = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value)) {
      if (["sourceMode", "dataKind", "data_kind", "data_mode"].includes(key)) {
        assert.notEqual(entry, "LIVE", `synthetic fixture contains LIVE ${key}`);
      }
      scan(entry);
    }
  };
  scan(manifest);
});

test("API simulation v1 identities and rate-to-schedule evidence are unambiguous", () => {
  const ids = new Set<string>();
  const scenarios = new Set<string>();
  let schedulesCount = 0;
  let ratesCount = 0;
  const reserve = (id: unknown) => {
    assert.equal(typeof id, "string");
    assert.ok((id as string).length > 0);
    assert.ok(!ids.has(id as string), `duplicate fixture sourceKey ${id}`);
    ids.add(id as string);
  };
  for (const scenario of manifest.scenarios) {
    assert.ok(!scenarios.has(scenario.scenarioId), `duplicate scenario ${scenario.scenarioId}`);
    scenarios.add(scenario.scenarioId);
    assert.ok(scenario.customer?.name);
    assert.ok(scenario.rfq?.subject);
    assert.ok(Array.isArray(scenario.expectedChecks) && scenario.expectedChecks.length > 0);
    assert.equal(typeof scenario.expectedQuoteAllowed, "boolean");
    reserve(scenario.customer.sourceKey);
    reserve(scenario.rfq.sourceKey);

    const schedules = scenario.adapterEnvelope.carrierSchedules.response.schedules;
    const offers = scenario.adapterEnvelope.carrierPrices.response.offers;
    assert.ok(Array.isArray(schedules));
    assert.ok(Array.isArray(offers));
    const scheduleKeys = new Set<string>();
    for (const schedule of schedules) {
      reserve(schedule.sourceKey);
      scheduleKeys.add(schedule.sourceKey);
      schedulesCount++;
    }
    for (const offer of offers) {
      reserve(offer.sourceKey);
      assert.ok(
        scheduleKeys.has(offer.scheduleSourceKey),
        `rate ${offer.sourceKey} has no source schedule in ${scenario.scenarioId}`,
      );
      ratesCount++;
    }
  }
  assert.equal(schedulesCount, 14);
  assert.equal(ratesCount, 12);
  for (const key of ["normal-flow", "missing-quantity", "expired-offer", "eta-change", "currency-and-scope", "duplicate-provider-reference", "stale-rfq-revision", "provider-http-failure"]) {
    assert.ok(manifest.scenarios.some((x: { category: string }) => x.category === key), `missing scenario ${key}`);
  }
});
