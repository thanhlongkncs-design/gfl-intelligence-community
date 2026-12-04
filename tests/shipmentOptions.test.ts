/** B2.2 — one option list: Schedules routes ∪ Prices offer routings (shared/shipmentOptions.ts). */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildShipmentOptions,
  optionSourceOf,
  PRICES_ROUTE_ID_PREFIX,
  actionableRateFor,
  quoteRateFor,
  selectQuotableRate,
} from "../shared/shipmentOptions.ts";
import { formatOptionTime } from "../shared/intelligence.ts";
import { buildRoutingProductPrices } from "../shared/offerPricePresentation.ts";
import { matchApplicableRateForSchedule } from "../shared/oceanDomain.ts";
import { availabilityForSchedule, explicitReferenceHolds, isUnknownVessel, matchOfferAcrossSchedules, vesselDisplayName } from "../shared/sourceMatching.ts";
import { computeRouteIntelligence } from "../shared/intelligence.ts";
import { buildRouteRecommendation } from "../shared/shipmentInsights.ts";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";
import { ProvenanceRegistry } from "../backend/provenance.ts";
import {
  normalizeHapagOfferResponse,
} from "../backend/carriers/hapagLloydPricesAdapter.ts";
import { normalizeHapagPointToPointResponse } from "../backend/carriers/hapagLloydScheduleAdapter.ts";
import {
  demoPlannerPrices,
  demoPlannerSchedules,
  demoShiftDaysFor,
  demoTimelineExtracted,
  isUntouchedSeededRequest,
  rebaseDemoRecord,
  shiftDateText,
} from "../backend/carriers/demoPlannerData.ts";
import { syntheticCarrierFixture } from "./fixtures/b2Live.ts";
import type {
  DemoFreightRateOffer,
  EquipmentRateBreakdown,
  NormalizedOfferLeg,
  OfferDepartureAvailability,
  ScheduleOption,
  TransportLeg,
} from "../shared/types.ts";

const sLeg = (p: Partial<TransportLeg> = {}): TransportLeg => ({
  legSequence: 1,
  role: "DIRECT",
  vesselName: "SYNTHETIC EXPRESS",
  imoNumber: "9321483",
  voyageNumber: "045W",
  polCode: "VNHPH",
  polName: "Hai Phong",
  podCode: "SAJED",
  podName: "Jeddah",
  etd: "2026-11-21 03:00",
  etdTimezone: "UTC+7",
  eta: "2026-12-05 05:00",
  etaTimezone: "UTC+3",
  transitDays: 14,
  modeOfTransport: "VESSEL",
  carrierServiceCode: "RG1",
  ...p,
});

const oLeg = (p: Partial<NormalizedOfferLeg> = {}): NormalizedOfferLeg => ({
  sequenceNumber: 1,
  modeOfTransport: "VESSEL",
  departureLocode: "VNHPH",
  arrivalLocode: "SAJED",
  departureDateTime: "2026-11-20T20:00:00Z",
  arrivalDateTime: "2026-12-05T02:00:00Z",
  vesselName: "SYNTHETIC EXPRESS",
  vesselImoNumber: "9321483",
  scheduleVoyageNumber: "045W",
  carrierServiceName: "RG1",
  ...p,
});

const schedule = (legs: TransportLeg[], p: Partial<ScheduleOption> = {}): ScheduleOption =>
  ({
    id: "S1",
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    sourceMode: "LIVE",
    legs,
    pol: { unlocode: "VNHPH", name: "Hai Phong" },
    pod: { unlocode: "SAJED", name: "Jeddah" },
    etd: legs[0].etd,
    etdTimezone: legs[0].etdTimezone,
    eta: legs.at(-1)!.eta,
    etaTimezone: legs.at(-1)!.etaTimezone,
    transitDays: 14,
    transshipmentCount: legs.length - 1,
    cutOffs: [],
    ...p,
  }) as ScheduleOption;

const breakdown = (sea: number): EquipmentRateBreakdown => ({
  equipmentType: "40HC",
  currency: "USD",
  oceanFreight: sea,
  comparableUnitRate: sea,
  charges: [
    {
      code: "SEA",
      name: "Ocean freight",
      category: "OCEAN_FREIGHT",
      amount: sea,
      currency: "USD",
      basis: "PER_CONTAINER",
      includedInComparableTotal: true,
      seaFreightIndicator: true,
    },
  ],
});

const offer = (legs: NormalizedOfferLeg[], p: Partial<DemoFreightRateOffer> = {}): DemoFreightRateOffer =>
  ({
    id: "O1",
    scheduleId: "",
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    sourceProvider: "HLCU_LIVE_API",
    sourceMode: "LIVE",
    polCode: "VNHPH",
    podCode: "SAJED",
    receiptTypeAtOrigin: "CY",
    deliveryTypeAtDestination: "CY",
    placeOfReceiptDate: legs[0]?.departureDateTime,
    productType: "QUICK_QUOTES",
    productLabel: "Quick Quotes",
    currency: "USD",
    rateBasisLabel: "/ cont",
    validFrom: "2026-11-01",
    validTo: "2026-12-31",
    minQuantity: 1,
    maxQuantity: 20,
    isCompleteComparable: true,
    conditionsAndExclusions: [],
    equipmentRates: { "40HC": breakdown(1800) },
    legs,
    ...p,
  }) as DemoFreightRateOffer;

const criteria = { equipmentType: "40HC" as const, containerQuantity: 2, quoteProductFilter: "ALL" as const };
const prices = (s: ScheduleOption, r: ReturnType<typeof buildShipmentOptions>, availability?: OfferDepartureAvailability[]) =>
  buildRoutingProductPrices(s, criteria, r.offers, availability, r.options);

test("matched: an offer linked by per-leg evidence stays on its schedule (no extra option)", () => {
  const r = buildShipmentOptions([schedule([sLeg()])], [offer([oLeg()])]);
  assert.equal(r.options.length, 1);
  assert.equal(r.offers[0].scheduleId, "");
  assert.equal(optionSourceOf(r.options[0], prices(r.options[0], r)), "MATCHED");
});

test("Prices-only: an offer without a schedule is a full option built from its legs", () => {
  const r = buildShipmentOptions([], [offer([oLeg()])]);
  assert.equal(r.options.length, 1);
  const route = r.options[0];
  assert.ok(route.id.startsWith(PRICES_ROUTE_ID_PREFIX));
  assert.equal(route.routeSource, "PRICES");
  assert.equal(route.vesselName, "SYNTHETIC EXPRESS");
  assert.equal(route.voyageNumber, "045W");
  assert.equal(route.legs[0].imoNumber, "9321483");
  assert.equal(route.legs[0].carrierServiceName, "RG1");
  // Offer instants stay UTC; nothing is converted to a guessed port offset.
  assert.equal(route.etd, "2026-11-20 20:00");
  assert.equal(route.etdTimezone, "UTC");
  assert.equal(r.offers[0].scheduleId, route.id);
  const rate = matchApplicableRateForSchedule(route, criteria, r.offers, r.options);
  assert.equal(rate?.matchConfidence, "EXACT_REFERENCE");
  assert.equal(optionSourceOf(route, prices(route, r)), "PRICES_ONLY");
});

test("Schedules-only: a schedule without a price is labelled 'Chưa có giá'", () => {
  const r = buildShipmentOptions([schedule([sLeg()])], []);
  assert.equal(optionSourceOf(r.options[0], prices(r.options[0], r)), "SCHEDULES_ONLY");
});

test("ambiguous: an offer fitting two schedules is kept separate, never merged", () => {
  const a = schedule([sLeg()], { id: "S-A" });
  const b = schedule([sLeg()], { id: "S-B" });
  const r = buildShipmentOptions([a, b], [offer([oLeg()])]);
  assert.equal(r.options.length, 3);
  for (const s of [a, b]) {
    assert.equal(matchApplicableRateForSchedule(s, criteria, r.offers, r.options), null);
    assert.equal(optionSourceOf(s, prices(s, r)), "SCHEDULES_ONLY");
  }
  const route = r.options.find((o) => o.routeSource === "PRICES")!;
  assert.ok(matchApplicableRateForSchedule(route, criteria, r.offers, r.options));
});

test("multi-leg: transshipment, feeder and mother come from the offer legs", () => {
  const legs = [
    oLeg({ arrivalLocode: "MYTPP", arrivalLocationName: "TANJUNG PELEPAS", arrivalDateTime: "2026-11-24T14:30:00Z", vesselName: "EXAMPLE VOYAGER AS", vesselImoNumber: "9801002", scheduleVoyageNumber: "424X", carrierServiceName: "VS1", vesselFlag: "LR" }),
    oLeg({ sequenceNumber: 2, departureLocode: "MYTPP", departureLocationName: "TANJUNG PELEPAS", departureDateTime: "2026-11-27T10:00:00Z", vesselName: "MAERSK SELETAR", vesselImoNumber: "9632179", scheduleVoyageNumber: "427X", carrierServiceName: "SE4" }),
  ];
  const route = buildShipmentOptions([], [offer(legs)]).options[0];
  assert.equal(route.transshipmentCount, 1);
  assert.equal(route.transshipmentLocode, "MYTPP");
  assert.equal(route.feederVessel, "EXAMPLE VOYAGER AS");
  assert.equal(route.motherVessel, "MAERSK SELETAR");
  assert.deepEqual(route.legs.map((l) => l.role), ["FEEDER", "MOTHER"]);
  assert.equal(route.legs[0].vesselFlag, "LR");
});

test("no-IMO Spot legs: QQ and QQS of one routing share one option with both slots priced", () => {
  const qq = offer([oLeg()], { id: "QQ-1" });
  const qqs = offer([oLeg({ vesselName: undefined, vesselImoNumber: undefined })], {
    id: "QQS-1",
    productType: "QUICK_QUOTES_SPOT",
    productLabel: "Quick Quotes Spot",
    equipmentRates: { "40HC": breakdown(1700) },
  });
  const r = buildShipmentOptions([], [qqs, qq]);
  assert.equal(r.options.length, 1);
  assert.equal(r.options[0].vesselName, "SYNTHETIC EXPRESS", "vessel from the QQ legs");
  const p = prices(r.options[0], r);
  assert.equal(p.qq.slot, "PRICED");
  assert.equal(p.qqs.slot, "PRICED");
  assert.equal(p.cheaper, "QQS");
});

