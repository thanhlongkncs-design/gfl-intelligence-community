import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPlannerPreset,
  capturePresetCargo,
  materializeDeparture,
  parsePlannerPreset,
  resolvePlannerDeparture,
} from "../shared/plannerPresets.ts";
import {
  buildInitialPlannerSearchFilters,
  mapPlannerFiltersToCarrierRequests,
  resolvePricesDeparture,
} from "../shared/carrierCore.ts";
const cargo = {
  equipmentType: "40HC" as const,
  containerQuantity: 1,
  cargoGrossWeightKg: 28000,
  cargoGrossWeightUnit: "KG" as const,
  commodityTypeGroup: "FAK",
  isHazardous: true,
  imoClass: "4.2",
  unNumber: "1361",
  serviceMode: "CY/CY" as const,
  priority: "BEST_BALANCE" as const,
  maxTransshipments: 1 as const,
};
const input = {
  name: "DG 40HC – Middle East",
  isDefault: true,
  cargo,
  departure: { days: 0 },
};
test("presets validate cargo, DG, boundaries and exclude unrelated identity", () => {
  assert.equal(parsePlannerPreset(input).departure.days, 0);
  for (const bad of [-1, 0.5, 366, NaN])
    assert.throws(() =>
      parsePlannerPreset({
        ...input,
        departure: { ...input.departure, days: bad },
      }),
    );
  for (const patch of [
    { containerQuantity: 0 },
    { cargoGrossWeightKg: -1 },
    { unNumber: "12A" },
    { imoClass: "7" },
    { imoClass: "1.4S" },
    { imoClass: "3.3" },
    { equipmentType: "45GP" },
    { customerIdentifier: "secret" },
  ])
    assert.throws(() =>
      parsePlannerPreset({ ...input, cargo: { ...cargo, ...patch } }),
    );
  assert.equal(
    parsePlannerPreset({ ...input, cargo: { ...cargo, containerQuantity: 20 } })
      .cargo.containerQuantity,
    20,
  );
  assert.throws(() =>
    parsePlannerPreset({
      ...input,
      cargo: { ...cargo, containerQuantity: 21 },
    }),
  );
  const clean = parsePlannerPreset({
    ...input,
    cargo: { ...cargo, isHazardous: false },
  });
  assert.equal(clean.cargo.imoClass, "");
  assert.equal(clean.cargo.unNumber, "");
  // Prices FAQ: flag only and IMO-only DG presets are valid DGP request modes.
  for (const patch of [
    { imoClass: "", unNumber: "" },
    { imoClass: "3", unNumber: "" },
    { imoClass: "", unNumber: "1263" },
  ])
    assert.equal(
      parsePlannerPreset({ ...input, cargo: { ...cargo, ...patch } }).cargo.isHazardous,
      true,
    );
  assert.deepEqual(
    parsePlannerPreset({
      ...input,
      departure: { days: 0, windowDays: 16, arrivalDays: 34 },
    }).departure,
    { days: 0 },
  );
});
test("UTC day materialization crosses leap/year/timezone boundaries coherently", () => {
  assert.equal(
    materializeDeparture({ days: 1 }, new Date("2028-02-28T23:59:59Z")).etdFrom,
    "2028-02-29",
  );
  assert.equal(
    materializeDeparture({ days: 2 }, new Date("2028-02-28T23:59:59Z")).etdFrom,
    "2028-03-01",
  );
  assert.deepEqual(
    materializeDeparture({ days: 0 }, new Date("2028-02-28T23:59:59Z")),
    { etdFrom: "2028-02-28", etdTo: "", latestEta: "" },
  );
  assert.equal(
    materializeDeparture({ days: 0 }, new Date("2026-12-31T23:30:00-07:00"))
      .etdFrom,
    "2027-01-01",
  );
});
test("UTC calendar days stay stable through daylight-saving transitions", () => {
  assert.deepEqual(
    materializeDeparture({ days: 1 }, new Date("2027-03-13T23:00:00-08:00")),
    { etdFrom: "2027-03-15", etdTo: "", latestEta: "" },
  );
});
test("apply preserves ports and identity; materializes again on search; maps canonical cargo", () => {
  const base = {
    ...buildInitialPlannerSearchFilters("MOCK"),
    polCode: "VNHPH",
    podCode: "DEHAM",
    customerIdentifier: "carrier-only",
  };
  const applied = applyPlannerPreset(
    { ...parsePlannerPreset(input), id: "test" },
    base,
    new Date("2026-12-31T12:00:00Z"),
  );
  assert.equal(applied.polCode, base.polCode);
  assert.equal(applied.customerIdentifier, base.customerIdentifier);
  // "Từ hôm nay" presets stay valid for Schedules; Prices shows the per-API notice.
  const dates = resolvePricesDeparture(applied, new Date("2026-12-31T12:00:00Z"));
  assert.equal(dates.minPricesDate, "2027-01-04");
  assert.equal(dates.tooEarlyForPrices, true);
  assert.equal(applied.etdFrom, "2026-12-31");
  const searched = resolvePlannerDeparture(
    applied,
    new Date("2027-01-01T00:00:00Z"),
  );
  assert.equal(searched.etdFrom, "2027-01-01");
  const request = mapPlannerFiltersToCarrierRequests(searched).rateRequest;
  assert.equal(request.quantity, 1);
  assert.equal(request.imoClass, "4.2");
  assert.equal(request.cargoGrossWeight, 28000);
  assert.ok(!("customerIdentifier" in capturePresetCargo(applied)));
  assert.throws(() =>
    capturePresetCargo({
      ...applied,
      unconfirmedCargoFields: ["containerQuantity"],
    }),
  );
});

