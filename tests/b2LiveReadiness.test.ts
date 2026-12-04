/** B2 — LIVE readiness contracts (stubbed carrier HTTP, synthetic data, no keys). */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildAndValidateHapagOfferRequest,
  HapagLloydPricesHttpClient,
  normalizeHapagOfferResponse,
  type HlErrorReason,
  type HlOfferResponse,
} from "../backend/carriers/hapagLloydPricesAdapter.ts";
import {
  normalizeHapagPointToPointResponse,
  normalizeHapagVesselScheduleResponse,
  validateAndMapHapagScheduleQuery,
} from "../backend/carriers/hapagLloydScheduleAdapter.ts";
import { HapagLloydCarrierAdapter } from "../backend/carriers/hapagLloydCarrierAdapter.ts";
import {
  bindingRateLimitWindow,
  buildInitialPlannerSearchFilters,
  classifyProbeResult,
  mapPlannerFiltersToCarrierRequests,
  parseCarrierRateLimitHeaders,
  PRICES_ALLOWED_DG_IMO_CLASSES,
  resolveCutOffCode,
  resolvePricesDeparture,
  SCHEDULE_CUTOFF_DICTIONARY,
  type NormalizedRateSearchRequest,
} from "../shared/carrierCore.ts";
import {
  availabilityChipVi,
  availabilityStatusVi,
  buildRoutingProductPrices,
  comparePreviousOffer,
  describeOfferDgp,
  describeSourceBasisVi,
  groupOfferAvailability,
  isPreviousOfferExpired,
  offerProductSemanticsVi,
  productStateOf,
  spotStateForOffer,
  summarizeSpotAvailability,
} from "../shared/offerPricePresentation.ts";
import { buildDeadlineTimeline, getErrorGuidance, getOfferRiskFlags, getOfferValidity } from "../shared/shipmentInsights.ts";
import {
  availabilityForSchedule,
  availabilityMatchesSchedule,
  isUnknownVessel,
  matchOfferAcrossSchedules,
  matchOfferLegToVesselSchedule,
  vesselDisplayName,
} from "../shared/sourceMatching.ts";
import { b2PointToPoint, b2PricesResponse, syntheticCarrierFixture } from "./fixtures/b2Live.ts";
import { ProductPricePair, SpotStatusChip, LiveStatusBar, effectiveRemainingCalls, cooldownRemainingMs } from "../frontend/src/components/ui.tsx";
import { formatViDateTime } from "../shared/intelligence.ts";
import { matchApplicableRateForSchedule } from "../shared/oceanDomain.ts";
import { buildGroundingPayload, pricingConditionsForFilters, validateGrounding } from "../shared/aiGrounding.ts";
import { ProvenanceRegistry } from "../backend/provenance.ts";
import type { ScheduleOption } from "../shared/types.ts";

const DAY = 86_400_000;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
const today = ymd(Date.now());
const departure = new Date(Date.parse(`${ymd(Date.now() + 7 * DAY)}T20:00:00Z`));

const base: NormalizedRateSearchRequest = {
  placeOfReceipt: "VNHPH",
  placeOfDelivery: "DEHAM",
  equipmentType: "40HC",
  quantity: 1,
  cargoGrossWeight: 28000,
  earliestDepartureDate: ymd(Date.now() + 7 * DAY),
  customerIdentifier: "contact-18@example.test",
  productIdentifiers: ["QUICK_QUOTES", "QUICK_QUOTES_SPOT"],
  receiptTypeAtOrigin: "CY",
  deliveryTypeAtDestination: "CY",
};
const validate = (patch: Partial<NormalizedRateSearchRequest>) =>
  buildAndValidateHapagOfferRequest({ ...base, ...patch }, { strictLiveMode: true, referenceToday: today });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("DG: three Prices request modes (flag only / IMO class / UN number) are valid and sent as declared", () => {
  const flag = validate({ isHazardous: true });
  assert.ok(flag.valid);
  if (flag.valid) {
    assert.equal(flag.payload.commodity.isHazardous, true);
    assert.equal(flag.payload.commodity.imoClass, undefined);
    assert.equal(flag.payload.commodity.unNumber, undefined);
  }
  const imo = validate({ isHazardous: true, imoClass: "3" });
  assert.ok(imo.valid && imo.payload.commodity.imoClass === "3" && imo.payload.commodity.unNumber === undefined);
  const un = validate({ isHazardous: true, unNumber: "1263" });
  assert.ok(un.valid && un.payload.commodity.unNumber === "1263" && un.payload.commodity.imoClass === undefined);
  const both = validate({ isHazardous: true, imoClass: "4.2", unNumber: "1361" });
  assert.ok(both.valid);
  for (const c of PRICES_ALLOWED_DG_IMO_CLASSES) assert.ok(validate({ isHazardous: true, imoClass: c }).valid, c);
});

test("DG: prohibited IMO 1 (all divisions), 6.2 and 7 stay excluded; free-form classes and bad UN rejected", () => {
  for (const c of ["1", "1.4", "1.4S", "6.2", "7", "7.1"]) {
    const r = validate({ isHazardous: true, imoClass: c });
    assert.equal(r.valid, false, c);
    if (!r.valid) assert.equal(r.error.code, "DANGEROUS_GOODS_RESTRICTION", c);
  }
  const free = validate({ isHazardous: true, imoClass: "3.3" });
  assert.ok(!free.valid && free.error.code === "PRICES_INVALID_IMO_CLASS");
  const badUn = validate({ isHazardous: true, unNumber: "12" });
  assert.ok(!badUn.valid && badUn.error.code === "PRICES_INVALID_UN_NUMBER");
  const noFlag = validate({ isHazardous: false, imoClass: "3" });
  assert.ok(!noFlag.valid && noFlag.error.code === "PRICES_DG_DETAILS_WITHOUT_FLAG");
});

test("DG: offers carry the DGP estimation basis; the DGP line is shown with its level", () => {
  for (const [patch, mode, label] of [
    [{ isHazardous: true }, "FLAG_ONLY", /mặc định/],
    [{ isHazardous: true, imoClass: "4.2" }, "IMO_CLASS", /cao nhất IMO 4\.2/],
    [{ isHazardous: true, imoClass: "4.2", unNumber: "1361" }, "UN_NUMBER", /UN 1361/],
  ] as const) {
    const v = validate(patch);
    assert.ok(v.valid);
    if (!v.valid) continue;
    const { offers } = normalizeHapagOfferResponse(b2PricesResponse(v.payload, departure), "LIVE");
    assert.equal(offers[0].dangerousGoods?.requestMode, mode);
    const dgp = describeOfferDgp(offers[0], offers[0].equipmentRates["40HC"]!);
    assert.equal(dgp?.charge?.amount, 250);
    assert.match(dgp!.labelVi, label);
    assert.match(dgp!.labelVi, /mức cuối khi booking/);
  }
});