test("placeholder vessel: TO BE NOMINATED / 9999999 is an unknown vessel, never a name", () => {
  const route = buildShipmentOptions([], [
    offer([oLeg({ vesselName: "TO BE NOMINATED", vesselImoNumber: "9999999" })]),
  ]).options[0];
  assert.equal(route.vesselName, "");
  assert.equal(route.legs[0].isDummyVessel, true);
  assert.equal(vesselDisplayName(route.legs[0].vesselName, route.legs[0].imoNumber), "chưa chỉ định tàu");
});

test("MOCK and LIVE are never linked or grouped together", () => {
  const live = schedule([sLeg()]);
  const mockOffer = offer([oLeg()], { id: "M1", sourceMode: "MOCK", sourceProvider: "HAPAG_LLOYD_DEMO" });
  const liveOffer = offer([oLeg()], { id: "L1" });
  const r = buildShipmentOptions([live], [mockOffer, liveOffer]);
  assert.equal(matchApplicableRateForSchedule(live, criteria, r.offers, r.options)?.offer.id, "L1");
  const routes = r.options.filter((o) => o.routeSource === "PRICES");
  assert.equal(routes.length, 1);
  assert.equal(routes[0].sourceMode, "MOCK");
  const r2 = buildShipmentOptions([], [mockOffer, liveOffer]);
  assert.deepEqual(r2.options.map((o) => o.sourceMode).sort(), ["LIVE", "MOCK"]);
});

test("an offer-routing option takes its own carrier answers; real schedules treat them as ambiguous", () => {
  const route0 = buildShipmentOptions([], [offer([oLeg()])]).options[0];
  const answer: OfferDepartureAvailability = {
    carrierCode: "HLCU",
    sourceMode: "LIVE",
    productType: "QUICK_QUOTES_SPOT",
    routingKey: route0.routingKey!,
    departureDateTime: "2026-11-20T20:00:00Z",
    legs: [{ serviceName: "RG1", voyageNumber: "045W", departureLocode: "VNHPH", arrivalLocode: "SAJED", departureDateTime: "2026-11-20T20:00:00Z", arrivalDateTime: "2026-12-05T02:00:00Z" }],
    offered: false,
    status: "CAPACITY",
    reasonCode: "CAPACITY",
    equipment: [],
  };
  // A schedule whose vessel differs: the offer is not linked, so it gets its own option.
  const other = schedule([sLeg({ vesselName: "OTHER", imoNumber: "9000001" })]);
  const r = buildShipmentOptions([other], [offer([oLeg()])]);
  const route = r.options.find((o) => o.routeSource === "PRICES")!;
  assert.equal(availabilityForSchedule(route, [answer], r.options).linked.length, 1);
  const forOther = availabilityForSchedule(other, [answer], r.options);
  assert.equal(forOther.linked.length, 0);
  assert.equal(forOther.ambiguous.length, 1);
  assert.equal(prices(route, r, [answer]).qqs.slot, "REFUSED");
  assert.equal(prices(other, r, [answer]).qqs.slot, "NOT_LINKED");
});

test("recommendation and price sort run on the unified list (a Prices-only option can win)", () => {
  const priced = offer([oLeg({ scheduleVoyageNumber: "046W", departureDateTime: "2026-11-27T20:00:00Z", arrivalDateTime: "2026-12-12T02:00:00Z" })], { id: "CHEAP", equipmentRates: { "40HC": breakdown(900) } });
  priced.offerValidTo = "2999-01-01T00:00:00Z";
  const r = buildShipmentOptions([schedule([sLeg()])], [offer([oLeg()]), priced]);
  const filters = { ...buildInitialPlannerSearchFilters("LIVE"), polCode: "VNHPH", podCode: "SAJED", equipmentType: "40HC" as const, containerQuantity: 2 };
  const intel = computeRouteIntelligence(r.options, filters, r.offers);
  assert.equal(intel.lowestPriceOption?.routeSource, "PRICES");
  const rec = buildRouteRecommendation(intel, (s) => matchApplicableRateForSchedule(s, criteria, r.offers, r.options), Date.parse("2026-11-12T00:00:00Z"));
  assert.ok(rec);
});

test("Copilot resolver: same unified list, ambiguous price still fail-closed on real schedules", () => {
  const a = schedule([sLeg()], { id: "S-A" });
  const b = schedule([sLeg()], { id: "S-B" });
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch([a, b], [offer([oLeg()])], { configFingerprint: "f", pol: "VNHPH", pod: "SAJED" });
  const { resolver } = registry.resolve(id, "f");
  const all = resolver!.getSchedules();
  assert.equal(all.length, 3);
  for (const sid of ["S-A", "S-B"])
    assert.equal(matchApplicableRateForSchedule(resolver!.getSchedule(sid)!, criteria, resolver!.getOffers(), all), null);
  const route = all.find((s) => s.routeSource === "PRICES")!;
  assert.ok(matchApplicableRateForSchedule(route, criteria, resolver!.getOffers(), all));
  // Same deterministic id as the browser builds (quote endpoint / Copilot / Planner agree).
  assert.equal(route.id, buildShipmentOptions([a, b], [offer([oLeg()])]).options[2].id);
});

test("real pilot fixtures: every offer is on one option with vessels/voyages from the offer", () => {
  const { offers } = normalizeHapagOfferResponse(syntheticCarrierFixture("prices-qq-qqs-dg.json"), "LIVE");
  const { schedules } = normalizeHapagPointToPointResponse(syntheticCarrierFixture("point-to-point.json"), "LIVE");
  const r = buildShipmentOptions(schedules, offers);
  assert.ok(offers.length > 0);
  for (const o of r.offers) {
    const owner = o.scheduleId
      ? r.options.filter((s) => s.id === o.scheduleId)
      : r.options.filter((s) => matchApplicableRateForSchedule(s, { equipmentType: o.requestedEquipmentType || "40HC", containerQuantity: 1, quoteProductFilter: o.productType }, r.offers, r.options)?.offer.id === o.id);
    assert.equal(owner.length, 1, `offer ${o.id} belongs to exactly one option`);
  }
  for (const route of r.options.filter((s) => s.routeSource === "PRICES")) {
    assert.ok(route.legs.length > 0);
    assert.ok(route.legs.every((l) => l.voyageNumber), "voyage per leg from the offer");
    assert.ok(route.legs.some((l) => l.vesselName), "QQ legs name the vessel");
  }
});

// --- MOCK demo timeline ---------------------------------------------------------
const seed = JSON.parse(readFileSync(new URL("../seed-data/gfl-demo-v1.json", import.meta.url), "utf8"));
const seedSchedules: ScheduleOption[] = seed.scheduleSets.normalized;
const seedOffers: DemoFreightRateOffer[] = seed.normalizedOffers;
const NOW = Date.parse("2027-02-03T09:00:00Z");

test("demo timeline: whole-week shift from an injected clock, idempotent, never before the seed", () => {
  assert.equal(demoShiftDaysFor(Date.parse("2026-10-01T00:00:00Z")), 0);
  assert.equal(demoShiftDaysFor(Date.parse("2026-10-21T00:00:00Z")) % 7, 0);
  const shift = demoShiftDaysFor(NOW);
  assert.equal(shift % 7, 0);
  assert.equal(shiftDateText("2026-10-25 14:30", 7), "2026-11-01 14:30");
  assert.equal(shiftDateText("2026-10-25T07:30:00.000Z", 7), "2026-11-01T07:30:00.000Z");
  assert.equal(shiftDateText("RATE-2026", 7), "RATE-2026");
  const once = rebaseDemoRecord(seedSchedules[0], shift);
  assert.deepEqual(rebaseDemoRecord(once, shift), once);
  const today = new Date(NOW).toISOString().slice(0, 10);
  const schedules = demoPlannerSchedules(seedSchedules, NOW);
  assert.ok(schedules.every((s) => s.etd.slice(0, 10) > today), "every demo departure is ahead of today");
  assert.ok(!schedules.some((s) => s.id === "HL-VNHPH-DEHAM-OPT-D"));
});

test("demo Planner data covers matched, Prices-only, Schedules-only, QQ+Spot, Spot refused and DG", () => {
  const request = { placeOfReceipt: "VNHPH", placeOfDelivery: "DEHAM", equipmentType: "40HC", quantity: 2, isHazardous: true, imoClass: "3" } as const;
  const requested = new Set(["QUICK_QUOTES", "QUICK_QUOTES_SPOT"]);
  const routeOffers = seedOffers.filter((o) => o.carrierCode === "HLCU" && o.polCode === "VNHPH" && o.podCode === "DEHAM");
  const demo = demoPlannerPrices(routeOffers, seedSchedules, request as never, requested, NOW);
  const schedules = demoPlannerSchedules(seedSchedules, NOW).filter((s) => s.carrierCode === "HLCU" && s.pod.unlocode === "DEHAM");
  const r = buildShipmentOptions(schedules, demo.offers);
  const sources = r.options.map((s) => optionSourceOf(s, prices(s, r, demo.availability)));
  assert.ok(sources.includes("MATCHED"));
  assert.ok(sources.includes("PRICES_ONLY"));
  assert.ok(sources.includes("SCHEDULES_ONLY"));
  const a = r.options.find((s) => s.id === "HL-VNHPH-DEHAM-OPT-A")!;
  const pa = prices(a, r, demo.availability);
  assert.equal(pa.qq.slot, "PRICED");
  assert.equal(pa.qqs.slot, "PRICED");
  assert.equal(pa.qq.price?.matchConfidence, "EXACT_REFERENCE", "explicit demo reference");
  // Its legs carry what a real QQ offer states, consistent with the schedule (matcher agrees).
  assert.equal(matchOfferAcrossSchedules(pa.qq.price!.offer, schedules.filter((s) => s.carrierCode === "HLCU")).status, "MATCHED");
  const pricesOnly = r.options.find((s) => s.routeSource === "PRICES")!;
  assert.equal(pricesOnly.vesselName, "EXAMPLE VOYAGER AA");
  assert.equal(prices(pricesOnly, r, demo.availability).qqs.status, "CAPACITY");
  assert.ok(demo.offers.every((o) => o.dangerousGoods?.requestMode === "IMO_CLASS"));
  assert.ok(demo.offers.filter((o) => o.productType === "QUICK_QUOTES").every((o) => o.legs?.every((l) => /^\d{7}$/.test(l.vesselImoNumber || ""))));
  assert.ok(demo.offers.every((o) => Date.parse(o.offerValidTo || "") > NOW), "demo offers are usable today");
  // A catalog version already on the timeline (e.g. a re-published demo record) is never shifted twice.
  const again = demoPlannerPrices(routeOffers, demoPlannerSchedules(seedSchedules, NOW), request as never, requested, NOW);
  const r2 = buildShipmentOptions(schedules, again.offers);
  assert.equal(prices(r2.options.find((s) => s.id === "HL-VNHPH-DEHAM-OPT-A")!, r2, again.availability).qq.slot, "PRICED");
  const sgn = demoPlannerPrices(
    seedOffers.filter((o) => o.carrierCode === "HLCU" && o.polCode === "VNSGN"),
    seedSchedules,
    { ...request, placeOfReceipt: "VNSGN", placeOfDelivery: "NLRTM", isHazardous: false } as never,
    requested,
    NOW,
  );
  assert.ok(sgn.availability.some((x) => x.status === "RESTRICTIONS"));
});