test("switching sparse presets resets every owned optional filter and all hidden date bounds", () => {
  const a = {
    ...parsePlannerPreset(input),
    id: "a",
    cargo: {
      ...cargo,
      shippersOwnedContainer: true,
      isNonOperatingReefer: true,
      quoteProductFilter: "QUICK_QUOTES_SPOT" as const,
      carrierFilter: "MAEU",
      maxBudgetPerContainerUsd: 500,
      commodityTypeGroupNumber: 12,
    },
  };
  const b = {
    ...parsePlannerPreset(input),
    id: "b",
    cargo: { ...cargo, isHazardous: false, imoClass: "", unNumber: "" },
  };
  const dirty = applyPlannerPreset(a, {
    ...buildInitialPlannerSearchFilters(),
    polCode: "VNHPH",
    podCode: "DEHAM",
    customerIdentifier: "carrier-identity",
  });
  assert.throws(
    () =>
      applyPlannerPreset(
        { ...b, cargo: { ...b.cargo, containerQuantity: 21 } },
        dirty,
      ),
    /1 đến 20/,
  );
  const clean = applyPlannerPreset(b, {
    ...dirty,
    etdTo: "2026-01-10",
    latestEta: "2026-01-20",
  });
  assert.equal(clean.shippersOwnedContainer, false);
  assert.equal(clean.isNonOperatingReefer, false);
  assert.equal(clean.quoteProductFilter, "ALL");
  assert.equal(clean.carrierFilter, "ALL");
  assert.equal(clean.maxBudgetPerContainerUsd, null);
  assert.equal(clean.commodityTypeGroupNumber, undefined);
  assert.equal(clean.customerIdentifier, "carrier-identity");
  const { scheduleQuery, rateRequest } =
    mapPlannerFiltersToCarrierRequests(clean);
  assert.equal(scheduleQuery.departureEndDate, undefined);
  assert.equal(scheduleQuery.arrivalEndDate, undefined);
  assert.equal(rateRequest.latestArrivalDate, undefined);
  assert.equal(rateRequest.shippersOwnedContainer, false);
  assert.deepEqual(rateRequest.productIdentifiers, [
    "QUICK_QUOTES",
    "QUICK_QUOTES_SPOT",
  ]);
  assert.equal(rateRequest.carrierFilter, "ALL");
  assert.equal(rateRequest.commodityTypeGroupNumber, undefined);
  assert.equal(rateRequest.imoClass, undefined);
});

test("applying a preset clears a stale Prices-only date ('Dùng dd/mm cho giá'): the notice returns, no silent carry-over", () => {
  const now = new Date("2026-12-31T12:00:00Z");
  const before = {
    ...buildInitialPlannerSearchFilters("LIVE", now),
    polCode: "VNHPH",
    podCode: "DEHAM",
    etdFrom: "2027-01-10",
    // Chosen earlier for other dates; later than the preset's "Từ hôm nay".
    pricesEarliestDeparture: "2027-01-20",
  };
  const applied = applyPlannerPreset({ ...parsePlannerPreset(input), id: "today" }, before, now);
  assert.equal(applied.pricesEarliestDeparture, undefined);
  const dates = resolvePricesDeparture(applied, now);
  assert.equal(dates.tooEarlyForPrices, true, "the per-API notice is shown again");
  assert.equal(dates.usesPricesOnlyDate, false);
  const request = mapPlannerFiltersToCarrierRequests(applied).rateRequest;
  assert.notEqual(request.earliestDepartureDate, "2027-01-20", "never the old override");
  assert.equal(request.earliestDepartureDate, applied.etdFrom);
});