test("regression case: SEA separate from the partial USD subtotal; QQ vs QQS semantics; quote handoff basis", () => {
  const v = validate({ isHazardous: true, imoClass: "4.2", unNumber: "1361" });
  assert.ok(v.valid);
  if (!v.valid) return;
  const { offers, errors } = normalizeHapagOfferResponse(b2PricesResponse(v.payload, departure), "LIVE");
  assert.deepEqual(errors, []);
  const qq = offers.find((o) => o.productType === "QUICK_QUOTES")!;
  const basis = describeSourceBasisVi(qq, "40HC")!;
  assert.match(basis, /^Cước biển SEA 4610 USD\/40HC; phần phí USD\/container 5487 \(chưa all-in, còn \d+ nhóm phí/);
  assert.match(offerProductSemanticsVi("QUICK_QUOTES"), /phụ phí cập nhật khi booking/);
  assert.match(offerProductSemanticsVi("QUICK_QUOTES_SPOT"), /giá khóa.*đặt ngay trên portal/i);
});

test("Every Prices ErrorReason keeps valid offers, is a business restriction (except TECHNICAL_ERROR) and has guidance", () => {
  const reasons: HlErrorReason[] = [
      "MISSING_INFORMATION",
      "RESTRICTIONS",
      "CAN_NOT_BE_OFFERED",
      "USER_UNKNOWN",
      "MISSING_PERMISSIONS",
      "TECHNICAL_ERROR",
      "JONES_ACT",
      "OPTIMIZED_ROUTING",
      "INLAND_UNAVAILABLE",
      "CAPACITY",
      "INLAND_RESTRICTIONS",
      "DANGEROUS_GOODS_RESTRICTION",
      "COMMODITY_PROHIBITED_FOR_REEFER_AND_SPOT",
      "IN_GAUGE_PROHIBITED",
      "QQS_CAN_NOT_BE_OFFERED_FOR_LIGHT_USER",
      "SOC_PROHIBITED_FOR_SPOT",
      "NO_ROUTE_FOR_EQUIPMENT",
      "DEPARTURE_DATE_TO_EARLY"
  ];
  assert.equal(reasons.length, 18);
  const v = validate({});
  assert.ok(v.valid);
  if (!v.valid) return;
  for (const reason of reasons) {
    const body = b2PricesResponse(v.payload, departure);
    body.overarchingErrorReason = reason;
    body.offers.push({ ...body.offers[0], carrierOfferRequestReference: `UNAVAILABLE-${reason}`, equipments: [], errorReason: reason });
    const res = normalizeHapagOfferResponse(body, "LIVE");
    assert.equal(res.offers.length, 2, `${reason}: valid offers kept`);
    const top = res.errors.find((e) => e.code === reason && /overarching/.test(e.technicalDetail || ""));
    assert.ok(top, reason);
    assert.equal(top!.category, reason === "TECHNICAL_ERROR" ? "API_ERROR" : "BUSINESS_RESTRICTION", reason);
    assert.ok(!/undefined/.test(top!.messageVi), reason);
    assert.ok(getErrorGuidance(reason), `${reason}: actionable guidance`);
  }
});

test("HTTP 409 is a business error (not validation); 401/403 entitlement; network separately — probe classification", async () => {
  const client = (status: number, body: unknown) =>
    new HapagLloydPricesHttpClient({ clientId: "SYNTHETIC", clientSecret: "SYNTHETIC", fetchImpl: async () => json(body, status) });
  const v = validate({});
  assert.ok(v.valid);
  if (!v.valid) return;
  const r409 = await client(409, { status: 409, title: "Business Error", detail: "synthetic" }).postPrices(v.payload);
  assert.ok(!r409.ok && r409.error.category === "BUSINESS_RESTRICTION" && r409.error.code === "BUSINESS_HTTP_409");
  assert.ok(getErrorGuidance("BUSINESS_HTTP_409"));
  const r403 = await client(403, { httpCode: "403", httpMessage: "Forbidden" }).postPrices(v.payload);
  assert.ok(!r403.ok && r403.error.category === "AUTH_ERROR");
  const live = { sourceMode: "LIVE" as const };
  assert.equal(classifyProbeResult({ ...live, status: "ERROR", error: !r409.ok ? r409.error : undefined }).classification, "BUSINESS");
  assert.equal(classifyProbeResult({ ...live, status: "ERROR", error: !r403.ok ? r403.error : undefined }).classification, "ENTITLEMENT");
  const net = await new HapagLloydPricesHttpClient({
    clientId: "SYNTHETIC",
    clientSecret: "SYNTHETIC",
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  }).postPrices(v.payload);
  assert.equal(classifyProbeResult({ ...live, status: "ERROR", error: !net.ok ? net.error : undefined }).classification, "NETWORK");
  assert.equal(classifyProbeResult({ ...live, status: "SUCCESS" }).classification, "CONNECTED");
  assert.equal(classifyProbeResult({ sourceMode: "MOCK", status: "SUCCESS" }).classification, "NOT_SENT");
  assert.equal(
    classifyProbeResult({ ...live, status: "ERROR", error: { carrierCode: "HLCU", carrierName: "x", category: "RATE_LIMIT", code: "PRICES_LOCAL_MIN_INTERVAL_GUARD", messageVi: "chờ", technicalDetail: "local" } }).classification,
    "NOT_SENT",
  );
});

test("A refused REFRESH (409) never wipes still-valid cached offers; 60 s gap and cache hold", async () => {
  let calls = 0;
  let status = 200;
  const adapter = new HapagLloydCarrierAdapter({
    pricesMode: "LIVE",
    schedulesMode: "MOCK",
    pricesClientId: "SYNTHETIC",
    pricesClientSecret: "SYNTHETIC",
    defaultCustomerIdentifier: "contact-18@example.test",
    fetchImpl: async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body));
      return status === 200 ? json(b2PricesResponse(body, departure)) : json({ status: 409, title: "Business Error" }, 409);
    },
  });
  adapter.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 3_600_000 } } });
  const first = await adapter.searchRates(base);
  assert.equal(first.status, "SUCCESS");
  assert.equal(first.items.length, 2);
  status = 409;
  const refreshed = await adapter.searchRates(base, { livePolicy: "REFRESH" });
  assert.equal(calls, 2, "the refresh was really sent");
  assert.equal(refreshed.items.length, 2, "cached offers kept");
  assert.equal(refreshed.freshness?.origin, "CACHE");
  assert.ok(refreshed.warnings?.some((w) => /Làm mới chưa thành công/.test(w)));
  // The authorized 60 s gap: a second explicit call inside the window is refused locally.
  adapter.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 3_600_000 } } });
  const blocked = await adapter.searchRates({ ...base, cargoGrossWeight: 20000 });
  assert.equal(blocked.error?.code, "PRICES_LOCAL_MIN_INTERVAL_GUARD");
  assert.equal(calls, 2, "nothing sent inside the 60 s gap");
  const cacheOnly = await adapter.searchRates(base, { livePolicy: "CACHE_ONLY" });
  assert.equal(cacheOnly.items.length, 2);
  assert.equal(calls, 2, "automatic (CACHE_ONLY) loads never call the carrier");
});

test("Per-API dates: an earlier departure still searches Schedules; Prices uses a later date only on request", () => {
  const filters = { ...buildInitialPlannerSearchFilters("LIVE"), polCode: "VNHPH", podCode: "DEHAM", etdFrom: today, containerQuantity: 1, cargoGrossWeightKg: 28000 };
  assert.equal(filters.etdTo, "", "LIVE: no ETD-end pre-fill");
  assert.equal(filters.latestEta, "", "LIVE: no ETA-end pre-fill");
  const early = resolvePricesDeparture(filters);
  assert.equal(early.tooEarlyForPrices, true);
  assert.equal(early.usesPricesOnlyDate, false);
  const mapped = mapPlannerFiltersToCarrierRequests(filters, { strictLivePrices: true, strictLiveSchedules: true });
  assert.equal(mapped.scheduleQuery.departureStartDate, today);
  assert.ok(validateAndMapHapagScheduleQuery(mapped.scheduleQuery, { strictLiveMode: true, referenceToday: today }).valid);
  const prices = buildAndValidateHapagOfferRequest({ ...mapped.rateRequest, customerIdentifier: "contact-18@example.test" }, { strictLiveMode: true, referenceToday: today });
  assert.ok(!prices.valid && prices.error.code === "PRICES_DEPARTURE_TOO_SOON", "no silent shift, no network");

  const chosen = { ...filters, pricesEarliestDeparture: early.minPricesDate };
  const later = mapPlannerFiltersToCarrierRequests(chosen, { strictLivePrices: true, strictLiveSchedules: true });
  assert.equal(later.scheduleQuery.departureStartDate, today, "Schedules keep the user's date");
  assert.equal(later.rateRequest.earliestDepartureDate, early.minPricesDate);
  assert.ok(buildAndValidateHapagOfferRequest({ ...later.rateRequest, customerIdentifier: "contact-18@example.test" }, { strictLiveMode: true, referenceToday: today }).valid);
  // Editing the date later than the Prices-only date makes it irrelevant (never silently earlier).
  assert.equal(resolvePricesDeparture({ ...chosen, etdFrom: ymd(Date.now() + 10 * DAY) }).pricesFrom, ymd(Date.now() + 10 * DAY));
  // Latest arrival stays capped at 42 days for Prices only.
  const capped = mapPlannerFiltersToCarrierRequests({ ...chosen, latestEta: ymd(Date.now() + 90 * DAY) });
  assert.equal(capped.rateRequest.latestArrivalDate, ymd(Date.parse(`${early.minPricesDate}T00:00:00Z`) + 42 * DAY));
  assert.equal(capped.scheduleQuery.arrivalEndDate, ymd(Date.now() + 90 * DAY));
});

test("STA/SPA are booking-acceptance cut-offs per DCSA v1.0.2, shown with source timezone, never as an opening", () => {
  const codes = [["DCO", "Documentation cut-off"], ["VCO", "VGM cut-off"], ["FCO", "FCL delivery cut-off"], ["LCO", "LCL delivery cut-off"], ["PCO", "Port cut-off"], ["ECP", "Empty container pick-up date and time"], ["EFC", "Earliest full-container delivery date"], ["RCO", "Reefer cut-off"], ["DGC", "Dangerous Goods cut-off"], ["OBC", "OOG/BB cut-off"], ["TCO", "Transhipment cut-off"], ["STA", "Standard booking acceptance"], ["SPA", "Special booking acceptance"], ["CUA", "Customs Acceptance"], ["AFC", "Advanced filling cut-off"]];
  assert.equal(codes.length, 15);
  for (const [code, name] of codes) assert.equal(SCHEDULE_CUTOFF_DICTIONARY[code]?.specName, name, code);
  assert.equal(SCHEDULE_CUTOFF_DICTIONARY.STA.specName, "Standard booking acceptance");
  assert.equal(SCHEDULE_CUTOFF_DICTIONARY.SPA.specName, "Special booking acceptance");
  const src = fs.readFileSync(new URL("../backend/carriers/hapagLloydScheduleAdapter.ts", import.meta.url), "utf8");
  assert.ok(!/terminal acceptance|Special cargo acceptance/i.test(src));

  const { schedules } = normalizeHapagPointToPointResponse(b2PointToPoint(departure), "LIVE");
  const s = schedules[0];
  const sta = s.cutOffs.find((c) => c.dcsaCode === "STA")!;
  assert.match(sta.name, /Standard booking acceptance/);
  assert.equal(sta.timezone, "UTC+7");
  const timeline = buildDeadlineTimeline(s, undefined, Date.now());
  const entry = timeline.find((e) => e.key === "STA")!;
  assert.equal(entry.labelVi, "Hạn nhận booking thường");
  assert.equal(entry.timezone, "UTC+7");
  assert.match(entry.noteVi || "", /Không phải giờ mở booking/);
  assert.ok(!timeline.some((e) => /mở booking/i.test(e.labelVi)));
  // The same instant from Schedules (port-local +07:00) and Prices (UTC) is one deadline with both sources.
  const v = validate({});
  assert.ok(v.valid);
  if (!v.valid) return;
  const offer = normalizeHapagOfferResponse(b2PricesResponse(v.payload, departure), "LIVE").offers[0];
  const merged = buildDeadlineTimeline(s, offer, Date.now()).filter((e) => e.key === "FCL");
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].sources.sort(), ["Báo giá", "Lịch tàu"]);
  assert.equal(merged[0].timezone, "UTC+7");
});

test("Offer ↔ schedule from the synthetic carrier pair: QQ matched per leg, QQS (other voyage) not linked", () => {
  const v = validate({});
  assert.ok(v.valid);
  if (!v.valid) return;
  const { offers } = normalizeHapagOfferResponse(b2PricesResponse(v.payload, departure), "LIVE");
  const { schedules } = normalizeHapagPointToPointResponse(b2PointToPoint(departure), "LIVE");
  assert.equal(schedules[0].legs[1].importVoyageNumber, "200E");
  const qq = matchOfferAcrossSchedules(offers.find((o) => o.productType === "QUICK_QUOTES")!, schedules);
  assert.equal(qq.status, "MATCHED");
  assert.equal(qq.confidence, "HIGH");
  const qqs = matchOfferAcrossSchedules(offers.find((o) => o.productType === "QUICK_QUOTES_SPOT")!, schedules);
  assert.equal(qqs.status, "UNMATCHED");
  assert.match(qqs.reasonVi, /Chưa ghép được: Chặng 2: Số chuyến không khớp/);
});