// --- Correction pass ------------------------------------------------------------
test("explicit scheduleId: a contradicting, cross-mode or cross-carrier reference links nothing", () => {
  const s = schedule([sLeg()]);
  const other = schedule([sLeg({ vesselName: "OTHER SHIP", imoNumber: "9000001" })], { id: "S2" });
  // Reference to S2, but the offer names SYNTHETIC EXPRESS (on S1): evidence wins, S2 is not priced.
  const r = buildShipmentOptions([s, other], [offer([oLeg()], { scheduleId: "S2" })]);
  assert.equal(matchApplicableRateForSchedule(other, criteria, r.offers, r.options), null);
  assert.equal(matchApplicableRateForSchedule(s, criteria, r.offers, r.options)?.matchConfidence, "VERIFIED_LEG_MATCH");
  // A MOCK offer referencing a LIVE schedule, or another carrier's: never linked.
  for (const p of [{ sourceMode: "MOCK" as const }, { carrierCode: "MAEU" as const }]) {
    const x = buildShipmentOptions([s], [offer([oLeg()], { scheduleId: "S1", ...p })]);
    assert.equal(matchApplicableRateForSchedule(s, criteria, x.offers, x.options), null);
    assert.equal(x.options.filter((o) => o.routeSource === "PRICES").length, 1, "kept as its own option");
  }
  // A legitimate reference (no contradicting vessel, e.g. placeholder legs) still links.
  const legit = buildShipmentOptions([s], [offer([oLeg({ vesselName: "TO BE NOMINATED", vesselImoNumber: "9999999" })], { scheduleId: "S1" })]);
  assert.equal(matchApplicableRateForSchedule(s, criteria, legit.offers, legit.options)?.matchConfidence, "EXACT_REFERENCE");
  // Duplicate route copies (same legs, other ids) do not capture an explicit reference.
  const dup = schedule([sLeg()], { id: "S1-COPY" });
  const d = buildShipmentOptions([s, dup], [offer([oLeg()], { scheduleId: "S1" })]);
  assert.ok(matchApplicableRateForSchedule(s, criteria, d.offers, d.options));
  assert.equal(matchApplicableRateForSchedule(dup, criteria, d.offers, d.options), null);
});

test("quotable price: an expired QQ never locks a valid Spot; all expired → nothing usable", () => {
  const now = Date.parse("2026-11-15T00:00:00Z");
  const qq = offer([oLeg()], { id: "QQ", offerValidTo: "2026-11-14T00:00:00Z" });
  const spot = offer([oLeg({ vesselName: undefined, vesselImoNumber: undefined })], { id: "QQS", productType: "QUICK_QUOTES_SPOT", productLabel: "Quick Quotes Spot", offerValidTo: "2026-11-16T00:00:00Z" });
  const r = buildShipmentOptions([schedule([sLeg()])], [qq, spot]);
  const sel = selectQuotableRate(r.options[0], criteria, r.offers, r.options, now);
  assert.equal(sel.rate?.offer.id, "QQS");
  const only = buildShipmentOptions([schedule([sLeg()])], [qq]);
  const none = selectQuotableRate(only.options[0], criteria, only.offers, only.options, now);
  assert.equal(none.rate, null);
  assert.equal(none.expired?.offer.id, "QQ");
  const unknown = buildShipmentOptions([schedule([sLeg()])], [{ ...qq, offerValidTo: undefined }]);
  assert.equal(selectQuotableRate(unknown.options[0], criteria, unknown.offers, unknown.options, now).rate?.offer.id, "QQ");
});

test("giờ VN only for Prices-derived itineraries; Schedules times (even UTC) keep their presentation", () => {
  const route = buildShipmentOptions([], [offer([oLeg()])]).options[0];
  assert.equal(route.etd, "2026-11-20 20:00", "source instant kept in UTC");
  assert.deepEqual(formatOptionTime(route.etd, route.etdTimezone, true), { text: "21/11/2026 · 03:00", zone: "giờ VN" });
  assert.deepEqual(formatOptionTime(route.legs[0].eta, route.legs[0].etaTimezone, true), { text: "05/12/2026 · 09:00", zone: "giờ VN" });
  assert.deepEqual(formatOptionTime("2026-12-31 18:30", "UTC", true), { text: "01/01/2027 · 01:30", zone: "giờ VN" });
  // A Schedules port that states UTC (e.g. Felixstowe) is shown as stated, never converted.
  assert.deepEqual(formatOptionTime("2026-12-31 18:30", "UTC", false), { text: "31/12/2026 · 18:30", zone: "UTC" });
  assert.deepEqual(formatOptionTime("2026-11-21 03:00", "UTC+7", false), { text: "21/11/2026 · 03:00", zone: "UTC+7" });
});

test("explicit scheduleId: contradicting leg order, ports, voyage or timing links nothing; valid references link", () => {
  const two = [
    sLeg({ legSequence: 1, role: "FEEDER", vesselName: "FEEDER ONE", imoNumber: "9100001", voyageNumber: "101S", podCode: "MYTPP", podName: "Tanjung Pelepas", eta: "2026-11-25 08:00", etaTimezone: "UTC+8" }),
    sLeg({ legSequence: 2, role: "MOTHER", vesselName: "MOTHER TWO", imoNumber: "9100002", voyageNumber: "201W", polCode: "MYTPP", polName: "Tanjung Pelepas", etd: "2026-11-27 18:00", etdTimezone: "UTC+8" }),
  ];
  const s = schedule(two, { id: "S2L" });
  const leg1 = oLeg({ arrivalLocode: "MYTPP", arrivalDateTime: "2026-11-25T00:00:00Z", vesselName: "FEEDER ONE", vesselImoNumber: "9100001", scheduleVoyageNumber: "101S" });
  const leg2 = oLeg({ sequenceNumber: 2, departureLocode: "MYTPP", departureDateTime: "2026-11-27T10:00:00Z", vesselName: "MOTHER TWO", vesselImoNumber: "9100002", scheduleVoyageNumber: "201W" });
  const ref = (legs: NormalizedOfferLeg[]) => offer(legs, { scheduleId: "S2L" });
  const holds = (legs: NormalizedOfferLeg[]) => explicitReferenceHolds(ref(legs), s);
  assert.equal(holds([leg1, leg2]), true, "consistent two-leg reference");
  assert.equal(holds([{ ...leg2, sequenceNumber: 1 }, { ...leg1, sequenceNumber: 2 }]), false, "legs in the other order");
  assert.equal(holds([{ ...leg1, arrivalLocode: "SGSIN" }, { ...leg2, departureLocode: "SGSIN" }]), false, "other transshipment port");
  assert.equal(holds([leg1, { ...leg2, scheduleVoyageNumber: "203W" }]), false, "other mother voyage");
  assert.equal(holds([{ ...leg1, departureDateTime: "2026-11-27T20:00:00Z" }, leg2]), false, "another rotation (7 days later)");
  assert.equal(holds([leg2]), false, "single named leg that does not start at POL");
  // Missing / placeholder data is no evidence either way.
  assert.equal(holds([{ ...leg1, vesselName: "TO BE NOMINATED", vesselImoNumber: "9999999" }, { ...leg2, vesselName: undefined, vesselImoNumber: undefined }]), true);
  assert.equal(holds([{ ...leg1, departureDateTime: "" }, { ...leg2, scheduleVoyageNumber: undefined }]), true);
  // A synthetic "EXAMPLE VOYAGER AI" leg on an arbitrary (here LIVE) offer is ordinary evidence:
  // leaving 7 weeks off contradicts the schedule.
  assert.equal(holds([oLeg({ vesselName: "EXAMPLE VOYAGER AI", vesselImoNumber: undefined, scheduleVoyageNumber: "201W", departureDateTime: "2026-10-01T00:00:00Z" })]), false);
  // Ambiguous evidence matching stays fail-closed when the reference does not hold.
  const copy = schedule(two, { id: "S2L-COPY" });
  const r = buildShipmentOptions([s, copy], [offer([leg1, { ...leg2, scheduleVoyageNumber: "203W" }], { scheduleId: "S2L" })]);
  assert.equal(matchApplicableRateForSchedule(s, criteria, r.offers, r.options), null);
  assert.equal(matchApplicableRateForSchedule(copy, criteria, r.offers, r.options), null);
});

