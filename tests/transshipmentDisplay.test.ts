import test from "node:test";
import assert from "node:assert/strict";
import {
  formatTransshipment,
  formatTransshipmentPort,
  buildCustomerQuoteDraft,
} from "../shared/shipmentInsights.ts";
import {
  readSimulation,
  normalizeSimulation,
} from "../backend/importSimulation.ts";
import { matchApplicableRateForSchedule } from "../shared/oceanDomain.ts";

test("transshipment display preserves count and distinguishes known, partial and absent ports", () => {
  for (const port of [undefined, "", "   "]) {
    const schedule = {
      transshipmentCount: 2,
      transshipmentPort: port,
      transshipmentLocode: port,
    };
    assert.equal(
      formatTransshipment(schedule),
      "2 chuyển tải (Cảng chưa xác định)",
    );
    assert.equal(
      formatTransshipment(schedule, "en"),
      "2 transshipments (Port not provided)",
    );
  }
  assert.equal(
    formatTransshipmentPort({ transshipmentPort: "Singapore" }),
    "Singapore",
  );
  assert.equal(
    formatTransshipmentPort({ transshipmentLocode: "SGSIN" }),
    "SGSIN",
  );
  assert.equal(
    formatTransshipmentPort({
      transshipmentPort: "  Singapore ",
      transshipmentLocode: "SGSIN",
    }),
    "Singapore",
  );
  assert.equal(
    formatTransshipment({ transshipmentCount: 0 }),
    "Đi thẳng (0 chuyển tải)",
  );
  assert.equal(
    formatTransshipment({ transshipmentCount: 0 }, "en"),
    "Direct (0 transshipments)",
  );
});

test("customer quotation text retains known transshipments and truthful unknown ports in both languages", async () => {
  const data = normalizeSimulation(await readSimulation())[0];
  const schedule = data.schedules[0],
    original = structuredClone(schedule);
  const rate = matchApplicableRateForSchedule(
    schedule,
    { equipmentType: "40HC", containerQuantity: 2 },
    data.offers,
  )!;
  assert.ok(rate);
  for (const lang of ["vi", "en"] as const) {
    const draft = buildCustomerQuoteDraft({
      schedule,
      rate,
      lang,
      markupPerContainer: 0,
      formatDate: (v) => v,
    });
    assert.match(
      draft.body,
      lang === "vi"
        ? /1 chuyển tải \(Cảng chưa xác định\)/
        : /1 transshipment \(Port not provided\)/,
    );
    assert.doesNotMatch(draft.body, /undefined|NaN/);
    assert.equal(draft.sellTotal, 8200);
    assert.ok(draft.warningsVi.some((s) => s.includes("DEMO")));
    const known = buildCustomerQuoteDraft({
      schedule: { ...schedule, transshipmentPort: "Singapore" },
      rate,
      lang,
      markupPerContainer: 0,
      formatDate: (v) => v,
    });
    assert.match(known.body, /Singapore/);
  }
  assert.deepEqual(
    schedule,
    original,
    "display formatting must not alter source count, ports or itinerary legs",
  );
  assert.equal(data.offers[0].offerValidTo, "2026-11-30");
});