test("Δ so với lần tra trước never mixes MOCK/LIVE, product, equipment, route or currency", () => {
  const v = validate({});
  assert.ok(v.valid);
  if (!v.valid) return;
  const now = normalizeHapagOfferResponse(b2PricesResponse(v.payload, departure), "LIVE").offers;
  const prev = normalizeHapagOfferResponse(b2PricesResponse(v.payload, departure), "LIVE").offers.map((o) => ({
    ...o,
    id: `PREV-${o.id}`,
    equipmentRates: {
      ...o.equipmentRates,
      "40HC": {
        ...o.equipmentRates["40HC"]!,
        charges: o.equipmentRates["40HC"]!.charges.map((c) => (c.code === "SEA" ? { ...c, amount: 4362 } : c)),
      },
    },
  }));
  const qq = now[0];
  const seen = "2026-11-01T00:00:00.000Z";
  const delta = comparePreviousOffer(qq, prev[0], "40HC", seen);
  assert.equal(delta?.deltaOceanFreight, 248);
  assert.equal(delta?.previousOceanFreight, 4362);
  assert.equal(delta?.currency, "USD");
  assert.equal(comparePreviousOffer(qq, { ...prev[0], sourceMode: "MOCK" }, "40HC", seen), null, "MOCK vs LIVE");
  assert.equal(comparePreviousOffer(qq, prev[1], "40HC", seen), null, "QQ vs QQS");
  assert.equal(comparePreviousOffer(qq, prev[0], "20GP", seen), null, "other equipment");
  assert.equal(comparePreviousOffer(qq, { ...prev[0], podCode: "NLRTM" }, "40HC", seen), null, "other route");
  assert.equal(comparePreviousOffer(qq, qq, "40HC", seen), null, "same offer is not 'previous'");
  const eur = { ...prev[0], equipmentRates: { "40HC": { ...prev[0].equipmentRates["40HC"]!, charges: prev[0].equipmentRates["40HC"]!.charges.map((c) => ({ ...c, currency: "EUR" })) } } };
  assert.equal(comparePreviousOffer(qq, eur, "40HC", seen), null, "other currency");
});

// ===========================================================================
// Example responses with a fixed clock and a local transport.
// ===========================================================================

const PILOT_NOW = Date.parse("2026-11-11T12:00:00Z"); // offerValidTo 17:34:48Z ≈ +5.6 h
const pilotPrices = () => syntheticCarrierFixture<HlOfferResponse>("prices-qq-qqs-dg.json");
const pilotMeta = syntheticCarrierFixture<Record<string, Record<string, unknown>>>("response-meta.json");
const pilotRoutes = () => normalizeHapagPointToPointResponse(syntheticCarrierFixture("point-to-point.json"), "LIVE");
const pilotVessels = () => normalizeHapagVesselScheduleResponse(syntheticCarrierFixture("vessel-schedules.json"), "LIVE");
const pilotRequest: NormalizedRateSearchRequest = {
  ...base,
  placeOfDelivery: "SAJED",
  earliestDepartureDate: "2026-11-21",
  isHazardous: true,
  imoClass: "4.2",
  unNumber: "1361",
};
const pricesHeaders = (remaining = String(pilotMeta.prices["x-ratelimit-remaining"])) => ({
  "Content-Type": "application/json",
  "x-ratelimit-limit": String(pilotMeta.prices["x-ratelimit-limit"]),
  "x-ratelimit-remaining": remaining,
});
const pilotAdapter = (respond: () => Response, sent: { n: number }) => {
  const adapter = new HapagLloydCarrierAdapter({
    pricesMode: "LIVE",
    schedulesMode: "MOCK",
    pricesClientId: "SYNTHETIC",
    pricesClientSecret: "SYNTHETIC",
    defaultCustomerIdentifier: "contact-18@example.test",
    fetchImpl: async () => {
      sent.n += 1;
      return respond();
    },
  });
  adapter.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 0 } } });
  return adapter;
};

test("Fixture case 1: POST /quotations real HTTP 200 + expires, no Location, is a created quotation (never retried)", async () => {
  const q = syntheticCarrierFixture<{ status: number; headers: Record<string, string>; body: Record<string, string> }>("quotation.json");
  let dispatched = 0;
  const client = (status: number, body: unknown, headers: Record<string, string>) =>
    new HapagLloydPricesHttpClient({
      clientId: "SYNTHETIC",
      clientSecret: "SYNTHETIC",
      fetchImpl: async () => {
        dispatched += 1;
        return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
      },
    });
  const write = { offerId: "00000000-0ce0-4000-8000-000000000004", customerIdentifier: "contact-18@example.test" };
  const real = await client(q.status, q.body, q.headers).postQuotations(write);
  assert.equal(real.ok, true, "a real success is never shown as a failure");
  if (real.ok) {
    assert.equal(real.status, 200);
    assert.equal(real.data.quotationNumber, "QX0000000014");
    assert.equal(real.data.expiryDate, "2026-12-11", "body expiryDate first");
  }
  const { expiryDate: _omit, ...noExpiry } = q.body;
  const headerOnly = await client(200, noExpiry, { expires: "2026-12-11" }).postQuotations(write);
  assert.ok(headerOnly.ok && headerOnly.data.expiryDate === "2026-12-11", "falls back to the expires header");
  const spec = await client(201, q.body, { Location: "/quotations/QX0000000014", Expires: "2026-12-11" }).postQuotations(write);
  assert.ok(spec.ok, "the documented 201 still works");
  // Negative: a 2xx without the required body fields stays "outcome unknown" (no retry).
  const before = dispatched;
  const broken = await client(200, { validFrom: "2026-11-21" }, { expires: "2026-12-11" }).postQuotations(write);
  assert.ok(!broken.ok && broken.error.outcomeUnknown === true);
  assert.equal(dispatched, before + 1, "POST /quotations is never retried automatically");
  // LIVE quotations stay disabled unless explicitly enabled.
  assert.equal(await new HapagLloydCarrierAdapter({ pricesMode: "LIVE" }).isLiveQuotationCreationEnabled(), false);
});

test("Fixture case 2/#7: POST /prices real HTTP 200 without Location/Expires; expiry only from offerValidTo (~6 h)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: PILOT_NOW });
  assert.equal(pilotMeta.prices.status, 200);
  assert.equal(pilotMeta.prices.locationHeader, null);
  const sent = { n: 0 };
  const adapter = pilotAdapter(() => new Response(JSON.stringify(pilotPrices()), { status: 200, headers: pricesHeaders() }), sent);
  // A 12 h cache TTL must still stop at the earliest offerValidTo.
  adapter.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 12 * 3_600_000 } } });
  const r = await adapter.searchRates(pilotRequest);
  assert.equal(sent.n, 1);
  assert.equal(r.status, "SUCCESS");
  assert.equal(r.contractVerification, "FULL");
  assert.equal(r.items.length, 2);
  for (const o of r.items) {
    assert.equal(o.offerValidTo, "2026-11-11T17:34:48.554223688Z");
    const v = getOfferValidity(o, PILOT_NOW);
    assert.equal(v.state, "EXPIRING_SOON");
    assert.match(v.labelVi, /Giá hết hạn sau 5 giờ/);
    assert.equal(getOfferValidity(o, Date.parse("2026-11-11T18:00:00Z")).state, "EXPIRED");
    assert.ok(getOfferRiskFlags(o, undefined, Date.parse("2026-11-11T18:00:00Z")).some((f) => f.code === "OFFER_EXPIRED"));
  }
  // Fresh LIVE data is never reused beyond the earliest offerValidTo.
  assert.equal(r.freshness?.expiresAt, "2026-11-11T17:34:48.554Z");
  // Negative: received after offerValidTo → nothing priced is shown, and the error says "expired".
  t.mock.timers.setTime(Date.parse("2026-11-11T18:00:00Z"));
  const late = await pilotAdapter(() => new Response(JSON.stringify(pilotPrices()), { status: 200 }), { n: 0 }).searchRates(pilotRequest);
  assert.equal(late.status, "ERROR");
  assert.equal(late.items.length, 0);
  assert.equal(late.error?.code, "PRICES_OFFERS_EXPIRED");
});

test("Fixture case 3: only the requested 45GP is the price; 22GP/42GP are reference only", () => {
  const { offers } = normalizeHapagOfferResponse(pilotPrices(), "LIVE");
  assert.equal(offers.length, 2);
  for (const o of offers) {
    assert.deepEqual(Object.keys(o.equipmentRates), ["40HC"]);
    assert.equal(o.equipmentRates["40HC"]!.isoEquipmentSizeType, "45GP");
    assert.equal(o.requestedEquipmentType, "40HC");
    assert.deepEqual(Object.keys(o.referenceEquipmentRates || {}).sort(), ["20GP", "40GP"]);
    assert.match(describeSourceBasisVi(o)!, /\/40HC/, "single-key basis is the requested size");
  }
  // Negative: without a stated request, every priced size stays as before (synthetic/MOCK payloads).
  const noRequest = { ...pilotPrices(), request: undefined };
  assert.deepEqual(Object.keys(normalizeHapagOfferResponse(noRequest, "LIVE").offers[0].equipmentRates).sort(), ["20GP", "40GP", "40HC"]);
});