test("actionable price = the quoted price: expired QQ is history, valid Spot is shown and quoted", () => {
  const now = Date.parse("2026-11-15T00:00:00Z");
  const qq = offer([oLeg()], { id: "QQ", offerValidTo: "2026-11-14T00:00:00Z", equipmentRates: { "40HC": breakdown(900) } });
  const spot = offer([oLeg({ vesselName: undefined, vesselImoNumber: undefined })], { id: "QQS", productType: "QUICK_QUOTES_SPOT", productLabel: "Quick Quotes Spot", offerValidTo: "2026-11-16T00:00:00Z", equipmentRates: { "40HC": breakdown(1700) } });
  const r = buildShipmentOptions([schedule([sLeg()])], [qq, spot]);
  const s0 = r.options[0];
  assert.equal(quoteRateFor(s0, criteria, r.offers, r.options, now)?.offer.id, "QQS");
  // The cheaper highlight ignores the expired QQ (it is not an option any more).
  assert.equal(buildRoutingProductPrices(s0, criteria, r.offers, undefined, r.options, now).cheaper, undefined);
  // Only expired: the expired price is still returned (historical display), never as valid.
  const only = buildShipmentOptions([schedule([sLeg()])], [qq]);
  assert.equal(quoteRateFor(only.options[0], criteria, only.offers, only.options, now)?.offer.id, "QQ");
  assert.equal(selectQuotableRate(only.options[0], criteria, only.offers, only.options, now).rate, null);
  // Recommendation / lowest price rank the valid Spot, not the cheaper expired QQ.
  const filters = { ...buildInitialPlannerSearchFilters("LIVE"), polCode: "VNHPH", podCode: "SAJED", equipmentType: "40HC" as const, containerQuantity: 2 };
  const realNow = Date.now;
  Date.now = () => now;
  try {
    assert.equal(computeRouteIntelligence(r.options, filters, r.offers).lowestPriceOption?.id, s0.id);
    const ranked = computeRouteIntelligence(r.options, filters, r.offers);
    const rec = buildRouteRecommendation(ranked, (x) => quoteRateFor(x, criteria, r.offers, r.options, now), now);
    assert.equal(rec?.rate?.offer.id, "QQS");
  } finally {
    Date.now = realNow;
  }
});

test("carrier refused every requested product → 'Hãng không chào giá'; partial / no answer stays 'Chưa có giá'", () => {
  const s = schedule([sLeg()]);
  const refused = (productType: "QUICK_QUOTES" | "QUICK_QUOTES_SPOT"): OfferDepartureAvailability => ({
    carrierCode: "HLCU",
    sourceMode: "LIVE",
    productType,
    routingKey: "",
    departureDateTime: "2026-11-20T20:00:00Z",
    legs: [{ serviceName: "RG1", voyageNumber: "045W", departureLocode: "VNHPH", arrivalLocode: "SAJED", departureDateTime: "2026-11-20T20:00:00Z", arrivalDateTime: "2026-12-05T02:00:00Z" }],
    offered: false,
    status: "RESTRICTIONS",
    reasonCode: "RESTRICTIONS",
    equipment: [],
  });
  const r = buildShipmentOptions([s], []);
  assert.equal(optionSourceOf(s, prices(s, r, [refused("QUICK_QUOTES"), refused("QUICK_QUOTES_SPOT")])), "CARRIER_REFUSED");
  assert.equal(optionSourceOf(s, prices(s, r, [refused("QUICK_QUOTES_SPOT")])), "SCHEDULES_ONLY");
  assert.equal(optionSourceOf(s, prices(s, r, [])), "SCHEDULES_ONLY");
});

test("seeded TEST RFQ follows the demo timeline as a read view only (untouched rows)", () => {
  const extracted = { cargoReadyDate: "2026-10-22", etdFrom: "2026-10-22", etdTo: "2026-11-10", latestEta: "2026-12-05", quantity: "2" };
  const view = demoTimelineExtracted(extracted, NOW);
  assert.equal(view.extracted.etdTo, shiftDateText("2026-11-10", demoShiftDaysFor(NOW)));
  assert.equal(view.extracted.quantity, "2");
  assert.equal(extracted.etdTo, "2026-11-10", "the stored record is not mutated");
  assert.equal(isUntouchedSeededRequest({ data_kind: "TEST", fixture_origin: "smart-requests:rfq:REQ-2026-104", updated_by: null }), true);
  assert.equal(isUntouchedSeededRequest({ data_kind: "TEST", fixture_origin: "smart-requests:rfq:REQ-2026-104", updated_by: "staff" }), false);
  assert.equal(isUntouchedSeededRequest({ data_kind: "LIVE", fixture_origin: "smart-requests:rfq:REQ-2026-104", updated_by: null }), false);
  assert.equal(isUntouchedSeededRequest({ data_kind: "TEST", fixture_origin: null, updated_by: null }), false);
});

// --- Expired prices never drive decisions (budget, cheapest, best balance, savings) ---
const day = 86_400_000;
const twoRoutes = (cheapValidTo: string, dearValidTo: string) => {
  const cheap = schedule([sLeg()], { id: "S-CHEAP" });
  const dear = schedule(
    [sLeg({ voyageNumber: "046W", etd: "2026-11-28 03:00", eta: "2026-12-12 05:00" })],
    { id: "S-DEAR", eta: "2026-12-12 05:00", etd: "2026-11-28 03:00" },
  );
  const offers = [
    offer([oLeg()], { id: "CHEAP", scheduleId: "S-CHEAP", offerValidTo: cheapValidTo, equipmentRates: { "40HC": breakdown(900) } }),
    offer([oLeg({ scheduleVoyageNumber: "046W", departureDateTime: "2026-11-27T20:00:00Z", arrivalDateTime: "2026-12-12T02:00:00Z" })], {
      id: "DEAR",
      scheduleId: "S-DEAR",
      offerValidTo: dearValidTo,
      equipmentRates: { "40HC": breakdown(1500) },
    }),
  ];
  return buildShipmentOptions([cheap, dear], offers);
};
const decisionFilters = () => ({ ...buildInitialPlannerSearchFilters("LIVE"), polCode: "VNHPH", podCode: "SAJED", equipmentType: "40HC" as const, containerQuantity: 2 });

test("cheap expired option vs dearer valid option: the valid one is cheapest, budget and best balance", () => {
  const now = Date.now();
  const r = twoRoutes(new Date(now - day).toISOString(), new Date(now + day).toISOString());
  const [cheap, dear] = r.options;
  // Shown as history, never actionable / within budget.
  assert.equal(quoteRateFor(cheap, criteria, r.offers, r.options, now)?.offer.id, "CHEAP");
  assert.equal(actionableRateFor(cheap, criteria, r.offers, r.options, now), null);
  assert.equal(actionableRateFor(dear, criteria, r.offers, r.options, now)?.offer.id, "DEAR");
  const intel = computeRouteIntelligence(r.options, { ...decisionFilters(), priority: "LOWEST_PRICE" }, r.offers, now);
  assert.equal(intel.lowestPriceOption?.id, "S-DEAR");
  assert.equal(intel.bestBalanceOption?.id, "S-DEAR");
  const rec = buildRouteRecommendation(intel, (x) => quoteRateFor(x, criteria, r.offers, r.options, now), now);
  assert.ok(!rec?.reasonsVi.includes("Giá so sánh thấp nhất") || rec?.schedule.id === "S-DEAR");
});

test("all options expired: nothing is cheapest or within budget; prices stay visible as history", () => {
  const now = Date.now();
  const past = new Date(now - day).toISOString();
  const r = twoRoutes(past, past);
  for (const s of r.options) {
    assert.equal(actionableRateFor(s, criteria, r.offers, r.options, now), null);
    assert.ok(quoteRateFor(s, criteria, r.offers, r.options, now), "historical display kept");
  }
  const intel = computeRouteIntelligence(r.options, decisionFilters(), r.offers, now);
  assert.equal(intel.lowestPriceOption, null);
  assert.equal(intel.bestBalanceOption, null);
  const rec = buildRouteRecommendation(intel, (x) => quoteRateFor(x, criteria, r.offers, r.options, now), now);
  assert.ok(!rec || !rec.reasonsVi.some((x) => /Giá|giá/.test(x)), "no price-based praise");
});

test("expired QQ + valid Spot on one routing: the Spot is shown, quoted, budgeted and ranked", () => {
  const now = Date.now();
  const qq = offer([oLeg()], { id: "QQ", offerValidTo: new Date(now - day).toISOString(), equipmentRates: { "40HC": breakdown(800) } });
  const spot = offer([oLeg({ vesselName: undefined, vesselImoNumber: undefined })], {
    id: "QQS",
    productType: "QUICK_QUOTES_SPOT",
    productLabel: "Quick Quotes Spot",
    offerValidTo: new Date(now + day).toISOString(),
    equipmentRates: { "40HC": breakdown(1700) },
  });
  const r = buildShipmentOptions([schedule([sLeg()])], [qq, spot]);
  const s0 = r.options[0];
  assert.equal(quoteRateFor(s0, criteria, r.offers, r.options, now)?.offer.id, "QQS");
  assert.equal(actionableRateFor(s0, criteria, r.offers, r.options, now)?.unitPrice, 1700, "budget uses 1700, never the expired 800");
  assert.equal(computeRouteIntelligence(r.options, decisionFilters(), r.offers, now).lowestPriceOption?.id, s0.id);
});

test("comparison view: an expired price is labelled history and never 'Giá tốt nhất' or a saving", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ScheduleCompareModal } = await import("../frontend/src/components/ScheduleCompareModal.tsx");
  const now = Date.now();
  const r = twoRoutes(new Date(now - day).toISOString(), new Date(now + day).toISOString());
  const html = renderToStaticMarkup(
    React.createElement(ScheduleCompareModal, {
      now: Date.now(),
      isOpen: true,
      schedules: r.options,
      latestEtaDeadline: "",
      equipmentType: "40HC",
      containerQuantity: 2,
      quoteProductFilter: "ALL",
      rateOffers: r.offers,
      candidateSchedules: r.options,
      intelligence: computeRouteIntelligence(r.options, decisionFilters(), r.offers, now),
      watchlistIds: [],
      onClose: () => {},
      onToggleWatchlist: () => {},
      onRemoveFromCompare: () => {},
    }),
  );
  assert.match(html, /Hết hiệu lực · chỉ tham khảo, không dùng để so giá/);
  assert.equal((html.match(/data-testid="compare-price-expired"/g) || []).length, 1);
  // The only "best price" is the valid 1,500 option; the expired 900 earns no saving.
  assert.doesNotMatch(html, /\$900\/40HC/);
  assert.match(html, /\$1,500 USD\/40HC/);
});

// --- Real IMO without a vessel name, and unassigned legs that still carry evidence ---
test("isUnknownVessel: a real IMO identifies the vessel without a name; placeholders do not", () => {
  assert.equal(isUnknownVessel(undefined, "9321483"), false);
  assert.equal(vesselDisplayName(undefined, "9321483"), "IMO 9321483");
  assert.equal(isUnknownVessel(undefined, "9999999"), true);
  assert.equal(isUnknownVessel("", "0000000"), true);
  assert.equal(isUnknownVessel("TO BE NOMINATED", "9321483"), true);
  assert.equal(isUnknownVessel(undefined, undefined), true);
  assert.equal(isUnknownVessel("SYNTHETIC EXPRESS", undefined), false);
});

