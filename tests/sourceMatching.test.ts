/** B2 — evidence-based offer ↔ schedule matching (shared/sourceMatching.ts). */
import test from "node:test";
import assert from "node:assert/strict";
import {
  matchOfferAcrossSchedules,
  matchOfferToSchedule,
} from "../shared/sourceMatching.ts";
import { matchApplicableRateForSchedule } from "../shared/oceanDomain.ts";
import type {
  DemoFreightRateOffer,
  NormalizedOfferLeg,
  ScheduleOption,
  TransportLeg,
} from "../shared/types.ts";

const sLeg = (p: Partial<TransportLeg> = {}): TransportLeg => ({
  legSequence: 1,
  role: "DIRECT",
  vesselName: "SYNTHETIC EXPRESS",
  imoNumber: "9321483",
  voyageNumber: "045W",
  importVoyageNumber: "044E",
  polCode: "VNHPH",
  polName: "Hai Phong",
  podCode: "SAJED",
  podName: "Jeddah",
  // Port wall-clock: 03:00 on the 21st in Hai Phong is 20:00Z on the 20th.
  etd: "2026-11-21 03:00",
  etdTimezone: "UTC+7",
  eta: "2026-12-05 05:00",
  etaTimezone: "UTC+3",
  transitDays: 14,
  modeOfTransport: "VESSEL",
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
  ...p,
});

const schedule = (legs: TransportLeg[], p: Partial<ScheduleOption> = {}): ScheduleOption =>
  ({
    id: p.id || "S1",
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    sourceMode: "LIVE",
    legs,
    pol: { unlocode: "VNHPH" },
    pod: { unlocode: "SAJED" },
    etd: legs[0].etd,
    eta: legs.at(-1)!.eta,
    ...p,
  }) as ScheduleOption;

const offer = (legs: NormalizedOfferLeg[], p: Partial<DemoFreightRateOffer> = {}): DemoFreightRateOffer =>
  ({
    id: "O1",
    scheduleId: "",
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    sourceMode: "LIVE",
    polCode: "VNHPH",
    podCode: "SAJED",
    legs,
    ...p,
  }) as DemoFreightRateOffer;

test("match: IMO + export voyage + ports + instants (UTC vs port-local day) → MATCHED HIGH", () => {
  const r = matchOfferToSchedule(offer([oLeg()]), schedule([sLeg()]));
  assert.equal(r.status, "MATCHED");
  assert.equal(r.confidence, "HIGH");
  assert.equal(r.scheduleId, "S1");
});

test("match: missing IMO falls back to exact vessel name with LOW confidence", () => {
  const r = matchOfferToSchedule(
    offer([oLeg({ vesselImoNumber: undefined })]),
    schedule([sLeg({ imoNumber: "0000000" })]),
  );
  assert.equal(r.status, "MATCHED");
  assert.equal(r.confidence, "LOW");
});

test("match: different IMO with the same name and voyage is not the same vessel", () => {
  // 9801024 is a carrier placeholder (unknown vessel), not "another IMO": use a real one.
  const r = matchOfferToSchedule(offer([oLeg({ vesselImoNumber: "9811000" })]), schedule([sLeg()]));
  assert.equal(r.status, "UNMATCHED");
  assert.match(r.reasonVi, /IMO/);
});

test("match: reused voyage number in another rotation is not linked", () => {
  const r = matchOfferToSchedule(
    offer([oLeg()]),
    schedule([sLeg({ etd: "2027-02-20 03:00", eta: "2027-03-06 05:00" })]),
  );
  assert.equal(r.status, "UNMATCHED");
  assert.match(r.reasonVi, /không cùng chuyến/);
});

test("match: dummy vessel never links, even with equal voyage and name", () => {
  const r = matchOfferToSchedule(
    offer([oLeg({ vesselImoNumber: undefined })]),
    schedule([sLeg({ isDummyVessel: true, imoNumber: "0000000" })]),
  );
  assert.equal(r.status, "UNMATCHED");
  assert.match(r.reasonVi, /dummy/);
});

test("match: import voyage is another direction than the export voyage at POL", () => {
  const r = matchOfferToSchedule(offer([oLeg({ scheduleVoyageNumber: "044E" })]), schedule([sLeg()]));
  assert.equal(r.status, "UNMATCHED");
  assert.match(r.reasonVi, /chiều nhập/);
});

test("match: multi-leg matches per leg; one wrong leg leaves the offer unmatched", () => {
  const feeder = sLeg({ podCode: "MYTPP", voyageNumber: "001S", imoNumber: "9100001", vesselName: "FEEDER", eta: "2026-11-24 22:30", etaTimezone: "UTC+8" });
  const mother = sLeg({ polCode: "MYTPP", voyageNumber: "001W", imoNumber: "9100002", vesselName: "MOTHER", etd: "2026-11-26 16:00", etdTimezone: "UTC+8" });
  const oFeeder = oLeg({ arrivalLocode: "MYTPP", scheduleVoyageNumber: "001S", vesselImoNumber: "9100001", vesselName: "FEEDER", arrivalDateTime: "2026-11-24T14:30:00Z" });
  const oMother = oLeg({ departureLocode: "MYTPP", scheduleVoyageNumber: "001W", vesselImoNumber: "9100002", vesselName: "MOTHER", departureDateTime: "2026-11-26T08:00:00Z" });
  const s = schedule([feeder, mother]);
  const ok = matchOfferToSchedule(offer([oFeeder, oMother]), s);
  assert.equal(ok.status, "MATCHED");
  assert.equal(ok.legs.length, 2);
  const bad = matchOfferToSchedule(offer([oFeeder, { ...oMother, scheduleVoyageNumber: "002W" }]), s);
  assert.equal(bad.status, "UNMATCHED");
  assert.match(bad.reasonVi, /^Chặng 2/);
  assert.equal(matchOfferToSchedule(offer([oFeeder]), s).status, "UNMATCHED");
});

test("match: MOCK never joins LIVE and carriers never mix", () => {
  assert.equal(matchOfferToSchedule(offer([oLeg()], { sourceMode: "MOCK" }), schedule([sLeg()])).status, "UNMATCHED");
  assert.equal(matchOfferToSchedule(offer([oLeg()], { carrierCode: "MAEU" }), schedule([sLeg()])).status, "UNMATCHED");
});

test("match: an offer matching two schedules is AMBIGUOUS and links to neither", () => {
  const a = schedule([sLeg()], { id: "A" });
  const b = schedule([sLeg()], { id: "B" });
  const o = offer([oLeg()], {
    productType: "QUICK_QUOTES",
    validFrom: "2026-11-01",
    validTo: "2026-12-31",
    minQuantity: 1,
    maxQuantity: 20,
    equipmentRates: { "40HC": { currency: "USD", comparableUnitRate: 100, charges: [] } as any },
  });
  assert.equal(matchOfferAcrossSchedules(o, [a, b]).status, "AMBIGUOUS");
  assert.equal(matchOfferAcrossSchedules(o, [a]).status, "MATCHED");
  const criteria = { equipmentType: "40HC" as const, containerQuantity: 1 };
  assert.ok(matchApplicableRateForSchedule(a, criteria, [o], [a]));
  assert.equal(matchApplicableRateForSchedule(a, criteria, [o], [a, b]), null);
  assert.equal(matchApplicableRateForSchedule(b, criteria, [o], [a, b]), null);
});