test("Fixture case 4/#5/#6: CAN_NOT_BE_OFFERED with priced offers is informational; per-departure QQ/Spot reasons", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: PILOT_NOW });
  const normalized = normalizeHapagOfferResponse(pilotPrices(), "LIVE");
  assert.ok(normalized.errors.every((e) => e.category === "BUSINESS_RESTRICTION"), "carrier reasons, not broken data");
  assert.ok(!normalized.warnings.some((w) => /Quick Quotes Spot yêu cầu|4 ngày/.test(w)));
  const r = await pilotAdapter(() => new Response(JSON.stringify(pilotPrices()), { status: 200 }), { n: 0 }).searchRates(pilotRequest);
  assert.equal(r.status, "SUCCESS");
  assert.equal(r.error, undefined, "no failure banner while usable offers exist");
  const availability = r.offerAvailability!;
  assert.equal(availability.length, 5, "every departure × product is kept, priced or not");
  const grouped = groupOfferAvailability(availability);
  assert.equal(grouped.hasUnavailable, true);
  assert.equal(grouped.offeredCount, 2);
  assert.equal(grouped.rows.length, 3);

  // #5 QQ departure 20/11 before the requested 21/11: product-neutral, per offer.
  const early = availability.find((a) => a.productType === "QUICK_QUOTES" && !a.offered)!;
  assert.equal(early.reasonCode, "DEPARTURE_DATE_TO_EARLY");
  assert.match(early.reasonVi!, /chuyến khởi hành 20\/11\/2026/);
  assert.match(early.reasonVi!, /trước hoặc quá sát ngày khởi hành sớm nhất đã yêu cầu \(21\/11\/2026\)/);
  assert.doesNotMatch(early.reasonVi!, /Spot|4 ngày/);
  assert.equal(availabilityChipVi(early), "Quick Quotes: không chào (chuyến trước / sát ngày yêu cầu)");

  // #6 QQS returned per departure but unavailable for DG IMO 4.2.
  const spot = availability.filter((a) => a.productType === "QUICK_QUOTES_SPOT");
  assert.equal(spot.length, 2);
  for (const s of spot) {
    assert.equal(s.offered, false);
    assert.equal(s.reasonCode, "DANGEROUS_GOODS_RESTRICTION");
    // Per-response reason, never a "DG ⇒ no Spot" rule.
    assert.equal(s.status, "NOT_OFFERED");
    assert.equal(availabilityChipVi(s), "Spot: không chào (hàng DG)");
    assert.deepEqual(s.equipment.map((e) => [e.isoCode, e.requested, e.offered]), [["45GP", true, false]]);
  }
  // The 21/11 sailing on the schedule card: QQ priced, Spot not (hàng DG).
  const route = pilotRoutes().schedules.find((s) => s.legs[0].voyageNumber === "426X")!;
  const forRoute = availabilityForSchedule(route, availability, pilotRoutes().schedules);
  assert.deepEqual(forRoute.linked.map((a) => [a.productType, a.offered]).sort(), [["QUICK_QUOTES", true], ["QUICK_QUOTES_SPOT", false]]);
  assert.deepEqual(forRoute.ambiguous, []);

  // Zero priced offers but per-routing answers → informative EMPTY, never a failed search.
  const none = pilotPrices();
  none.offers = none.offers.filter((o) => o.errorReason);
  const empty = await pilotAdapter(() => new Response(JSON.stringify(none), { status: 200 }), { n: 0 }).searchRates(pilotRequest);
  assert.equal(empty.status, "EMPTY");
  assert.equal(empty.error, undefined);
  assert.equal(empty.offerAvailability?.length, 3, "reasons stay visible");
  // Negative: an overarching reason with no per-routing answer at all is a real failure.
  const bare = { ...pilotPrices(), offers: [] };
  const failed = await pilotAdapter(() => new Response(JSON.stringify(bare), { status: 200 }), { n: 0 }).searchRates(pilotRequest);
  assert.equal(failed.status, "ERROR");
  assert.equal(failed.error?.code, "CAN_NOT_BE_OFFERED");
  // The carrier's per-departure DEPARTURE_DATE_TO_EARLY does not offer the local "+4 days" fix.
  assert.equal(getErrorGuidance("DEPARTURE_DATE_TO_EARLY")?.fix, undefined);
});

test("Fixture case 7: 'so với lần tra trước' labels an expired previous offer", () => {
  const [now, later] = normalizeHapagOfferResponse(pilotPrices(), "LIVE").offers;
  const previous = { ...now, id: "PREVIOUS", offerValidTo: "2026-11-10T17:00:00Z" };
  const delta = comparePreviousOffer(now, previous, "40HC", "2026-11-10T11:00:00Z")!;
  assert.equal(delta.previousOfferValidTo, "2026-11-10T17:00:00Z");
  assert.equal(isPreviousOfferExpired(delta, PILOT_NOW), true);
  assert.equal(isPreviousOfferExpired({ previousOfferValidTo: later.offerValidTo }, PILOT_NOW), false);
});

test("Fixture case 8: dummy IMO 9999999 / 'TO BE NOMINATED' is an unknown vessel, never matched", () => {
  const offer = normalizeHapagOfferResponse(pilotPrices(), "LIVE").offers.find((o) => o.legs?.[1]?.vesselImoNumber === "9999999")!;
  const leg = offer.legs![1];
  assert.equal(leg.vesselName, "TO BE NOMINATED");
  assert.equal(isUnknownVessel(leg.vesselName, leg.vesselImoNumber), true);
  assert.equal(isUnknownVessel("EXAMPLE VOYAGER AQ", "9999999"), true, "placeholder IMO alone is enough");
  assert.equal(vesselDisplayName(leg.vesselName, leg.vesselImoNumber), "chưa chỉ định tàu");
  assert.equal(isUnknownVessel("EXAMPLE VOYAGER AL", "9801023"), false);
  // Even a schedule carrying the same placeholder never links.
  const route = structuredClone(pilotRoutes().schedules[0]);
  Object.assign(route.legs[0], { voyageNumber: "432X", etd: "2027-01-01 00:30", etdTimezone: "UTC+7", eta: "2027-01-04 10:00", etaTimezone: "UTC+8" });
  Object.assign(route.legs[1], { voyageNumber: "431X", imoNumber: "9999999", vesselName: "TO BE NOMINATED", etd: "2027-01-07 13:00", etdTimezone: "UTC+8" });
  const m = matchOfferAcrossSchedules(offer, [route]);
  assert.equal(m.status, "UNMATCHED");
  assert.match(m.reasonVi, /chưa chỉ định tàu/);
});

test("Fixture case 9: carrier cut-off codes kept ('mã của hãng'), aliases collapse only on the same instant, no STA/SPA invented", () => {
  const { vesselSchedules } = pilotVessels();
  const call = vesselSchedules.flatMap((v) => v.transportCalls).find((tc) => tc.transportCallReference === "87990060")!;
  const codes = call.cutOffs.map((c) => c.dcsaCode);
  for (const c of ["DCO", "DGC", "OBC", "RCO", "FCO", "TCO", "VCO", "EFC", "LCO", "DGD", "DOC", "OOG", "REF", "SHI"])
    assert.ok(codes.includes(c), `${c} kept`);
  assert.ok(!codes.includes("STA") && !codes.includes("SPA"));
  assert.match(call.cutOffs.find((c) => c.dcsaCode === "SHI")!.name, /SHI \(mã của hãng\)/);
  assert.doesNotMatch(call.cutOffs.find((c) => c.dcsaCode === "DGD")!.standardDefinition, /theo chuẩn DCSA/);
  assert.equal(resolveCutOffCode("DOC").kind, "CARRIER_ALIAS");
  assert.equal(resolveCutOffCode("SHI").kind, "CARRIER_UNKNOWN");

  const route = structuredClone(pilotRoutes().schedules.find((s) => s.legs[0].voyageNumber === "426X")!);
  route.cutOffs = call.cutOffs;
  const timeline = buildDeadlineTimeline(route, undefined, PILOT_NOW).filter((e) => e.kind === "CUTOFF");
  const doc = timeline.filter((e) => e.codes?.includes("DOC") || e.codes?.includes("DCO"));
  assert.equal(doc.length, 1, "DCO = DOC (same instant) → one row");
  assert.deepEqual(doc[0].codes, ["DCO", "DOC"]);
  assert.equal(doc[0].labelVi, "Hạn nộp chứng từ / SI", "the DCSA code names the row");
  const shi = timeline.find((e) => e.codes?.includes("SHI"))!;
  assert.equal(shi.labelVi, "SHI (mã của hãng)");
  assert.ok(!timeline.some((e) => e.key === "STA" || e.key === "SPA" || /booking/i.test(e.labelVi)), "nothing invented");
  // Negative: an alias with another instant stays its own row.
  route.cutOffs = call.cutOffs.map((c) => (c.dcsaCode === "DOC" ? { ...c, timestamp: "2026-11-18 12:00" } : c));
  const split = buildDeadlineTimeline(route, undefined, PILOT_NOW).filter((e) => e.codes?.some((c) => c === "DOC" || c === "DCO"));
  assert.equal(split.length, 2);
  assert.ok(split.some((e) => e.labelVi === "Hạn nộp chứng từ / SI · DOC (mã của hãng)"));
});

test("Fixture case 10: partner-operated vessels (operator MSK) match by source carrier — offer ↔ route ↔ vessel schedule", () => {
  const offer = normalizeHapagOfferResponse(pilotPrices(), "LIVE").offers.find((o) => o.legs?.[0]?.scheduleVoyageNumber === "426X")!;
  const { schedules } = pilotRoutes();
  assert.equal(new Set(schedules.map((s) => s.id)).size, schedules.length, "repeated solutionNumber → unique ids");
  assert.ok(schedules.every((s) => s.legs.every((l) => l.operatorCarrierCode === "MSK")));
  const m = matchOfferAcrossSchedules(offer, schedules);
  assert.equal(m.status, "MATCHED");
  assert.equal(m.confidence, "HIGH");
  assert.equal(schedules.find((s) => s.id === m.scheduleId)!.legs[0].carrierServiceCode, "VS1");

  const { vesselSchedules } = pilotVessels();
  assert.equal(new Set(vesselSchedules.map((v) => v.id)).size, vesselSchedules.length, "one vessel, many voyages → unique ids");
  const hits = vesselSchedules.map((vs) => matchOfferLegToVesselSchedule(offer, 0, vs)).filter((x) => x.matched);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].transportCallReference, "87990060");
  assert.equal(hits[0].vesselBasis, "IMO");
  const vs = vesselSchedules.find((v) => v.id === hits[0].vesselScheduleId)!;
  assert.equal(vs.operatorCarrierCode, "MSK");
  assert.match(vs.transportCalls[0].transportCallReference, /^\d+$/, "numeric transportCallReference");
  // Negative: another source carrier never links; the import-direction voyage never links.
  assert.equal(matchOfferLegToVesselSchedule(offer, 0, { ...vs, carrierCode: "MAEU" }).matched, false);
  const north = vesselSchedules.find((v) => v.transportCalls.some((tc) => tc.carrierExportVoyageNumber === "428X"))!;
  assert.equal(matchOfferLegToVesselSchedule(offer, 0, north).matched, false);
});