test("explicit scheduleId with real IMOs and no names; known contradictions; unassigned legs with evidence", () => {
  const s = schedule([sLeg()], { id: "S1" });
  const holds = (legs: NormalizedOfferLeg[]) => explicitReferenceHolds(offer(legs, { scheduleId: "S1" }), s);
  assert.equal(holds([oLeg({ vesselName: undefined, vesselImoNumber: "9321483" })]), true, "IMO matches, name missing");
  assert.equal(holds([oLeg({ vesselName: undefined, vesselImoNumber: "9000001" })]), false, "IMO conflicts, name missing");
  assert.equal(holds([oLeg({ vesselName: undefined, vesselImoNumber: "9999999" })]), true, "placeholder IMO, no name: no evidence");
  assert.equal(holds([oLeg({ vesselName: "OTHER SHIP", vesselImoNumber: undefined })]), false, "known other vessel");
  assert.equal(holds([oLeg({ scheduleVoyageNumber: "099W" })]), false, "known other voyage");
  // Unequal leg counts: an unassigned (carrier placeholder) leg still carries its ports and times.
  const two = schedule(
    [
      sLeg({ legSequence: 1, role: "FEEDER", vesselName: "FEEDER ONE", imoNumber: "9100001", voyageNumber: "101S", podCode: "MYTPP", eta: "2026-11-25 08:00", etaTimezone: "UTC+8" }),
      sLeg({ legSequence: 2, role: "MOTHER", vesselName: "MOTHER TWO", imoNumber: "9100002", voyageNumber: "201W", polCode: "MYTPP", etd: "2026-11-27 18:00", etdTimezone: "UTC+8" }),
    ],
    { id: "S2" },
  );
  const holds2 = (legs: NormalizedOfferLeg[]) => explicitReferenceHolds(offer(legs, { scheduleId: "S2" }), two);
  const through = oLeg({ vesselName: "TO BE NOMINATED", vesselImoNumber: "9999999", scheduleVoyageNumber: "201W" });
  assert.equal(holds2([through]), true, "one unassigned through leg, times and ports consistent");
  assert.equal(holds2([{ ...through, departureDateTime: "2026-11-10T20:00:00Z" }]), false, "unassigned leg leaving 10 days off");
  assert.equal(holds2([{ ...through, scheduleVoyageNumber: "999W" }]), false, "unassigned leg with a voyage not on the route");
  assert.equal(holds2([{ ...through, departureLocode: "SGSIN" }]), false, "unassigned leg leaving another port");
  assert.equal(holds2([{ ...through, departureDateTime: "", arrivalDateTime: "", scheduleVoyageNumber: undefined }]), true, "absent evidence");
  // Outside the canonical legacy MOCK seed, a "EXAMPLE VOYAGER AI" leg still carries its dates.
  assert.equal(holds2([{ ...through, vesselName: "EXAMPLE VOYAGER AI", vesselImoNumber: undefined, departureDateTime: "2026-10-01T00:00:00Z" }]), false);
});

// --- Consolidated final pass ---------------------------------------------------
test("legacy demo leg exception: only canonical seed MOCK offers on their own seed schedules", () => {
  const seedSchedule = seedSchedules.find((x) => x.id === "HL-VNHPH-DEHAM-OPT-A")!;
  const seedOffer = seedOffers.find((x) => x.id === "RATE-VNHPH-DEHAM-OPT-A")!;
  // Canonical MOCK compatibility: the synthetic leg (10 days off) is no evidence here.
  assert.equal(explicitReferenceHolds(seedOffer, seedSchedule), true);
  // The same synthetic leg on an arbitrary MOCK offer is evidence → contradiction.
  assert.equal(explicitReferenceHolds({ ...seedOffer, id: "RATE-OTHER-MOCK" }, seedSchedule), false);
  // A canonical offer id pointed at another schedule is not the canonical pairing.
  const otherSeed = seedSchedules.find((x) => x.id === "HL-VNHPH-DEHAM-OPT-B")!;
  assert.equal(explicitReferenceHolds({ ...seedOffer, scheduleId: otherSeed.id }, otherSeed), false);
  // LIVE offers and schedules never get the exception: contradictory dates reject.
  const liveSchedule = { ...seedSchedule, sourceMode: "LIVE" as const };
  assert.equal(explicitReferenceHolds({ ...seedOffer, sourceMode: "LIVE" }, liveSchedule), false);
  // Provider must be the canonical demo provider.
  assert.equal(explicitReferenceHolds({ ...seedOffer, sourceProvider: "HLCU_LIVE_API" }, seedSchedule), false);
});

test("unequal leg counts: excess legs, missing endpoint ports and contradictory routes fail closed (no out-of-range legs)", () => {
  const two = schedule(
    [
      sLeg({ legSequence: 1, role: "FEEDER", vesselName: "FEEDER ONE", imoNumber: "9100001", voyageNumber: "101S", podCode: "MYTPP", eta: "2026-11-25 08:00", etaTimezone: "UTC+8" }),
      sLeg({ legSequence: 2, role: "MOTHER", vesselName: "MOTHER TWO", imoNumber: "9100002", voyageNumber: "201W", polCode: "MYTPP", etd: "2026-11-27 18:00", etdTimezone: "UTC+8" }),
    ],
    { id: "S3" },
  );
  const one = schedule([sLeg()], { id: "S1X" });
  const holdsOn = (sch: ScheduleOption, legs: NormalizedOfferLeg[]) => explicitReferenceHolds(offer(legs, { scheduleId: sch.id }), sch);
  const bare = (p: Partial<NormalizedOfferLeg> = {}) =>
    oLeg({ vesselName: undefined, vesselImoNumber: undefined, scheduleVoyageNumber: undefined, departureLocode: undefined, arrivalLocode: undefined, departureDateTime: "", arrivalDateTime: "", ...p });
  // Excess offer legs (3 legs vs a 2-leg route, or 2 legs vs a direct route): never index past the route.
  assert.equal(holdsOn(two, [bare({ arrivalLocode: "MYTPP" }), bare({ departureLocode: "MYTPP" }), bare()]), false);
  assert.equal(holdsOn(one, [bare({ arrivalLocode: "SGSIN" }), bare({ departureLocode: "SGSIN" })]), false);
  assert.doesNotThrow(() => holdsOn(two, [bare(), bare(), bare(), bare()]));
  assert.equal(holdsOn(two, [bare(), bare(), bare(), bare()]), false);
  // Missing intermediate port: the split of an unequal route is ambiguous → reject.
  assert.equal(holdsOn(schedule([...two.legs, { ...two.legs[1], legSequence: 3, polCode: "SAJED", podCode: "SAJED" }], { id: "S3" }), [bare(), bare({ departureLocode: "MYTPP" })]), false);
  // Missing endpoint ports on a single through leg are simply absent evidence.
  assert.equal(holdsOn(two, [bare()]), true);
  // Contradictory multi-leg routes: a gap, a wrong intermediate port, or not reaching POD.
  assert.equal(holdsOn(two, [bare({ arrivalLocode: "SGSIN" }), bare({ departureLocode: "SGSIN" })]), false);
  assert.equal(holdsOn(two, [bare({ arrivalLocode: "MYTPP" })]), false, "routing ends before POD");
  assert.equal(holdsOn(two, [bare({ departureLocode: "MYTPP" })]), false, "routing starts after POL");
});

test("comparison: an expired earliest option never yields a fabricated saving; ETA compared without money", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ScheduleCompareModal } = await import("../frontend/src/components/ScheduleCompareModal.tsx");
  const now = Date.now();
  const mk = (id: string, voyage: string, depart: string, arrive: string, etd: string, eta: string) =>
    schedule([sLeg({ voyageNumber: voyage, etd, eta })], { id, etd, eta, motherVessel: id, transitDays: 14 });
  const early = mk("EARLY", "045W", "2026-11-20T20:00:00Z", "2026-12-05T02:00:00Z", "2026-11-21 03:00", "2026-12-05 05:00");
  const mid = mk("MID", "046W", "2026-11-27T20:00:00Z", "2026-12-12T02:00:00Z", "2026-11-28 03:00", "2026-12-12 05:00");
  const late = mk("LATE", "047W", "2026-12-04T20:00:00Z", "2026-12-19T02:00:00Z", "2026-12-05 03:00", "2026-12-19 05:00");
  const priced = (id: string, sch: ScheduleOption, voyage: string, dep: string, arr: string, sea: number, validTo: string, mode: "LIVE" | "MOCK" = "LIVE") =>
    offer([oLeg({ scheduleVoyageNumber: voyage, departureDateTime: dep, arrivalDateTime: arr })], {
      id,
      scheduleId: sch.id,
      sourceMode: mode,
      offerValidTo: validTo,
      equipmentRates: { "40HC": breakdown(sea) },
    });
  const render = (offers: DemoFreightRateOffer[], schedules: ScheduleOption[]) => {
    const r = buildShipmentOptions(schedules, offers);
    return renderToStaticMarkup(
      React.createElement(ScheduleCompareModal, {
        now: Date.now(),
        isOpen: true,
        schedules: r.options,
        latestEtaDeadline: "",
        equipmentType: "40HC",
        containerQuantity: 2,
        quoteProductFilter: "ALL",
        rateOffers: r.offers,
        candidateSchedules: r.options,
        intelligence: computeRouteIntelligence(r.options, decisionFilters(), r.offers, now),
        watchlistIds: [],
        onClose: () => {},
        onToggleWatchlist: () => {},
        onRemoveFromCompare: () => {},
      }),
    );
  };
  const past = new Date(now - day).toISOString();
  const future = new Date(now + day).toISOString();
  // Three options: the earliest is expired, two later ones are valid.
  const html = render(
    [
      priced("E", early, "045W", "2026-11-20T20:00:00Z", "2026-12-05T02:00:00Z", 700, past),
      priced("M", mid, "046W", "2026-11-27T20:00:00Z", "2026-12-12T02:00:00Z", 1200, future),
      priced("L", late, "047W", "2026-12-04T20:00:00Z", "2026-12-19T02:00:00Z", 1500, future),
    ],
    [early, mid, late],
  );
  assert.doesNotMatch(html, /tiết kiệm/, "no saving against a missing (expired) price");
  assert.match(html, /chưa có giá còn hiệu lực cùng nguồn và phạm vi để tính chênh lệch/);
  assert.match(html, /\$1,200 USD\/40HC/);
  // Valid earliest + valid cheaper: the saving is the real difference (no zero substitution).
  const valid = render(
    [
      priced("E", early, "045W", "2026-11-20T20:00:00Z", "2026-12-05T02:00:00Z", 1500, future),
      priced("M", mid, "046W", "2026-11-27T20:00:00Z", "2026-12-12T02:00:00Z", 1200, future),
    ],
    [early, mid],
  );
  assert.match(valid, /tiết kiệm \$300 USD\/40HC, tổng \$600 USD/);
  // LIVE vs MOCK: the cheaper MOCK price is never ranked against the LIVE price, and no saving is claimed across them.
  const mixed = render(
    [
      priced("E", early, "045W", "2026-11-20T20:00:00Z", "2026-12-05T02:00:00Z", 1500, future, "LIVE"),
      priced("M", mid, "046W", "2026-11-27T20:00:00Z", "2026-12-12T02:00:00Z", 900, future, "MOCK"),
    ],
    [early, { ...mid, sourceMode: "MOCK" }],
  );
  assert.doesNotMatch(mixed, /tiết kiệm/);
  assert.match(mixed, /Giá demo \(MOCK\) không được xếp hạng cùng giá LIVE của hãng/);
  assert.match(mixed, /\$1,500 USD\/40HC/);
  assert.match(mixed, /Giá demo/, "the MOCK price stays visible with its source label");
});

test("same-product selection prefers eligible validity, preserves product and stable carrier order", () => {
  const now = Date.parse("2026-11-15T00:00:00Z");
  const expired = offer([oLeg()], {
    id: "OLD-QQ",
    offerValidTo: "2026-11-14T00:00:00Z",
  });
  const valid = offer([oLeg()], {
    id: "VALID-QQ",
    offerValidTo: "2026-11-16T00:00:00Z",
  });
  const cheaper = offer([oLeg()], {
    ...valid,
    id: "CHEAPER-QQ",
    equipmentRates: { "40HC": breakdown(100) },
  });
  const spot = offer([oLeg()], {
    ...valid,
    id: "SPOT",
    productType: "QUICK_QUOTES_SPOT",
  });
  for (const offers of [
    [expired, valid, spot],
    [valid, expired],
    [expired, valid, cheaper],
    [valid, cheaper],
  ]) {
    const r = buildShipmentOptions([schedule([sLeg()])], offers);
    const args = [r.options[0], criteria, r.offers, r.options, now] as const;
    assert.equal(quoteRateFor(...args)?.offer.id, "VALID-QQ");
    assert.equal(actionableRateFor(...args)?.offer.id, "VALID-QQ");
    assert.equal(
      buildRoutingProductPrices(
        r.options[0],
        criteria,
        r.offers,
        undefined,
        r.options,
        now,
      ).qq.price?.offer.id,
      "VALID-QQ",
    );
  }
  const all = buildShipmentOptions(
    [schedule([sLeg()])],
    [expired, { ...expired, id: "OLDER" }],
  );
  assert.equal(
    actionableRateFor(all.options[0], criteria, all.offers, all.options, now),
    null,
  );
  assert.equal(
    quoteRateFor(all.options[0], criteria, all.offers, all.options, now)?.offer
      .id,
    "OLD-QQ",
  );
});

test("Prices-only grouping never discards contradictory vessel evidence", () => {
  const first = offer([oLeg()], { id: "VESSEL-A" });
  const conflicting = offer(
    [oLeg({ vesselName: "OTHER EXPRESS", vesselImoNumber: "9000001" })],
    { id: "VESSEL-B" },
  );
  const result = buildShipmentOptions([], [first, conflicting]);
  assert.equal(
    result.options.length,
    2,
    "different known vessels must remain distinct itineraries",
  );
  for (const o of result.offers) {
    const option = result.options.find((s) => s.id === o.scheduleId)!;
    assert.equal(option.legs[0].imoNumber, o.legs![0].vesselImoNumber);
  }
});

test("unnamed Spot cannot bridge conflicting Prices-only vessels or inherit ambiguous availability", () => {
  const unnamed = offer(
    [oLeg({ vesselName: undefined, vesselImoNumber: undefined })],
    { id: "UNKNOWN-SPOT", productType: "QUICK_QUOTES_SPOT" },
  );
  const a = offer([oLeg()], { id: "VESSEL-A" });
  const b = offer(
    [oLeg({ vesselName: "OTHER EXPRESS", vesselImoNumber: "9000001" })],
    { id: "VESSEL-B" },
  );
  for (const input of [
    [unnamed, a, b],
    [a, b, unnamed],
    [a, unnamed, b],
  ]) {
    const result = buildShipmentOptions([], input);
    assert.equal(result.options.length, 3);
    const unknown = result.options.find((o) =>
      o.sourceOfferIds?.includes(unnamed.id),
    )!;
    assert.equal(unknown.legs[0].isDummyVessel, true);
    const answer: OfferDepartureAvailability = {
      carrierCode: "HLCU",
      sourceMode: "LIVE",
      productType: "QUICK_QUOTES_SPOT",
      offered: false,
      status: "CAPACITY",
      reasonCode: "CAPACITY",
      equipment: [],
      routingKey: unknown.routingKey!,
      departureDateTime: "2026-11-20T20:00:00Z",
      legs: [
        {
          serviceName: "RG1",
          voyageNumber: "045W",
          departureLocode: "VNHPH",
          arrivalLocode: "SAJED",
          departureDateTime: "2026-11-20T20:00:00Z",
          arrivalDateTime: "2026-12-05T02:00:00Z",
        },
      ],
    };
    for (const option of result.options) {
      const availability = availabilityForSchedule(
        option,
        [answer],
        result.options,
      );
      assert.equal(availability.linked.length, 0);
      assert.equal(availability.ambiguous.length, 1);
    }
  }
});

test("Copilot re-derives valid same-product price and scope from recorded evidence", async () => {
  const {
    buildGroundingPayload,
    pricingConditionsForFilters,
    validateGrounding,
  } = await import("../shared/aiGrounding.ts");
  const now = Date.parse("2026-11-15T00:00:00Z");
  const old = offer([oLeg()], {
    id: "OLD",
    offerValidTo: "2026-11-14T00:00:00Z",
    equipmentRates: { "40HC": breakdown(100) },
  });
  const current = offer([oLeg()], {
    id: "CURRENT",
    offerValidTo: "2026-11-16T00:00:00Z",
    equipmentRates: { "40HC": breakdown(1800) },
  });
  const schedules = [schedule([sLeg()])];
  const offers = [old, current];
  const unified = buildShipmentOptions(schedules, offers);
  const filters = {
    ...buildInitialPlannerSearchFilters("MOCK"),
    polCode: "VNHPH",
    podCode: "SAJED",
    equipmentType: "40HC" as const,
    containerQuantity: 2,
  };
  const registry = new ProvenanceRegistry(() => now);
  const id = registry.recordSearch(schedules, offers, {
    configFingerprint: "cfg",
    pol: filters.polCode,
    pod: filters.podCode,
    equipmentType: filters.equipmentType,
    containerQuantity: 2,
    pricing: pricingConditionsForFilters(filters),
  });
  const payload = buildGroundingPayload({
    filters,
    schedules: unified.options,
    matchRate: (s) =>
      quoteRateFor(s, criteria, unified.offers, unified.options, now),
    dataMode: { schedules: "LIVE", prices: "LIVE" },
    provenanceId: id,
  });
  payload.options[0].rate!.feeScope = "FORGED";
  payload.options[0].rate!.pricingConditions = "FORGED";
  const result = validateGrounding(
    payload,
    now,
    registry.resolve(id, "cfg").resolver,
  );
  assert.equal(result.optionFacts[0].option.rate?.unitPrice, 1800);
  assert.equal(
    result.optionFacts[0].option.rate?.offerValidTo,
    current.offerValidTo,
  );
  assert.notEqual(result.optionFacts[0].option.rate?.feeScope, "FORGED");
  assert.notEqual(result.optionFacts[0].option.rate!.pricingConditions, "FORGED");
  assert.match(result.optionFacts[0].option.rate!.feeScope!, /SEA/);
});

test("commercial policy shares fee coverage, quantity and cargo conditions; QQ/Spot partial scopes may match", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const { commercialPriceBasis, commercialComparisonIssue } =
    await import("../shared/shipmentOptions.ts");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const selected = quoteRateFor(
    f.schedules[0],
    f.filters,
    f.offers,
    f.schedules,
    now,
  )!;
  const basis = commercialPriceBasis(selected);
  assert.equal(
    commercialComparisonIssue(
      basis,
      { ...basis, unitPrice: 1500, totalPrice: 3000 },
      now,
    ),
    undefined,
  );
  const spot = commercialPriceBasis({
    ...selected,
    offer: { ...selected.offer, productType: "QUICK_QUOTES_SPOT" },
  });
  assert.equal(
    commercialComparisonIssue(basis, spot, now),
    undefined,
    "same partial scope, distinct product terms stay visible",
  );
  for (const changed of [
    { sourceMode: "LIVE" as const },
    { currency: "EUR" },
    { equipmentType: "20GP" },
    { quantity: 3, totalPrice: 3000 },
    { feeScope: "SEA+THC" },
    { pricingConditions: "different cargo" },
    { offerValidTo: undefined },
    { offerValidTo: new Date(now).toISOString() },
    { comparable: false },
  ])
    assert.ok(commercialComparisonIssue(basis, { ...basis, ...changed }, now));
  const surcharge = structuredClone(selected);
  surcharge.breakdown.charges.push({
    ...surcharge.breakdown.charges[0],
    code: "THC",
    category: "SURCHARGE_INCLUDED",
  });
  assert.match(
    commercialComparisonIssue(basis, commercialPriceBasis(surcharge), now)!,
    /phạm vi phí/,
  );
  assert.equal(
    commercialComparisonIssue(
      basis,
      commercialPriceBasis({
        ...selected,
        breakdown: {
          ...selected.breakdown,
          charges: [...selected.breakdown.charges].reverse(),
        },
      }),
      now,
    ),
    undefined,
  );
});