test("Fixture case 11: x-ratelimit headers parsed per API; the guard never exceeds the carrier's remaining", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: PILOT_NOW });
  const prices = parseCarrierRateLimitHeaders(String(pilotMeta.prices["x-ratelimit-limit"]), String(pilotMeta.prices["x-ratelimit-remaining"]))!;
  assert.deepEqual(prices, [
    { name: "rate-limit-1", limit: 1, remaining: 0 },
    { name: "rate-limit-2", limit: 10, remaining: 9 },
    { name: "rate-limit-3", limit: 40, remaining: 39 },
  ]);
  assert.deepEqual(bindingRateLimitWindow(prices), { name: "rate-limit-3", limit: 40, remaining: 39 });
  const schedules = parseCarrierRateLimitHeaders(String(pilotMeta.schedules["x-ratelimit-limit"]), String(pilotMeta.schedules["x-ratelimit-remaining"]))!;
  assert.deepEqual(bindingRateLimitWindow(schedules), { name: "rate-limit-1", limit: 50, remaining: 49 });
  assert.equal(parseCarrierRateLimitHeaders(null, null), undefined, "T&T sends none → local counters only");

  const sent = { n: 0 };
  let remaining = String(pilotMeta.prices["x-ratelimit-remaining"]);
  const adapter = pilotAdapter(() => new Response(JSON.stringify(pilotPrices()), { status: 200, headers: pricesHeaders(remaining) }), sent);
  assert.equal(adapter.getLiveQuotaUsage().prices.carrierReported, undefined);
  await adapter.searchRates(pilotRequest);
  const reported = adapter.getLiveQuotaUsage().prices.carrierReported!;
  assert.equal(reported.remainingNow, 39, "hãng báo còn 39 lượt");
  assert.equal(adapter.getLiveQuotaUsage().prices.remainingLast24h, 39);
  // The carrier reports 0 left → the next call is refused locally, nothing is sent.
  remaining = "name=rate-limit-1,0;name=rate-limit-2,0;name=rate-limit-3,0;";
  await adapter.searchRates({ ...pilotRequest, cargoGrossWeight: 20000 });
  assert.equal(sent.n, 2);
  const refused = await adapter.searchRates({ ...pilotRequest, cargoGrossWeight: 21000 });
  assert.equal(sent.n, 2, "never exceeds the carrier's remaining");
  assert.equal(refused.error?.code, "PRICES_LOCAL_CARRIER_QUOTA_GUARD");
  assert.match(refused.error!.messageVi, /Hãng báo đã hết lượt/);
  assert.ok(getErrorGuidance(refused.error!.code));
  // Never loosens GFL's own limits: the carrier says 39 left, the local 60 s gap still applies.
  const strict = pilotAdapter(() => new Response(JSON.stringify(pilotPrices()), { status: 200, headers: pricesHeaders() }), { n: 0 });
  strict.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 0 } } });
  await strict.searchRates(pilotRequest);
  assert.equal((await strict.searchRates({ ...pilotRequest, cargoGrossWeight: 20000 })).error?.code, "PRICES_LOCAL_MIN_INTERVAL_GUARD");
});

// ---------------------------------------------------------------------------
// Spot (QQS) per routing — one shared model and status dictionary.
// ---------------------------------------------------------------------------

const qqsOnly = () => syntheticCarrierFixture<HlOfferResponse>("synthetic-qqs-only-nondg.json");
const spotRequest: NormalizedRateSearchRequest = { ...pilotRequest, isHazardous: false, imoClass: undefined, unNumber: undefined, productIdentifiers: ["QUICK_QUOTES_SPOT"] };
/** The synthetic QQS routing, priced with the example 45GP QQ rates (for matching / side-by-side). */
const pricedSpot = (ref: string) => {
  const body = qqsOnly();
  const real = pilotPrices().offers.find((o) => o.carrierOfferRequestReference === "00000000-0ce0-4000-8000-000000000004")!;
  body.offers = body.offers.filter((o) => o.carrierOfferRequestReference === ref).map((o) => ({
    ...o,
    errorReason: undefined,
    equipments: [{ ...real.equipments!.find((e) => e.requestedEquipment?.requestedEquipmentSizeType === "45GP")!, cancellationFeeAmount: 300, cancellationFeeCurrency: "USD" }],
  }));
  body.overarchingErrorReason = undefined;
  return normalizeHapagOfferResponse(body, "LIVE").offers[0];
};

test("Spot per routing: keyed by the full routing — same date, SE3 RESTRICTIONS vs SE4 CAPACITY", () => {
  const { offers, availability } = normalizeHapagOfferResponse(qqsOnly(), "LIVE");
  assert.equal(offers.length, 0);
  assert.equal(availability.length, 3);
  const sameDay = availability.filter((a) => a.departureDateTime === "2026-11-21T11:00:00Z");
  assert.equal(sameDay.length, 2);
  assert.notEqual(sameDay[0].routingKey, sameDay[1].routingKey, "not keyed by date or vessel");
  assert.deepEqual(sameDay.map((a) => [a.legs.map((l) => `${l.serviceName} ${l.voyageNumber}`).join(" → "), a.status]).sort(), [
    ["VS1 426X → SE3 425X", "RESTRICTIONS"],
    ["VS1 426X → SE4 420X", "CAPACITY"],
  ]);
  assert.equal(availabilityChipVi(sameDay.find((a) => a.status === "CAPACITY")!), "Spot: hết chỗ");
  assert.equal(availabilityStatusVi(sameDay.find((a) => a.status === "CAPACITY")!), "Spot: hết chỗ cho yêu cầu này");
  assert.equal(availabilityStatusVi(sameDay.find((a) => a.status === "RESTRICTIONS")!), "Spot: hãng báo có hạn chế (không nêu thời hạn)");
  // Each p2p routing gets its own Spot answer.
  const routes = pilotRoutes().schedules;
  const viaSe4 = routes.find((r) => r.legs[1].voyageNumber === "420X")!;
  const viaSe3 = routes.find((r) => r.legs[1].voyageNumber === "425X")!;
  assert.equal(buildRoutingProductPrices(viaSe4, { equipmentType: "40HC", containerQuantity: 1 }, [], availability).qqs?.status, "CAPACITY");
  assert.equal(buildRoutingProductPrices(viaSe3, { equipmentType: "40HC", containerQuantity: 1 }, [], availability).qqs?.status, "RESTRICTIONS");
});

test("Spot summary: offered / CAPACITY / RESTRICTIONS / mixed / DG refused; capacity hint only for > 1 unit", () => {
  const { availability } = normalizeHapagOfferResponse(qqsOnly(), "LIVE");
  const all = summarizeSpotAvailability(availability)!;
  assert.equal(all.allRefused, true);
  assert.equal(all.uniformRefusal, false, "mixed reasons keep per-card chips");
  assert.equal(all.summaryVi, "Spot chưa khả dụng cho tuyến này: 1 có hạn chế · 2 hết chỗ");
  assert.equal(all.capacityHintVi, undefined, "1 unit → no 'thử ít cont hơn'");
  const two = qqsOnly();
  two.request!.requestedEquipment.requestedEquipmentUnits = 2;
  assert.match(summarizeSpotAvailability(normalizeHapagOfferResponse(two, "LIVE").availability)!.capacityHintVi!, /thử ít cont hơn/);
  const dg = summarizeSpotAvailability(normalizeHapagOfferResponse(pilotPrices(), "LIVE").availability)!;
  assert.equal(dg.uniformRefusal, true, "one reason everywhere → one summary line, no per-card repeat");
  assert.equal(dg.summaryVi, "Spot chưa khả dụng cho tuyến này: 2 không chào (hàng DG)");
  const offered = { ...availability[0], offered: true, status: "OFFERED" as const };
  const mixed = summarizeSpotAvailability([offered, ...availability.slice(1)])!;
  assert.equal(mixed.allRefused, false);
  assert.equal(mixed.summaryVi, undefined);
  assert.equal(availabilityChipVi(offered), "Spot: có giá");
  assert.equal(summarizeSpotAvailability(availability.filter(() => false)), null, "no Spot answer → nothing shown");
});

test("Spot-only search with zero prices is an informative LIVE result, not a failure", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: PILOT_NOW });
  const r = await pilotAdapter(() => new Response(JSON.stringify(qqsOnly()), { status: 200 }), { n: 0 }).searchRates(spotRequest);
  assert.equal(r.status, "EMPTY");
  assert.equal(r.error, undefined);
  assert.equal(r.contractVerification, "FULL");
  assert.equal(r.offerAvailability?.length, 3);
  assert.equal(classifyProbeResult(r).classification, "CONNECTED");
});

test("Match without IMO (real QQS legs): service + export voyage + ports + time, LOW confidence", () => {
  const routes = pilotRoutes().schedules;
  const se4 = pricedSpot("CE-00090");
  assert.equal(se4.legs![0].vesselImoNumber ?? undefined, undefined, "real QQS legs: IMO null");
  assert.equal(se4.legs![0].vesselName ?? undefined, undefined, "real QQS legs: name null");
  assert.equal(se4.validTo, "2026-11-21", "window = its own departure, not offerValidTo");
  const m = matchOfferAcrossSchedules(se4, routes);
  assert.equal(m.status, "MATCHED");
  assert.equal(m.confidence, "LOW");
  assert.ok(m.legs.every((l) => l.vesselBasis === "SERVICE"));
  assert.match(m.reasonVi, /dịch vụ \+ chuyến/);
  assert.equal(routes.find((r) => r.id === m.scheduleId)!.legs[1].voyageNumber, "420X");
  const se3 = matchOfferAcrossSchedules(pricedSpot("CE-00089"), routes);
  assert.equal(routes.find((r) => r.id === se3.scheduleId)!.legs[1].voyageNumber, "425X", "same date, other routing");
  // Negative: another service with the same voyage numbers never links.
  const other = { ...se4, legs: se4.legs!.map((l, i) => (i === 1 ? { ...l, carrierServiceName: "SE3" } : l)) };
  assert.equal(matchOfferAcrossSchedules(other, routes).status, "UNMATCHED");
});

test("QQ and Spot side by side for one routing; Spot never downgrades QQ; components render in two screens", () => {
  const qq = normalizeHapagOfferResponse(pilotPrices(), "LIVE").offers.find((o) => o.legs?.[0]?.scheduleVoyageNumber === "426X")!;
  const spot = pricedSpot("CE-00090");
  const route = pilotRoutes().schedules.find((r) => r.legs[1].voyageNumber === "420X")!;
  const both = buildRoutingProductPrices(route, { equipmentType: "40HC", containerQuantity: 1 }, [qq, spot], undefined);
  assert.equal(both.qq.price?.offer.id, qq.id);
  assert.equal(both.qqs.slot, "PRICED");
  assert.equal(both.qqs.price?.offer.id, spot.id);
  assert.equal(both.cheaper, undefined, "equal SEA → no highlight");
  const html = renderToStaticMarkup(React.createElement(ProductPricePair, { prices: both }));
  assert.match(html, /Quick Quotes/);
  assert.match(html, /phụ phí cập nhật khi booking/);
  assert.match(html, /giá khóa · có phí hủy\/no-show \(phí hủy 300 USD\) · đặt ngay trên portal/);
  assert.match(html, /chưa all-in/);
  // Refused Spot: QQ unchanged, only a muted chip with an accessible name.
  const { availability } = normalizeHapagOfferResponse(qqsOnly(), "LIVE");
  const refused = buildRoutingProductPrices(route, { equipmentType: "40HC", containerQuantity: 1 }, [qq], availability);
  assert.equal(refused.qq.price?.offer.id, qq.id, "Spot never blocks the QQ price");
  assert.equal(refused.qqs.slot, "REFUSED");
  assert.equal(refused.qqs.price, null);
  const chip = renderToStaticMarkup(React.createElement(ProductPricePair, { prices: refused }));
  assert.match(chip, /aria-label="Spot: hết chỗ cho yêu cầu này"/);
  assert.match(chip, /mã hãng: CAPACITY/);
  assert.doesNotMatch(chip, /red|rose/);
  // Unmatched-offer card: the QQ offer's own routing finds its Spot state.
  assert.equal(spotStateForOffer({ ...qq, legs: spot.legs, placeOfReceiptDate: spot.placeOfReceiptDate }, availability)?.status, "CAPACITY");
  const card = renderToStaticMarkup(React.createElement(SpotStatusChip, { state: spotStateForOffer(spot, availability) }));
  assert.match(card, /Spot: có giá/);
});

// ---------------------------------------------------------------------------
// Reviewer P1s (regression case comment 6800101399), deterministic, with the real shapes.
// ---------------------------------------------------------------------------

/** The multi-departure DG answer shape: 18 entries = 9 QQ (8 priced + 1 DEPARTURE_DATE_TO_EARLY) + 9 QQS refused. */
const realShape18 = () => {
  const body = pilotPrices();
  const [earlyQq, , pricedQq] = [body.offers[0], body.offers[1], body.offers[2]];
  const dgSpot = body.offers[1];
  const shift = (o: (typeof body.offers)[number], days: number, ref: string) => {
    const s = JSON.stringify(o).replace(/"(\d{4}-\d{2}-\d{2}T[^"]*Z)"/g, (_m, iso: string) =>
      `"${new Date(Date.parse(iso) + days * DAY).toISOString()}"`,
    );
    return { ...JSON.parse(s), carrierOfferRequestReference: ref, offerValidTo: o.offerValidTo };
  };
  body.offers = [
    earlyQq,
    ...Array.from({ length: 8 }, (_v, i) => shift(pricedQq, i * 7, `QQ-${i}`)),
    ...Array.from({ length: 9 }, (_v, i) => shift(dgSpot, i * 7, `QQS-${i}`)),
  ];
  return body;
};

test("P1 partial business responses: 18-entry DG shape is cached until offerValidTo and verifies the contract", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: PILOT_NOW });
  const body = realShape18();
  assert.equal(body.offers.length, 18);
  const sent = { n: 0 };
  const adapter = pilotAdapter(() => new Response(JSON.stringify(body), { status: 200, headers: pricesHeaders() }), sent);
  adapter.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 12 * 3_600_000 } } });
  const first = await adapter.searchRates(pilotRequest);
  assert.equal(first.status, "SUCCESS");
  assert.equal(first.contractVerification, "FULL", "a business refusal is not a broken contract");
  assert.equal(first.items.length, 8, "count products/offers, not equipment sub-items");
  assert.ok(first.items.every((o) => o.productType === "QUICK_QUOTES"), "refused offers never become prices");
  assert.equal(first.offerAvailability?.length, 18);
  assert.equal(first.offerAvailability?.filter((a) => a.productType === "QUICK_QUOTES_SPOT" && !a.offered).length, 9);
  assert.equal(adapter.getStatus().pricesIntegration?.liveVerifiedRuntime, true);
  assert.equal(first.freshness?.expiresAt, "2026-11-11T17:34:48.554Z", "cached until the earliest offerValidTo");
  // Same request again: served from cache — no quota spent.
  const again = await adapter.searchRates(pilotRequest);
  assert.equal(sent.n, 1);
  assert.equal(again.freshness?.origin, "CACHE");
  assert.equal(again.items.length, 8);
  // Past offerValidTo the cache is not reused.
  t.mock.timers.setTime(Date.parse("2026-11-11T17:35:00Z"));
  await adapter.searchRates(pilotRequest);
  assert.equal(sent.n, 2);
});

test("P1 partial business responses: Spot-only all refused is cached and verified too; structural errors are not", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: PILOT_NOW });
  const sent = { n: 0 };
  let body: unknown = qqsOnly();
  const adapter = pilotAdapter(() => new Response(JSON.stringify(body), { status: 200 }), sent);
  adapter.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 12 * 3_600_000 } } });
  const r = await adapter.searchRates(spotRequest);
  assert.equal(r.status, "EMPTY");
  assert.equal(adapter.getStatus().pricesIntegration?.liveVerifiedRuntime, true);
  await adapter.searchRates(spotRequest);
  assert.equal(sent.n, 1, "the informative answer is cached");
  // Negative: a structurally broken offer is never cached and never verifies.
  const broken = realShape18();
  (broken.offers as unknown[]).push("not-an-offer");
  body = broken;
  const partial = await adapter.searchRates({ ...pilotRequest, cargoGrossWeight: 20000 });
  assert.equal(partial.contractVerification, "PARTIAL");
  await adapter.searchRates({ ...pilotRequest, cargoGrossWeight: 20000 });
  assert.equal(sent.n, 3, "structural errors are not cached");
});

test("P1 ids: routes with a repeated solutionNumber and 7 VS1 vessel schedules get stable, distinct, context-derived ids", () => {
  const raw = syntheticCarrierFixture<unknown[]>("point-to-point.json");
  assert.deepEqual(raw.map((r) => (r as { solutionNumber: number }).solutionNumber), [1, 2, 2]);
  const a = normalizeHapagPointToPointResponse(raw, "LIVE").schedules;
  assert.deepEqual(a.map((s) => s.id), [
    "HL-VNHPH-SAJED-426X_VNHPH-420X_MYTPP-20261121T1100",
    "HL-VNHPH-SAJED-424X_VNHPH-422X_MYTPP-20261120T2000",
    "HL-VNHPH-SAJED-426X_VNHPH-425X_MYTPP-20261121T1100",
  ]);
  // Same response → same ids; another order → each routing keeps its id (selection/watchlist stay bound).
  assert.deepEqual(normalizeHapagPointToPointResponse(syntheticCarrierFixture("point-to-point.json"), "LIVE").schedules.map((s) => s.id), a.map((s) => s.id));
  const reversed = normalizeHapagPointToPointResponse([...raw].reverse(), "LIVE").schedules;
  for (const s of reversed) assert.equal(s.legs[1].voyageNumber, a.find((x) => x.id === s.id)!.legs[1].voyageNumber);
  // Distinct voyages never merge; only an exact duplicate itinerary gets a deterministic suffix.
  assert.deepEqual(normalizeHapagPointToPointResponse([raw[0], raw[0]], "LIVE").schedules.map((s) => s.id), [a[0].id, `${a[0].id}~2`]);
  const vs = pilotVessels().vesselSchedules;
  assert.equal(vs.length, 7);
  assert.equal(new Set(vs.map((v) => v.id)).size, 7);
  assert.ok(vs.every((v) => v.carrierServiceCode === "VS1"), "service code alone is not a voyage identity");
  assert.deepEqual(pilotVessels().vesselSchedules.map((v) => v.id), vs.map((v) => v.id));
});

// ---------------------------------------------------------------------------
// Review pass 3: truthful product slots + evidence-scoped Spot attribution.
// ---------------------------------------------------------------------------

const crit = (quoteProductFilter: "ALL" | "QUICK_QUOTES" | "QUICK_QUOTES_SPOT" = "ALL") => ({ equipmentType: "40HC" as const, containerQuantity: 1, quoteProductFilter });
const qqRoute = () => pilotRoutes().schedules.find((r) => r.legs[1].voyageNumber === "420X")!;
const realQq = () => normalizeHapagOfferResponse(pilotPrices(), "LIVE").offers.find((o) => o.legs?.[0]?.scheduleVoyageNumber === "426X")!;
const render = (prices: ReturnType<typeof buildRoutingProductPrices>, compact = false, hideUniformSpotRefusal = false) =>
  renderToStaticMarkup(React.createElement(ProductPricePair, { prices, compact, hideUniformSpotRefusal }));