test("all priorities have distinct winners; ordering, recommendation and normalized Best Balance agree", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const winners = {
    LOWEST_PRICE: "COST",
    BEST_BALANCE: "BALANCE",
    EARLIEST_ETA: "ETA",
    SHORTEST_TRANSIT: "TRANSIT",
    FEWEST_TRANSSHIPMENTS: "TRANSFERS",
    EARLIEST_ETD: "DEPARTURE",
  } as const;
  for (const [priority, winner] of Object.entries(winners)) {
    const filters = {
      ...f.filters,
      priority: priority as keyof typeof winners,
    };
    const intel = computeRouteIntelligence(f.schedules, filters, f.offers, now);
    const rec = buildRouteRecommendation(
      intel,
      (s) => quoteRateFor(s, filters, f.offers, f.schedules, now),
      now,
    );
    assert.equal(intel.orderedOptions?.[0].id, `DECISION-${winner}`, priority);
    assert.equal(intel.recommendedOption?.id, `DECISION-${winner}`, priority);
    assert.equal(rec?.schedule.id, `DECISION-${winner}`, priority);
    assert.equal(
      computeRouteIntelligence(
        [...f.schedules].reverse(),
        filters,
        [...f.offers].reverse(),
        now,
      ).recommendedOption?.id,
      rec?.schedule.id,
      "deterministic independent of response order",
    );
  }
  const constrained = computeRouteIntelligence(
    f.schedules,
    { ...f.filters, priority: "LOWEST_PRICE", latestEta: "2026-11-30" },
    f.offers,
    now,
  );
  assert.equal(
    constrained.recommendedOption?.id,
    "DECISION-BALANCE",
    "ETA compliance before lower late price",
  );
  const expired = f.offers.map((o) =>
    o.scheduleId === "DECISION-BALANCE"
      ? { ...o, offerValidTo: new Date(now).toISOString() }
      : o,
  );
  assert.equal(
    computeRouteIntelligence(
      f.schedules,
      { ...f.filters, priority: "BEST_BALANCE" },
      expired,
      now,
    ).recommendedOption?.id,
    "DECISION-COST",
  );
  const clash = structuredClone(f.offers);
  clash[0].equipmentRates["40HC"]!.charges.push({
    ...clash[0].equipmentRates["40HC"]!.charges[0],
    code: "THC",
  });
  const incompatible = computeRouteIntelligence(
    f.schedules,
    { ...f.filters, priority: "LOWEST_PRICE" },
    clash,
    now,
  );
  assert.equal(incompatible.lowestPriceOption, null);
  assert.equal(incompatible.bestBalanceOption, null);
  assert.match(incompatible.priceComparisonIssue!, /phạm vi phí/);
  assert.equal(
    incompatible.orderedOptions?.length,
    6,
    "all source data stays visible",
  );
});

test("comparison shows the actual 55/45 winner and never savings across incompatible fee scopes", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ScheduleCompareModal } =
    await import("../frontend/src/components/ScheduleCompareModal.tsx");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const render = (latestEtaDeadline = "") =>
    renderToStaticMarkup(
      React.createElement(ScheduleCompareModal, {
        now,
        isOpen: true,
        schedules: f.schedules,
        candidateSchedules: f.schedules,
        rateOffers: f.offers,
        latestEtaDeadline,
        equipmentType: "40HC",
        containerQuantity: 2,
        intelligence: computeRouteIntelligence(
          f.schedules,
          f.filters,
          f.offers,
          now,
        ),
        watchlistIds: [],
        onClose() {},
        onToggleWatchlist() {},
        onRemoveFromCompare() {},
      }),
    );
  const compatible = render();
  assert.doesNotMatch(compatible, /Đúng hạn yêu cầu|Trễ hạn yêu cầu/, "no ETA deadline was requested");
  assert.match(render("2026-12-10"), /Đúng hạn yêu cầu/);
  assert.match(render("2026-11-30"), /Trễ hạn yêu cầu/);
  assert.match(
    compatible,
    /BALANCE EXPRESS cân bằng tốt nhất theo 55% thời gian đến và 45% giá/,
  );
  assert.match(compatible, /tiết kiệm \$2,000 USD\/40HC/);
  f.offers[0].equipmentRates["40HC"]!.charges.push({
    ...f.offers[0].equipmentRates["40HC"]!.charges[0],
    code: "THC",
  });
  const incompatible = render();
  assert.match(incompatible, /Khác phạm vi phí/);
  assert.doesNotMatch(incompatible, /tiết kiệm \$/);
  assert.match(incompatible, /\$1,000/);
  assert.match(incompatible, /\$3,000/);
});

test("unknown ETA/transit never becomes an arrival or Best Balance advantage", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  f.schedules[0].eta = "";
  f.schedules[2].transitDays = 0;
  const ranking = computeRouteIntelligence(
    f.schedules,
    { ...f.filters, priority: "BEST_BALANCE" },
    f.offers,
    now,
  );
  assert.equal(ranking.bestBalanceOption?.id, "DECISION-BALANCE");
  assert.equal(ranking.shortestTransitOption?.id, "DECISION-ETA");
  const deadline = computeRouteIntelligence(
    f.schedules,
    { ...f.filters, priority: "LOWEST_PRICE", latestEta: "2026-11-30" },
    f.offers,
    now,
  );
  assert.ok(!deadline.compliantOptions.some((s) => s.id === "DECISION-COST"));
  assert.equal(
    deadline.orderedOptions?.length,
    6,
    "missing data remains visible",
  );
  f.schedules[5].etd = '';
  assert.notEqual(computeRouteIntelligence(f.schedules, { ...f.filters, priority:'EARLIEST_ETD' }, f.offers, now).recommendedOption?.id, 'DECISION-DEPARTURE');
  const rec = buildRouteRecommendation(
    ranking,
    (s) => quoteRateFor(s, f.filters, f.offers, f.schedules, now),
    now,
  );
  assert.ok(
    !rec?.reasonsVi.includes("Kịp hạn ETA yêu cầu"),
    "no deadline was requested",
  );
});

test("Best Balance ties are deterministic and all-missing ETA is explicit in comparison", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ScheduleCompareModal } =
    await import("../frontend/src/components/ScheduleCompareModal.tsx");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const tied = ["TIE-Z", "TIE-A"].map((id) => ({ ...f.schedules[4], id }));
  const offers = tied.map((s) => ({
    ...f.offers[4],
    id: "PRICE-" + s.id,
    scheduleId: s.id,
  }));
  for (const schedules of [tied, [...tied].reverse()])
    assert.equal(
      computeRouteIntelligence(
        schedules,
        { ...f.filters, priority: "BEST_BALANCE" },
        offers,
        now,
      ).recommendedOption?.id,
      "TIE-A",
    );
  const unknown = f.schedules.map((s) => ({ ...s, eta: "", transitDays: 0 }));
  const ranking = computeRouteIntelligence(
    unknown,
    { ...f.filters, priority: "BEST_BALANCE" },
    f.offers,
    now,
  );
  assert.equal(ranking.bestBalanceOption, null);
  assert.equal(ranking.earliestEtaOption, null);
  assert.match(ranking.priceComparisonIssue!, /ETA/);
  const html = renderToStaticMarkup(
    React.createElement(ScheduleCompareModal, {
      now,
      isOpen: true,
      schedules: unknown,
      candidateSchedules: unknown,
      rateOffers: f.offers,
      latestEtaDeadline: "2026-11-30",
      equipmentType: "40HC",
      containerQuantity: 2,
      intelligence: ranking,
      watchlistIds: [],
      onClose() {},
      onToggleWatchlist() {},
      onRemoveFromCompare() {},
    }),
  );
  assert.match(html, /Hãng chưa trả ETA/);
  assert.match(html, /Chưa có ETA để đối chiếu/);
  assert.doesNotMatch(html, /Đúng hạn yêu cầu/);
  assert.doesNotMatch(html, /tiết kiệm \$/);
});

test("USD budget shares commercial eligibility and never treats EUR/VND as USD", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const { filterPlannerOptions } = await import("../shared/intelligence.ts");
  const { withinUsdBudget } = await import("../shared/shipmentOptions.ts");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const rate = quoteRateFor(f.schedules[0], f.filters, f.offers, f.schedules, now)!;
  assert.equal(withinUsdBudget(rate, 1000, now), true);
  assert.equal(withinUsdBudget(rate, 999, now), false);
  for (const currency of ["EUR", "VND"]) {
    const changed = structuredClone(rate);
    changed.currency = changed.breakdown.currency = currency;
    changed.breakdown.isComparableInCurrency = true;
    assert.equal(withinUsdBudget(changed, 2000, now), false);
  }
  for (const change of ["expiry", "scope", "comparable"] as const) {
    const changed = structuredClone(f.offers);
    if (change === "expiry") changed[0].offerValidTo = undefined;
    if (change === "scope") changed[0].equipmentRates["40HC"]!.charges = [];
    if (change === "comparable") changed[0].isCompleteComparable = false;
    assert.ok(
      !filterPlannerOptions(
        f.schedules,
        { ...f.filters, maxBudgetPerContainerUsd: 1000 },
        changed,
        now,
      ).some((s) => s.id === f.schedules[0].id),
    );
  }
});