test("Product slots: QQ-only, Spot-only, both, one refused, all refused (uniform/mixed), Spot not requested", () => {
  const route = qqRoute();
  const qq = realQq();
  const spot = pricedSpot("CE-00090");
  const dgAvailability = normalizeHapagOfferResponse(pilotPrices(), "LIVE").availability;
  const spotAvailability = normalizeHapagOfferResponse(qqsOnly(), "LIVE").availability;

  // QQ-only search: Spot is "not requested", not "refused"; cards show nothing extra.
  const qqOnly = buildRoutingProductPrices(route, crit("QUICK_QUOTES"), [qq], dgAvailability, pilotRoutes().schedules);
  assert.equal(qqOnly.qq.slot, "PRICED");
  assert.equal(qqOnly.qqs.slot, "NOT_REQUESTED");
  assert.equal(render(qqOnly, true), "");
  assert.match(render(qqOnly), /Spot: không tra/);

  // Spot-only priced routing: the Spot price is THE price (main block) and QQ is stated truthfully.
  const spotOnly = buildRoutingProductPrices(route, crit("ALL"), [spot], undefined, pilotRoutes().schedules);
  assert.equal(spotOnly.qqs.slot, "PRICED");
  assert.equal(spotOnly.qq.slot, "NO_ANSWER");
  assert.equal(matchApplicableRateForSchedule(route, crit("ALL"), [spot], pilotRoutes().schedules)?.offer.productType, "QUICK_QUOTES_SPOT", "main price shows Spot");
  assert.match(render(spotOnly), /Quick Quotes: không có phản hồi/);

  // Both priced → side by side.
  assert.match(render(buildRoutingProductPrices(route, crit(), [qq, spot], undefined, pilotRoutes().schedules)), /product-price-pair/);

  // QQ priced + Spot refused → QQ kept, Spot chip with the carrier reason.
  const oneRefused = buildRoutingProductPrices(route, crit(), [qq], spotAvailability, pilotRoutes().schedules);
  assert.equal(oneRefused.qq.slot, "PRICED");
  assert.equal(oneRefused.qqs.slot, "REFUSED");
  assert.match(render(oneRefused, true), /Spot: hết chỗ/);

  // All refused, one reason (DG) → the summary says it; cards don't repeat it.
  const dg = buildRoutingProductPrices(pilotRoutes().schedules.find((r) => r.legs[1].voyageNumber === "420X")!, crit(), [qq], dgAvailability, pilotRoutes().schedules);
  assert.equal(dg.qqs.slot, "REFUSED");
  assert.equal(render(dg, true, true), "");
  // Mixed reasons → each card keeps its own chip.
  const se3 = buildRoutingProductPrices(pilotRoutes().schedules.find((r) => r.legs[1].voyageNumber === "425X")!, crit(), [], spotAvailability, pilotRoutes().schedules);
  assert.equal(se3.qqs.status, "RESTRICTIONS");
  assert.match(render(se3, true, false), /Spot: có hạn chế/);
});

test("Spot attribution needs per-leg ports, voyage/service and times; ambiguity fails closed", () => {
  const routes = pilotRoutes().schedules;
  const route = qqRoute();
  const answer = normalizeHapagOfferResponse(qqsOnly(), "LIVE").availability.find((a) => a.legs[1].voyageNumber === "420X")!;
  assert.equal(availabilityMatchesSchedule(answer, route), true);
  // Same service/voyage, different port chain → never attached.
  const otherPorts = structuredClone(route);
  otherPorts.legs[0].podCode = "SGSIN";
  otherPorts.legs[1].polCode = "SGSIN";
  assert.equal(availabilityMatchesSchedule(answer, otherPorts), false);
  // Same voyage numbers, departure 3 days apart (another rotation) → never attached.
  const otherTime = structuredClone(route);
  otherTime.legs[0].etd = "2026-11-24 18:00";
  assert.equal(availabilityMatchesSchedule(answer, otherTime), false);
  // Missing leg evidence (no POD stated) fails closed.
  assert.equal(availabilityMatchesSchedule({ ...answer, legs: answer.legs.map((l, i) => (i === 0 ? { ...l, arrivalLocode: undefined } : l)) }, route), false);
  // Two candidate schedules both fit → ambiguous: no refusal and no price attached.
  const twin = { ...structuredClone(route), id: `${route.id}-TWIN` };
  const both = availabilityForSchedule(route, [answer], [...routes, twin]);
  assert.deepEqual(both.linked, []);
  assert.equal(both.ambiguous.length, 1);
  const prices = buildRoutingProductPrices(route, crit(), [realQq()], [answer], [...routes, twin]);
  assert.equal(prices.qqs.slot, "NOT_LINKED");
  assert.equal(prices.qq.slot, "NO_ANSWER", "the QQ price is not attributed to either twin");
  assert.match(render(prices, true), /Spot: chưa ghép được/);
  // Conflicting answers for one routing → NOT_LINKED, never "first entry wins".
  const conflict = [answer, { ...answer, status: "RESTRICTIONS" as const, reasonCode: "RESTRICTIONS" }];
  assert.equal(productStateOf("QUICK_QUOTES_SPOT", conflict).slot, "NOT_LINKED");
});

test("Copilot grounding uses the same candidate-scoped match: an offer fitting two recorded schedules is never a verified price", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: PILOT_NOW });
  const filters = { ...buildInitialPlannerSearchFilters("LIVE"), polCode: "VNHPH", podCode: "SAJED", equipmentType: "40HC" as const, containerQuantity: 1, cargoGrossWeightKg: 28000 };
  const context = { configFingerprint: "cfg", pol: "VNHPH", pod: "SAJED", equipmentType: "40HC", containerQuantity: 1, pricing: pricingConditionsForFilters(filters) };
  const offers = [realQq()];
  const verify = (schedules: ScheduleOption[]) => {
    const registry = new ProvenanceRegistry();
    const id = registry.recordSearch(schedules, offers, context);
    const payload = buildGroundingPayload({
      filters,
      schedules,
      // The browser claims a rate everywhere; the server must re-derive it.
      matchRate: (s) => matchApplicableRateForSchedule(s, { equipmentType: "40HC", containerQuantity: 1 }, offers),
      dataMode: { schedules: "LIVE", prices: "LIVE" },
      provenanceId: id,
    });
    return validateGrounding(payload, PILOT_NOW, registry.resolve(id, "cfg").resolver);
  };
  const routes = pilotRoutes().schedules;
  const se4 = qqRoute();
  // Unique match → verified rate on exactly that routing.
  const unique = verify(routes);
  assert.deepEqual(unique.optionFacts.filter((f) => f.option.rate).map((f) => f.option.scheduleId), [se4.id]);
  // A second recorded schedule fitting the same offer → ambiguous → no rate on either.
  const twin = { ...structuredClone(se4), id: `${se4.id}-TWIN` };
  const ambiguous = verify([...routes, twin]);
  const scheduleIds = new Set([...routes, twin].map((s) => s.id));
  assert.equal(
    ambiguous.optionFacts.filter(
      (f) => scheduleIds.has(f.option.scheduleId) && f.option.rate,
    ).length,
    0,
  );
  assert.ok(
    ambiguous.optionFacts.some(
      (f) => f.option.scheduleId.startsWith("PRICES:") && f.option.rate,
    ),
    "the independently evidenced Prices routing remains legitimate in the full universe",
  );
  // A MOCK twin never competes with LIVE evidence.
  const mockTwin = { ...twin, sourceMode: "MOCK" as const };
  assert.deepEqual(verify([...routes, mockTwin]).optionFacts.filter((f) => f.option.rate).map((f) => f.option.scheduleId), [se4.id]);
});

test("Probe: a REFRESH that reached the carrier and failed (409) is classified by that answer, not 'Chưa gửi'", async () => {
  let status = 200;
  let sent = 0;
  const adapter = new HapagLloydCarrierAdapter({
    pricesMode: "LIVE",
    schedulesMode: "MOCK",
    pricesClientId: "SYNTHETIC",
    pricesClientSecret: "SYNTHETIC",
    defaultCustomerIdentifier: "contact-18@example.test",
    fetchImpl: async (_url, init) => {
      sent += 1;
      return status === 200 ? json(b2PricesResponse(JSON.parse(String(init?.body)), departure)) : json({ status: 409, title: "Business Error" }, 409);
    },
  });
  adapter.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 3_600_000 } } });
  await adapter.searchRates(base);
  // After the gap: the refresh is really sent, the carrier refuses (409), cached offers are kept.
  status = 409;
  const refreshed = await adapter.searchRates(base, { livePolicy: "REFRESH" });
  assert.equal(sent, 2);
  assert.equal(refreshed.freshness?.origin, "CACHE");
  assert.equal(refreshed.freshness?.refreshAttempt?.error.code, "BUSINESS_HTTP_409");
  assert.equal(classifyProbeResult(refreshed).classification, "BUSINESS");
  // A refresh refused locally (gap) and served from cache was NOT sent.
  adapter.configureRuntime({ liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 3_600_000 } } });
  const local = await adapter.searchRates(base, { livePolicy: "REFRESH" });
  assert.equal(sent, 2);
  assert.equal(local.freshness?.origin, "CACHE");
  assert.equal(local.freshness?.refreshAttempt, undefined);
  assert.equal(classifyProbeResult(local).classification, "NOT_SENT");
});

test("HTTP 409 is BUSINESS with or without a JSON Problem body; POST /quotations keeps its unknown-outcome protection", async () => {
  const v = validate({});
  assert.ok(v.valid);
  if (!v.valid) return;
  const raw = (status: number, body: string, type = "text/html") =>
    new HapagLloydPricesHttpClient({ clientId: "SYNTHETIC", clientSecret: "SYNTHETIC", fetchImpl: async () => new Response(body, { status, headers: { "Content-Type": type } }) });
  const jsonConflict = await raw(409, JSON.stringify({ status: 409, title: "Business Error" }), "application/json").postPrices(v.payload);
  const htmlConflict = await raw(409, "<html><body>409 Conflict</body></html>").postPrices(v.payload);
  for (const r of [jsonConflict, htmlConflict]) {
    assert.ok(!r.ok);
    if (!r.ok) {
      assert.equal(r.error.category, "BUSINESS_RESTRICTION");
      assert.equal(r.error.code, "BUSINESS_HTTP_409");
      assert.equal(classifyProbeResult({ sourceMode: "LIVE", status: "ERROR", error: r.error }).classification, "BUSINESS");
    }
  }
  // Quotations: a 409 is a definite refusal; a 5xx / non-JSON 2xx stays "outcome unknown" (never retried).
  const write = { offerId: "SYNTHETIC-OFFER", customerIdentifier: "contact-18@example.test" };
  const q409 = await raw(409, "<html>409</html>").postQuotations(write);
  assert.ok(!q409.ok && q409.error.outcomeUnknown !== true);
  const q502 = await raw(502, "<html>bad gateway</html>").postQuotations(write);
  assert.ok(!q502.ok && q502.error.outcomeUnknown === true);
  const q200 = await raw(200, "<html>ok?</html>").postQuotations(write);
  assert.ok(!q200.ok && q200.error.outcomeUnknown === true);
});

test("P2 full route keys separate port chains, leg instants and source at grouping and unmatched cards", () => {
  const raw = pilotPrices();
  const priced = raw.offers.find(
    (o) => o.productIdentifier === "QUICK_QUOTES" && !o.errorReason,
  )!;
  const refused = raw.offers.find(
    (o) =>
      o.productIdentifier === "QUICK_QUOTES_SPOT" &&
      o.legs?.[0]?.scheduleVoyageNumber ===
        priced.legs?.[0]?.scheduleVoyageNumber,
  )!;
  assert.ok(refused);
  const other = structuredClone(refused);
  // Same service/voyage/first ETD, but another transshipment port chain.
  other.legs![0].arrivalLocation = { unLocationCode: "SGSIN" };
  other.legs![1].departureLocation = { unLocationCode: "SGSIN" };
  other.errorReason = "CAPACITY";
  const result = normalizeHapagOfferResponse(
    { ...raw, offers: [priced, other] },
    "LIVE",
  );
  const rows = groupOfferAvailability(result.availability);
  assert.equal(rows.rows.length, 2);
  assert.equal(
    spotStateForOffer(result.offers[0], result.availability),
    null,
    "unrelated refusal never labels the priced QQ",
  );
  const matched = normalizeHapagOfferResponse(
    { ...raw, offers: [priced, refused] },
    "LIVE",
  );
  assert.equal(groupOfferAvailability(matched.availability).rows.length, 1);
  assert.ok(spotStateForOffer(matched.offers[0], matched.availability));
  const shifted = structuredClone(refused);
  shifted.legs![1].arrivalDateTime = "2030-01-01T00:00:00Z";
  assert.equal(
    groupOfferAvailability(
      normalizeHapagOfferResponse({ ...raw, offers: [priced, shifted] }, "LIVE")
        .availability,
    ).rows.length,
    2,
  );
  const a = matched.availability![0];
  assert.equal(
    groupOfferAvailability([a, { ...a, sourceMode: "MOCK" }]).rows.length,
    2,
  );
});

test("compact per-API quota shows one safe remaining value, zero/unknown, accessible details and cooldown safety", () => {
  const now = Date.now();
  const usage = {
    dailyLimit: 40,
    minIntervalMs: 60000,
    cacheTtlMs: 1000,
    usedLast24h: 1,
    remainingLast24h: 39,
    cachedResponses: 0,
    nextAllowedAt: new Date(now + 60000).toISOString(),
  };
  const report = {
    observedAt: new Date(now).toISOString(),
    windows: [{ name: "day", remaining: 36, limit: 50 }],
    binding: { name: "day", remaining: 36, limit: 50 },
    remainingNow: 36,
  };
  assert.equal(
    effectiveRemainingCalls({ ...usage, carrierReported: report }, now),
    36,
  );
  assert.equal(
    effectiveRemainingCalls(
      { ...usage, remainingLast24h: 30, carrierReported: report },
      now,
    ),
    30,
  );
  // The real Prices headers right after a call: 1/s window 0, 10/min window 9, daily 39.
  // Narrow windows say nothing about the day: the daily figure follows the widest window.
  const realWindows = [
    { name: "rate-limit-1", remaining: 0, limit: 1 },
    { name: "rate-limit-2", remaining: 9, limit: 10 },
    { name: "rate-limit-3", remaining: 38, limit: 40 },
  ];
  assert.equal(
    effectiveRemainingCalls(
      {
        ...usage,
        remainingLast24h: 38,
        carrierReported: { observedAt: new Date(now).toISOString(), windows: realWindows, binding: realWindows[2], remainingNow: 38 },
      },
      now,
    ),
    38,
  );
  // Daily window exhausted at the carrier => 0; unreadable/inconsistent report => unknown.
  const exhausted = [realWindows[0], realWindows[1], { ...realWindows[2], remaining: 0 }];
  assert.equal(
    effectiveRemainingCalls(
      { ...usage, carrierReported: { observedAt: new Date(now).toISOString(), windows: exhausted, binding: exhausted[2], remainingNow: 0 } },
      now,
    ),
    0,
  );
  assert.equal(
    effectiveRemainingCalls(
      { ...usage, carrierReported: { ...report, binding: { ...report.binding, remaining: 99 } } },
      now,
    ),
    null,
  );
  // The 60 s wait is reported on its own and never lowers the daily count.
  assert.equal(cooldownRemainingMs({ ...usage, cooldownUntil: new Date(now + 45_000).toISOString() }, now), 45_000);
  assert.equal(cooldownRemainingMs({ ...usage, cooldownUntil: new Date(now - 1).toISOString() }, now), 0);
  assert.equal(cooldownRemainingMs(usage, now), 0);
  assert.equal(effectiveRemainingCalls({ ...usage, cooldownUntil: new Date(now + 45_000).toISOString() }, now), 39);
  assert.equal(
    effectiveRemainingCalls(
      {
        ...usage,
        carrierReported: {
          ...report,
          observedAt: new Date(now - DAY).toISOString(),
        },
      },
      now,
    ),
    null,
  );
  assert.equal(
    effectiveRemainingCalls(
      {
        ...usage,
        remainingLast24h: 0,
        carrierReported: { ...report, observedAt: "invalid" },
      },
      now,
    ),
    0,
  );
  assert.equal(effectiveRemainingCalls(undefined, now), null);
  assert.equal(
    effectiveRemainingCalls({ ...usage, remainingLast24h: null }, now),
    null,
  );
  const status = {
    pricesMode: "LIVE",
    schedulesMode: "LIVE",
    liveQuota: {
      prices: { ...usage, carrierReported: report },
      schedules: { ...usage, remainingLast24h: 12 },
    },
  } as React.ComponentProps<typeof LiveStatusBar>["status"];
  const html = renderToStaticMarkup(
    React.createElement(LiveStatusBar, { status, onRefresh: () => {} }),
  );
  const main = html.split("<details")[0];
  assert.match(main, /Lịch tàu: còn 12 lượt/);
  assert.match(main, /Giá: còn 36 lượt/);
  assert.doesNotMatch(
    main.replace(/<[^>]*>/g, ""),
    /hãng báo|24 giờ|60 giây|còn 39|40\/|gọi tiếp sau/,
  );
  assert.match(
    main,
    /<button[^>]*disabled=""[^>]*aria-label="Làm mới — đang chờ khoảng cách API"/,
  );
  assert.match(html, /<summary[^>]*>Chi tiết API<\/summary>/);
});


test("Nov 12 selected date is day-first with year; explicit Prices Nov 16 remains independent and guarded", () => {
  const now = new Date("2026-11-12T12:00:00Z");
  const filters = {
    ...buildInitialPlannerSearchFilters("LIVE", now),
    etdFrom: "2026-11-12",
    etdTo: "",
    latestEta: "",
    containerQuantity: 1,
    cargoGrossWeightKg: 28000,
  };
  const before = JSON.stringify(filters);
  const rule = resolvePricesDeparture(filters, now);
  assert.equal(rule.minPricesDate, "2026-11-16");
  assert.equal(rule.tooEarlyForPrices, true);
  assert.equal(formatViDateTime(filters.etdFrom), "12/11/2026");
  assert.equal(formatViDateTime(rule.minPricesDate), "16/11/2026");
  const early = mapPlannerFiltersToCarrierRequests(filters, {
    strictLivePrices: true,
    strictLiveSchedules: true,
  });
  const validate = (request: NormalizedRateSearchRequest) =>
    buildAndValidateHapagOfferRequest(
      { ...request, customerIdentifier: "contact-18@example.test" },
      { strictLiveMode: true, referenceToday: "2026-11-12" },
    );
  const rejected = validate(early.rateRequest);
  assert.equal(rejected.valid, false);
  if (!rejected.valid)
    assert.equal(rejected.error.code, "PRICES_DEPARTURE_TOO_SOON");
  const chosen = { ...filters, pricesEarliestDeparture: "2026-11-16" };
  const mapped = mapPlannerFiltersToCarrierRequests(chosen, {
    strictLivePrices: true,
    strictLiveSchedules: true,
  });
  assert.equal(mapped.scheduleQuery.departureStartDate, "2026-11-12");
  assert.equal(mapped.rateRequest.earliestDepartureDate, "2026-11-16");
  assert.equal(validate(mapped.rateRequest).valid, true);
  assert.equal(
    resolvePricesDeparture(
      { ...chosen, etdFrom: "2026-11-16", pricesEarliestDeparture: undefined },
      now,
    ).usesPricesOnlyDate,
    false,
  );
  assert.equal(
    JSON.stringify(filters),
    before,
    "presentation does not mutate the chosen date",
  );
});


test("Schedules missing leg dates never acquire one-day transit", () => {
  const routes = b2PointToPoint(departure);
  const raw = routes[0];
  Reflect.deleteProperty(raw, "transitTime");
  for (const endpoint of [raw.placeOfReceipt,raw.placeOfDelivery]) {
    if(endpoint) {Reflect.deleteProperty(endpoint,"date"); Reflect.deleteProperty(endpoint,"dateTime");}
  }

  for (const leg of raw.legs) {
    if (leg.departure) {
      delete leg.departure.date;
      delete leg.departure.dateTime;
    }
    if (leg.arrival) {
      delete leg.arrival.date;
      delete leg.arrival.dateTime;
    }
  }
  const option = normalizeHapagPointToPointResponse(routes, "LIVE").schedules[0];
  assert.ok(option);
  assert.equal(option.transitDays, undefined);
  assert.ok(option.legs.every((l) => l.transitDays === undefined));
  const registry = new ProvenanceRegistry();
  const id=registry.recordSearch([option],[],{configFingerprint:"missing",pol:option.pol.unlocode,pod:option.pod.unlocode});
  const grounded=validateGrounding({options:[],route:{pol:option.pol.unlocode,pod:option.pod.unlocode}},Date.now(),registry.resolve(id,"missing").resolver);
  assert.equal(grounded.options.length,1);
  assert.equal(grounded.options[0].etd,"");
  assert.equal(grounded.options[0].eta,"");
  assert.equal(grounded.options[0].transitDays,undefined);

});