test("comparison uses verified EUR-to-EUR basis for savings without USD labels", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ScheduleCompareModal } =
    await import("../frontend/src/components/ScheduleCompareModal.tsx");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  for (const offer of f.offers) {
    const b = offer.equipmentRates["40HC"]!;
    b.currency = "EUR";
    b.isComparableInCurrency = true;
    b.charges.forEach((c: EquipmentRateBreakdown["charges"][number]) => (c.currency = "EUR"));
    offer.isCompleteComparable = false; // legacy USD-only flag stays false
  }
  const render = () =>
    renderToStaticMarkup(
      React.createElement(ScheduleCompareModal, {
        now,
        isOpen: true,
        schedules: f.schedules,
        candidateSchedules: f.schedules,
        rateOffers: f.offers,
        latestEtaDeadline: "",
        equipmentType: "40HC",
        containerQuantity: 2,
        intelligence: computeRouteIntelligence(f.schedules, f.filters, f.offers, now),
        watchlistIds: [],
        onClose() {},
        onToggleWatchlist() {},
        onRemoveFromCompare() {},
      }),
    );
  const rec = buildRouteRecommendation(
    computeRouteIntelligence(f.schedules, { ...f.filters, priority: "BEST_BALANCE" }, f.offers, now),
    (s) => quoteRateFor(s, f.filters, f.offers, f.schedules, now),
    now,
  )!;
  assert.ok(rec.reasonsVi.includes("Cân bằng tốt nhất giữa giá so sánh được và thời gian đến"));
  const html = render();
  assert.match(html, /tiết kiệm €2,000 EUR\/40HC, tổng €4,000 EUR/);
  assert.doesNotMatch(html, /USD|\$/);
  const { buildGroundingPayload, validateGrounding, assessAnswer, pricingConditionsForFilters } =
    await import("../shared/aiGrounding.ts");
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(f.schedules, f.offers, {
    configFingerprint: "eur",
    pol: f.filters.polCode,
    pod: f.filters.podCode,
    equipmentType: "40HC",
    containerQuantity: 2,
    pricing: pricingConditionsForFilters(f.filters),
    filters: f.filters,
  });
  const client = buildGroundingPayload({
    filters: f.filters,
    schedules: f.schedules,
    matchRate: (s) => quoteRateFor(s, f.filters, f.offers, f.schedules, now),
    dataMode: { schedules: "MOCK", prices: "MOCK" },
  });
  assert.ok(
    client.options.every((o) => o.rate?.comparable === true),
    "browser and server share EUR scope",
  );
  const { quotationEvidenceView } = await import("../shared/shipmentInsights.ts");
  const rate = quoteRateFor(f.schedules[0], f.filters, f.offers, f.schedules, now)!;
  const view = quotationEvidenceView({
    schedule: f.schedules[0],
    offer: rate.offer,
    baseUnit: String(rate.unitPrice),
    equipmentType: rate.equipmentType,
    quantity: 2,
    currency: "EUR",
    comparable: false,
    warning: "Legacy USD-only warning",
    sourceMode: "MOCK",
    customerName: "Synthetic customer",
    rfqId: null,
    rfqVersion: null,
  });
  assert.equal(view.comparable, true);
  assert.equal(view.warning, "");
  const facts = validateGrounding(
    buildGroundingPayload({
      filters: f.filters,
      schedules: f.schedules,
      matchRate: (s) => quoteRateFor(s, f.filters, f.offers, f.schedules, now),
      dataMode: { schedules: "MOCK", prices: "MOCK" },
    }),
    now,
    registry.resolve(id, "eur").resolver,
  ).optionFacts;
  assert.equal(
    assessAnswer({
      reply: "ECONOMY EXPRESS rẻ hơn EARLY EXPRESS.",
      optionFacts: facts,
      approvedCitedTexts: [],
      draftCitedTexts: [],
      userSources: [],
      now,
    }).status,
    "VERIFIED",
  );

  f.schedules[0].eta = "";
  assert.match(render(), /chưa đủ ETA để tính chênh lệch ngày đến/);
  assert.doesNotMatch(render(), /cùng ngày đến/);
});

test("incomplete Prices routing stays visible with unknown transit/transfers, never direct zero", async () => {
  const { formatTransitDays, formatTransshipment, transshipmentCountOf } =
    await import("../shared/shipmentInsights.ts");
  const { filterPlannerOptions } = await import("../shared/intelligence.ts");
  for (const legs of [[], [oLeg({ arrivalLocode: "MYTPP", arrivalDateTime: undefined })]]) {
    const o = offer(legs, {
      transitTimeDays: undefined,
      placeOfReceiptDate: undefined,
      placeOfDeliveryDateTime: undefined,
    });
    const option = buildShipmentOptions([], [o]).options[0];
    assert.ok(option);
    assert.equal(option.transitDays, undefined);
    assert.equal(option.transshipmentCount, undefined);
    assert.equal(
      transshipmentCountOf({ ...option, transshipmentCount: 0 }),
      undefined,
      "legacy zero cannot manufacture direct evidence",
    );
    assert.equal(formatTransitDays(option.transitDays), "Chưa có thời gian vận chuyển");
    assert.equal(formatTransitDays(0), "Chưa có thời gian vận chuyển");
    assert.equal(formatTransshipment(option), "Chưa rõ chuyển tải");
    assert.equal(
      filterPlannerOptions([option], { ...decisionFilters(), etdFrom: "2026-11-12" }, []).length,
      1,
    );
    const ranking = computeRouteIntelligence([option], decisionFilters(), [], Date.now());
    assert.equal(ranking.shortestTransitOption, null);
    assert.equal(ranking.fewestTransshipmentOption, null);
    assert.ok(
      !buildRouteRecommendation(ranking, () => null)?.reasonsVi.some((r) =>
        /Đi thẳng|Kịp hạn/.test(r),
      ),
    );
  }
});

test("a partial vessel leg cannot become arrival at the offer destination", () => {
  const partial = offer([oLeg({ arrivalLocode: "MYTPP", arrivalLocationName: "Intermediate port" })], {
    placeOfReceiptDate: undefined,
    placeOfDeliveryDateTime: undefined,
    transitTimeDays: undefined,
  });
  const option = buildShipmentOptions([], [partial]).options[0];
  assert.equal(option.eta, "");
  assert.notEqual(option.pod.name, "Intermediate port");
  assert.equal(option.transitDays, undefined);
  assert.equal(option.transshipmentCount, undefined);
});

test("offer expiry never falls back to the sailing window in evidence or customer drafts", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const { quotationEvidenceView, buildCustomerQuoteDraft, getOfferValidity } =
    await import("../shared/shipmentInsights.ts");
  const now = Date.parse("2026-11-13T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const rate = quoteRateFor(f.schedules[0], f.filters, f.offers, f.schedules, now)!;
  rate.offer.offerValidTo = undefined;
  rate.offer.validTo = "2999-12-31";
  const stored = {
    schedule: f.schedules[0],
    offer: rate.offer,
    baseUnit: String(rate.unitPrice),
    equipmentType: rate.equipmentType,
    quantity: rate.quantity,
    currency: rate.currency,
    comparable: true,
    warning: "",
    sourceMode: "LIVE" as const,
    validUntil: "2999-12-31",
    customerName: "Synthetic customer",
    rfqId: null,
    rfqVersion: null,
  };
  const before = structuredClone(stored);
  assert.equal(quotationEvidenceView(stored).validUntil, undefined);
  assert.deepEqual(stored, before, "read views must not rewrite immutable evidence");
  for (const lang of ["vi", "en"] as const) {
    const draft = buildCustomerQuoteDraft({
      schedule: f.schedules[0],
      rate,
      markupPerContainer: 0,
      lang,
      formatDate: (v) => v,
      validity: { state: "VALID", expiresAt: "2998-01-01", tone: "success", labelVi: "" },
    });
    assert.match(
      draft.body,
      lang === "vi" ? /Hiệu lực báo giá đến: Chưa xác định/ : /Valid until: Not provided/,
    );
    assert.doesNotMatch(draft.body, /2999-12-31|2998-01-01/);
  }
  rate.offer.offerValidTo = "2026-11-12T23:59:59Z";
  assert.equal(
    getOfferValidity(rate.offer, now).state,
    "EXPIRED",
    "future sailing window does not renew offer",
  );
  assert.equal(quotationEvidenceView(stored).validUntil, rate.offer.offerValidTo);
});

test("ETA deadline evaluation is identical for unknown, on-time and late options across Planner and comparison", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const { evaluateEtaDeadline } = await import("../shared/shipmentInsights.ts");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AIShipmentPlanner } = await import("../frontend/src/components/AIShipmentPlanner.tsx");
  const { ScheduleCompareModal } =
    await import("../frontend/src/components/ScheduleCompareModal.tsx");
  const now = Date.parse("2026-11-13T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const deadline = "2026-12-31";
  assert.deepEqual(evaluateEtaDeadline("2027-01-02 12:00", deadline), {
    state: "LATE",
    daysLate: 2,
  });
  assert.equal(evaluateEtaDeadline("2026-12-31 23:59", deadline).state, "ON_TIME");
  assert.equal(evaluateEtaDeadline("2026-12-30", deadline).state, "ON_TIME");
  assert.equal(evaluateEtaDeadline("2026-12-31", "Not provided").state, "NO_DEADLINE");
  for (const eta of ["", "Not provided", "unknown", "2026-02-31 00:00"]) {
    assert.deepEqual(evaluateEtaDeadline(eta, deadline), { state: "UNKNOWN" });
    const schedules = [{ ...f.schedules[0], eta }];
    const filters = { ...f.filters, latestEta: deadline };
    const intelligence = computeRouteIntelligence(schedules, filters, [], now);
    assert.equal(intelligence.compliantOptions.length, 0);
    assert.equal(intelligence.earliestEtaOption, null);
    assert.equal(intelligence.nonCompliantOptions.length, 0);
    assert.equal(intelligence.orderedOptions!.length, 1);
    const rec = buildRouteRecommendation(intelligence, () => null, now)!;
    assert.ok(!rec.reasonsVi.some((r) => /Kịp hạn/.test(r)));
    assert.ok(!rec.risks.some((r) => r.code === "ETA_OVERDUE"));
    const noop = () => {};
    const props = {
      now,
      filters,
      schedules,
      intelligence,
      sortBy: filters.priority,
      linkedRequest: null,
      compareIds: [],
      watchlistIds: [],
      isSearching: false,
      highlightedScheduleId: null,
      onUpdateFilters: noop,
      onClearLinkedRequest: noop,
      onNavigateToRequests: noop,
      onChangeSortBy: noop,
      onToggleCompare: noop,
      onOpenCompareModal: noop,
      onClearCompare: noop,
      onSelectScheduleDetail: noop,
      onToggleWatchlist: noop,
      onTriggerSearch: noop,
      onClearHighlight: noop,
    };
    const planner = renderToStaticMarkup(React.createElement(AIShipmentPlanner, props));
    assert.doesNotMatch(planner, /Trễ hạn|Kịp hạn|Đúng hạn/);
    const comparison = renderToStaticMarkup(
      React.createElement(ScheduleCompareModal, {
        now,
        isOpen: true,
        schedules,
        intelligence,
        latestEtaDeadline: deadline,
        equipmentType: "40HC",
        containerQuantity: 2,
        rateOffers: [],
        watchlistIds: [],
        onClose: noop,
        onToggleWatchlist: noop,
        onRemoveFromCompare: noop,
      }),
    );
    assert.match(comparison, /Chưa có ETA để đối chiếu/);
    assert.doesNotMatch(comparison, /Trễ hạn yêu cầu|Đúng hạn yêu cầu/);
  }
});
