/**
 * Evidence-based cross-API matching (plan #20 §3 "Cross-API matching").
 *
 * Records keep their own stable IDs and source references; this module only
 * decides whether two sources describe the SAME physical movement. There is no
 * global key: vessel + voyage is neither unique (reused voyage numbers) nor
 * always present (dummy vessels, missing IMO, import vs export voyage).
 *
 * A link requires, for every vessel leg:
 *  - same carrier and same source mode (MOCK never joins LIVE);
 *  - vessel IMO equality when both sides carry a real IMO, else exact vessel
 *    name (lower confidence); a dummy/unassigned vessel never matches;
 *  - voyage equality in the export direction at the leg's POL (a voyage that
 *    only equals the import voyage is another direction);
 *  - the leg's POL and POD port calls;
 *  - departure and arrival instants within the same rotation window.
 * Multi-leg routes match leg by leg. More than one candidate → AMBIGUOUS and
 * nothing is linked ("chưa ghép được"). Pure: no I/O, reusable by B3/B4.
 *
 * "Same carrier" is the carrier whose API produced the record (offer / route /
 * vessel schedule source), never the vessel operator: Hapag-Lloyd sells space on
 * partner-operated ships (real pilot: `operatorCarrierCode: "MSK"` on VS1/SE4).
 * Placeholder IMOs (`9999999`, `0000000`) and names ("TO BE NOMINATED") are an
 * unknown vessel: never matched on, shown as "chưa chỉ định tàu".
 */
import type {
  DemoFreightRateOffer,
  NormalizedOfferLeg,
  OfferDepartureAvailability,
  NormalizedVesselSchedule,
  ScheduleOption,
  TransportLeg,
} from './types.ts';
import { parseUtcOffsetMinutes, wallClockMs } from './scheduleMonitoring.ts';

/** Offer leg vs schedule leg instants further apart than this are another call/rotation. */
export const SOURCE_MATCH_TIME_TOLERANCE_HOURS = 48;

export type SourceMatchStatus = 'MATCHED' | 'UNMATCHED' | 'AMBIGUOUS';

export interface LegMatchEvidence {
  legIndex: number;
  matched: boolean;
  /**
   * IMO equality (HIGH); name only because an IMO is missing (LOW); or SERVICE —
   * the carrier stated no vessel at all (real QQS legs) and the leg is identified
   * by service + export voyage + ports + time (LOW).
   */
  vesselBasis?: 'IMO' | 'NAME' | 'SERVICE';
  reasonVi?: string;
}

export interface SourceMatchResult {
  status: SourceMatchStatus;
  confidence?: 'HIGH' | 'LOW';
  scheduleId?: string;
  legs: LegMatchEvidence[];
  reasonVi: string;
}

const norm = (v?: string) => (v || '').trim().toUpperCase();
/** Synthetic leg of the legacy demo seed (seed-data/gfl-demo-v1.json), not a carrier placeholder. */
const LEGACY_DEMO_LEG = /^EXAMPLE VOYAGER AI$/;
/**
 * The canonical legacy demo seed's offer → schedule references (seed-data/
 * gfl-demo-v1.json `normalizedOffers`). Only these MOCK offers, on exactly
 * these schedules, may carry the synthetic "EXAMPLE VOYAGER AI" leg as "no
 * evidence"; anywhere else that leg is ordinary routing evidence.
 */
const CANONICAL_LEGACY_DEMO_REFERENCES: Readonly<Record<string, string>> = Object.freeze({
  'RATE-VNHPH-DEHAM-OPT-A': 'HL-VNHPH-DEHAM-OPT-A',
  'RATE-VNHPH-DEHAM-OPT-B': 'HL-VNHPH-DEHAM-OPT-B',
  'RATE-VNHPH-DEHAM-OPT-D': 'HL-VNHPH-DEHAM-OPT-D',
  'RATE-VNSGN-NLRTM-OPT-A': 'HL-VNSGN-NLRTM-OPT-A',
  'RATE-VNHPH-NLRTM-OPT-A': 'HL-VNHPH-NLRTM-OPT-A',
});
const isCanonicalLegacyDemoReference = (offer: DemoFreightRateOffer, schedule: ScheduleOption) =>
  (offer.sourceMode || 'MOCK') === 'MOCK' &&
  (schedule.sourceMode || 'MOCK') === 'MOCK' &&
  offer.sourceProvider === 'HAPAG_LLOYD_DEMO' &&
  CANONICAL_LEGACY_DEMO_REFERENCES[offer.id] === schedule.id;
const PLACEHOLDER_VESSEL = /^(TBA|TBN|TBD|UNKNOWN|N\/A)\b|TO BE (NOMINATED|NAMED|ADVISED|ANNOUNCED)|EXAMPLE VOYAGER AI|TBA VESSEL/;
/** Carrier placeholder IMOs seen in real responses (Prices legs use 9999999). */
const PLACEHOLDER_IMOS = new Set(['0000000', '9999999']);

export function realImo(imo?: string): string | undefined {
  const v = (imo || '').trim();
  return /^\d{7}$/.test(v) && !PLACEHOLDER_IMOS.has(v) ? v : undefined;
}

/** An explicit placeholder ("TO BE NOMINATED", IMO 9999999): never matched on. */
function isPlaceholderVessel(vesselName?: string, imo?: string): boolean {
  const name = norm(vesselName);
  return (Boolean(name) && PLACEHOLDER_VESSEL.test(name)) || PLACEHOLDER_IMOS.has((imo || '').trim());
}

/**
 * True when the carrier has not identified a real vessel: a placeholder IMO
 * (9999999 / 0000000) or placeholder name ("TO BE NOMINATED", …), or neither a
 * real IMO nor a name. A genuine 7-digit IMO identifies the vessel even when
 * the name is missing.
 */
export function isUnknownVessel(vesselName?: string, imo?: string): boolean {
  const name = norm(vesselName);
  const imoValue = (imo || '').trim();
  if (imoValue && PLACEHOLDER_IMOS.has(imoValue)) return true;
  if (name && PLACEHOLDER_VESSEL.test(name)) return true;
  if (realImo(imoValue)) return false;
  return !name;
}

/** Display label: the vessel name (or its IMO when only that is known), or "chưa chỉ định tàu". */
export function vesselDisplayName(vesselName?: string, imo?: string): string {
  if (isUnknownVessel(vesselName, imo)) return 'chưa chỉ định tàu';
  return (vesselName || '').trim() || `IMO ${(imo || '').trim()}`;
}

function offerInstant(raw?: string): number {
  return raw ? Date.parse(raw) : NaN;
}

function scheduleInstant(wallClock?: string, tz?: string): number {
  const offset = parseUtcOffsetMinutes(tz);
  // Without a known offset the instant is unknown; never guess a timezone.
  if (offset === undefined && !/(Z|[+-]\d{2}:?\d{2})$/.test(wallClock || '')) return NaN;
  return wallClockMs(wallClock, offset ?? 0);
}

/** A port call's instant from its stated offset; NaN (never guessed) without one. Exported for sailing identification. */
export function stampInstant(wallClock?: string, tz?: string): number {
  return scheduleInstant(wallClock, tz);
}

/** Whether two instants are in the same rotation window (same call, not another rotation). */
export function withinRotation(a: number, b: number): boolean {
  return (
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    Math.abs(a - b) <= SOURCE_MATCH_TIME_TOLERANCE_HOURS * 3_600_000
  );
}

function matchLeg(
  oLeg: NormalizedOfferLeg,
  sLeg: TransportLeg,
  legIndex: number,
): LegMatchEvidence {
  const fail = (reasonVi: string): LegMatchEvidence => ({ legIndex, matched: false, reasonVi });
  if (
    !norm(oLeg.departureLocode) ||
    norm(oLeg.departureLocode) !== norm(sLeg.polCode) ||
    norm(oLeg.arrivalLocode) !== norm(sLeg.podCode)
  )
    return fail('Cảng đi/đến của chặng không khớp');

  const oVoyage = norm(oLeg.scheduleVoyageNumber);
  const exportVoyage = norm(sLeg.voyageNumber);
  if (!oVoyage || oVoyage === 'N/A' || !exportVoyage || exportVoyage === 'TBA')
    return fail('Thiếu số chuyến');
  if (oVoyage !== exportVoyage)
    return fail(
      norm(sLeg.importVoyageNumber) === oVoyage
        ? 'Số chuyến trùng chiều nhập, không phải chiều xuất tại cảng đi'
        : 'Số chuyến không khớp',
    );

  if (sLeg.isDummyVessel || isPlaceholderVessel(oLeg.vesselName, oLeg.vesselImoNumber))
    return fail('Tàu chưa được chỉ định (dummy · chưa chỉ định tàu)');
  const oImo = realImo(oLeg.vesselImoNumber);
  const sImo = realImo(sLeg.imoNumber);
  let vesselBasis: LegMatchEvidence['vesselBasis'];
  if (oImo && sImo) {
    if (oImo !== sImo) return fail('IMO tàu khác nhau');
    vesselBasis = 'IMO';
  } else if (!oImo && !norm(oLeg.vesselName)) {
    // No vessel stated by the offer: the service must be stated and equal.
    const service = norm(oLeg.carrierServiceName);
    if (!service || !(service === norm(sLeg.carrierServiceCode) || service === norm(sLeg.carrierServiceName)))
      return fail('Thiếu tàu và dịch vụ (service) không khớp');
    vesselBasis = 'SERVICE';
  } else {
    const oName = norm(oLeg.vesselName);
    const sName = norm(sLeg.vesselName);
    if (!oName || !sName || PLACEHOLDER_VESSEL.test(oName) || PLACEHOLDER_VESSEL.test(sName))
      return fail('Thiếu IMO và tên tàu chưa xác định');
    if (oName !== sName) return fail('Tên tàu khác nhau');
    vesselBasis = 'NAME';
  }

  if (
    !withinRotation(offerInstant(oLeg.departureDateTime), scheduleInstant(sLeg.etd, sLeg.etdTimezone)) ||
    !withinRotation(offerInstant(oLeg.arrivalDateTime), scheduleInstant(sLeg.eta, sLeg.etaTimezone))
  )
    return fail('Thời gian chặng không cùng chuyến (lệch quá 48 giờ hoặc thiếu múi giờ)');

  return { legIndex, matched: true, vesselBasis };
}

/** Does this offer describe exactly this schedule? (one pair, no ambiguity check) */
export function matchOfferToSchedule(
  offer: DemoFreightRateOffer,
  schedule: ScheduleOption,
): SourceMatchResult {
  const unmatched = (reasonVi: string, legs: LegMatchEvidence[] = []): SourceMatchResult => ({
    status: 'UNMATCHED',
    legs,
    reasonVi,
  });
  if (schedule.routeSource === 'PRICES')
    return unmatched('Hành trình theo offer: chỉ liên kết offer của chính nó');
  if (offer.carrierCode !== schedule.carrierCode) return unmatched('Khác hãng tàu');
  if ((offer.sourceMode || 'MOCK') !== (schedule.sourceMode || 'MOCK'))
    return unmatched('Khác nguồn dữ liệu (MOCK/LIVE)');
  const oLegs = (offer.legs || []).filter(
    (l) => !l.modeOfTransport || l.modeOfTransport === 'VESSEL',
  );
  const sLegs = (schedule.legs || []).filter(
    (l) => !l.modeOfTransport || l.modeOfTransport === 'VESSEL',
  );
  if (oLegs.length === 0 || sLegs.length === 0) return unmatched('Thiếu chặng tàu để đối chiếu');
  if (oLegs.length !== sLegs.length) return unmatched('Số chặng tàu khác nhau');
  const legs = sLegs.map((sLeg, i) => matchLeg(oLegs[i], sLeg, i));
  const failed = legs.find((l) => !l.matched);
  if (failed) return unmatched(`Chặng ${failed.legIndex + 1}: ${failed.reasonVi}`, legs);
  const confidence = legs.every((l) => l.vesselBasis === 'IMO') ? 'HIGH' : 'LOW';
  return {
    status: 'MATCHED',
    confidence,
    scheduleId: schedule.id,
    legs,
    reasonVi:
      confidence === 'HIGH'
        ? 'Khớp từng chặng: IMO, chuyến, cảng và thời gian'
        : legs.some((l) => l.vesselBasis === 'SERVICE')
          ? 'Khớp từng chặng theo dịch vụ + chuyến (hãng không nêu tàu), cảng và thời gian'
          : 'Khớp từng chặng theo tên tàu (thiếu IMO), chuyến, cảng và thời gian',
  };
}

/**
 * Matches one offer against all candidate schedules. Exactly one MATCHED
 * candidate links; two or more is AMBIGUOUS and links nothing.
 */
export function matchOfferAcrossSchedules(
  offer: DemoFreightRateOffer,
  schedules: ScheduleOption[],
): SourceMatchResult {
  // Offer-routing options are not independent schedule evidence.
  const results = schedules
    .filter((s) => s.routeSource !== 'PRICES')
    .map((s) => matchOfferToSchedule(offer, s));
  const matches = results.filter((r) => r.status === 'MATCHED');
  if (matches.length === 1) return matches[0];
  if (matches.length > 1)
    return {
      status: 'AMBIGUOUS',
      legs: [],
      reasonVi: `Chưa ghép được: offer khớp ${matches.length} lịch tàu`,
    };
  return {
    status: 'UNMATCHED',
    legs: results.length === 1 ? results[0].legs : [],
    reasonVi:
      results.length === 1
        ? `Chưa ghép được: ${results[0].reasonVi}`
        : 'Chưa ghép được với lịch tàu nào',
  };
}

export interface VesselScheduleLegMatch {
  matched: boolean;
  vesselScheduleId?: string;
  transportCallReference?: string;
  vesselBasis?: 'IMO' | 'NAME' | 'SERVICE';
  reasonVi: string;
}

/**
 * Does vessel schedule `vs` (DCSA GET /vessel-schedules) carry offer leg
 * `legIndex`? Requires the same source carrier and mode, a real vessel (IMO
 * equality when both have one), and a port call at the leg's POL with the leg's
 * voyage as EXPORT voyage, departing within the rotation window. The vessel
 * operator (`operatorCarrierCode`) is deliberately ignored.
 */
export function matchOfferLegToVesselSchedule(
  offer: DemoFreightRateOffer,
  legIndex: number,
  vs: NormalizedVesselSchedule,
): VesselScheduleLegMatch {
  const fail = (reasonVi: string): VesselScheduleLegMatch => ({ matched: false, reasonVi });
  if (offer.carrierCode !== vs.carrierCode) return fail('Khác hãng tàu (nguồn dữ liệu)');
  if ((offer.sourceMode || 'MOCK') !== (vs.sourceMode || 'MOCK'))
    return fail('Khác nguồn dữ liệu (MOCK/LIVE)');
  const leg = (offer.legs || []).filter(
    (l) => !l.modeOfTransport || l.modeOfTransport === 'VESSEL',
  )[legIndex];
  if (!leg) return fail('Không có chặng tàu này trong offer');
  if (vs.isDummyVessel || isPlaceholderVessel(leg.vesselName, leg.vesselImoNumber))
    return fail('Tàu chưa được chỉ định (dummy · chưa chỉ định tàu)');
  const oImo = realImo(leg.vesselImoNumber);
  const sImo = realImo(vs.vesselIMONumber);
  let vesselBasis: VesselScheduleLegMatch['vesselBasis'];
  if (oImo && sImo) {
    if (oImo !== sImo) return fail('IMO tàu khác nhau');
    vesselBasis = 'IMO';
  } else if (!oImo && !norm(leg.vesselName)) {
    const service = norm(leg.carrierServiceName);
    if (!service || !(service === norm(vs.carrierServiceCode) || service === norm(vs.carrierServiceName)))
      return fail('Thiếu tàu và dịch vụ (service) không khớp');
    vesselBasis = 'SERVICE';
  } else {
    if (!norm(leg.vesselName) || norm(leg.vesselName) !== norm(vs.vesselName))
      return fail('Thiếu IMO và tên tàu khác nhau');
    vesselBasis = 'NAME';
  }
  const voyage = norm(leg.scheduleVoyageNumber);
  if (!voyage) return fail('Thiếu số chuyến');
  const at = offerInstant(leg.departureDateTime);
  const call = vs.transportCalls.find(
    (tc) =>
      norm(tc.unlocode) === norm(leg.departureLocode) &&
      norm(tc.carrierExportVoyageNumber) === voyage &&
      withinRotation(at, scheduleInstant(tc.departureDateTime, tc.departureTimezone)),
  );
  if (!call) return fail('Không có lượt ghé cảng đi với số chuyến chiều xuất và thời gian khớp');
  return {
    matched: true,
    vesselScheduleId: vs.id,
    transportCallReference: call.transportCallReference,
    vesselBasis,
    reasonVi:
      vesselBasis === 'IMO'
        ? 'Khớp lịch tàu: IMO, chuyến chiều xuất, cảng đi và thời gian'
        : 'Khớp lịch tàu theo tên tàu (thiếu IMO), chuyến, cảng đi và thời gian',
  };
}

/**
 * Does one Prices availability entry (a carrier answer for one routing) describe
 * exactly this schedule? Same evidence as price attribution: source carrier and
 * mode, the same number of vessel legs, and per leg the POL and POD, the export
 * voyage, the service when both state it, and departure/arrival instants within
 * the rotation window. Missing evidence fails closed.
 */
export function availabilityMatchesSchedule(
  a: OfferDepartureAvailability,
  schedule: ScheduleOption,
): boolean {
  if (a.carrierCode !== schedule.carrierCode) return false;
  if ((a.sourceMode || 'MOCK') !== (schedule.sourceMode || 'MOCK')) return false;
  const sLegs = (schedule.legs || []).filter(
    (l) => !l.modeOfTransport || l.modeOfTransport === 'VESSEL',
  );
  const aLegs = a.legs || [];
  if (aLegs.length === 0 || aLegs.length !== sLegs.length) return false;
  return aLegs.every((l, i) => {
    const s = sLegs[i];
    if (!norm(l.departureLocode) || norm(l.departureLocode) !== norm(s.polCode)) return false;
    if (!norm(l.arrivalLocode) || norm(l.arrivalLocode) !== norm(s.podCode)) return false;
    if (!norm(l.voyageNumber) || norm(l.voyageNumber) !== norm(s.voyageNumber)) return false;
    const service = norm(l.serviceName);
    if (service && norm(s.carrierServiceCode || s.carrierServiceName) && !sameService(service, s)) return false;
    if (!withinRotation(offerInstant(l.departureDateTime), scheduleInstant(s.etd, s.etdTimezone))) return false;
    // Arrival is checked when the carrier states it on both sides.
    if (l.arrivalDateTime && s.eta && !withinRotation(offerInstant(l.arrivalDateTime), scheduleInstant(s.eta, s.etaTimezone)))
      return false;
    return true;
  });
}

/**
 * Carrier answers that belong to this schedule, split into `linked` (match this
 * schedule and no other candidate) and `ambiguous` (also match another
 * candidate). An ambiguous answer is never attached to any schedule.
 */
export function availabilityForSchedule(
  schedule: ScheduleOption,
  availability: OfferDepartureAvailability[] | undefined,
  candidateSchedules?: ScheduleOption[],
): { linked: OfferDepartureAvailability[]; ambiguous: OfferDepartureAvailability[] } {
  const linked: OfferDepartureAvailability[] = [];
  const ambiguous: OfferDepartureAvailability[] = [];
  const ownRouting = (a: OfferDepartureAvailability, route: ScheduleOption) =>
    route.routeSource === 'PRICES' &&
    a.carrierCode === route.carrierCode &&
    (a.sourceMode || 'MOCK') === (route.sourceMode || 'MOCK') &&
    routingKeyOf(a.departureDateTime, a.legs) === route.routingKey;
  for (const a of availability || []) {
    // An offer-routing option takes exactly the answers for its own routing.
    if (schedule.routeSource === 'PRICES') {
      if (ownRouting(a, schedule)) {
        const shared = (candidateSchedules || []).some((c) => c.id !== schedule.id && ownRouting(a, c));
        (shared ? ambiguous : linked).push(a);
      }
      continue;
    }
    if (!availabilityMatchesSchedule(a, schedule)) continue;
    const others = (candidateSchedules || []).filter(
      (c) =>
        c.id !== schedule.id &&
        (c.routeSource === 'PRICES' ? ownRouting(a, c) : availabilityMatchesSchedule(a, c)),
    );
    (others.length ? ambiguous : linked).push(a);
  }
  return { linked, ambiguous };
}

function sameService(service: string, leg: TransportLeg): boolean {
  return service === norm(leg.carrierServiceCode) || service === norm(leg.carrierServiceName);
}

/** Full vessel-leg route identity shared by normalization, grouping and unmatched cards. */
export function routingKeyOf(
  departureDateTime: string | undefined,
  legs: Array<{
    serviceName?: string;
    voyageNumber?: string;
    departureLocode?: string;
    arrivalLocode?: string;
    departureDateTime?: string;
    arrivalDateTime?: string;
  }>,
): string {
  const instant = (raw?: string) => {
    const t = Date.parse(raw || '');
    return Number.isFinite(t) ? new Date(t).toISOString() : raw || '?';
  };
  return JSON.stringify([
    instant(departureDateTime),
    ...legs.map((l) => [
      l.serviceName?.trim() || '?',
      l.voyageNumber?.trim() || '?',
      l.departureLocode?.trim().toUpperCase() || '?',
      l.arrivalLocode?.trim().toUpperCase() || '?',
      instant(l.departureDateTime),
      instant(l.arrivalDateTime),
    ]),
  ]);
}

/**
 * An explicit `Offer.scheduleId` is a claim, not evidence. It holds only for the
 * same source carrier, mode, POL and POD, and only when nothing the offer KNOWS
 * about its routing contradicts the schedule. Each fact is compared only when
 * both sides state it; missing or placeholder data is no evidence either way:
 *  - vessel: real IMO vs real IMO, else name vs name (a real IMO without a
 *    name still identifies the vessel; 9999999 / 0000000 / "TO BE NOMINATED"
 *    identify nothing);
 *  - ports, export voyage, departure/arrival instants (rotation window).
 * Same number of vessel legs → compared leg by leg, in order. Different counts
 * → the routing must start at POL and end at POD, and each offer leg spans
 * schedule legs in order: from the schedule leg leaving its departure port to
 * the one reaching its arrival port. Its own times must agree with those calls,
 * its voyage must be one of the spanned voyages, and a vessel it identifies
 * must be on the spanned legs — even when another leg's vessel is unassigned.
 * Offer-routing options (built from the offer itself) only need the identity checks.
 */
export function explicitReferenceHolds(offer: DemoFreightRateOffer, schedule: ScheduleOption): boolean {
  if (!offer.scheduleId || offer.scheduleId !== schedule.id) return false;
  if (offer.carrierCode !== schedule.carrierCode) return false;
  if ((offer.sourceMode || 'MOCK') !== (schedule.sourceMode || 'MOCK')) return false;
  if (norm(offer.polCode) !== norm(schedule.pol?.unlocode) || norm(offer.podCode) !== norm(schedule.pod?.unlocode))
    return false;
  if (schedule.routeSource === 'PRICES') return true;
  const isVessel = (l: { modeOfTransport?: string }) => !l.modeOfTransport || l.modeOfTransport === 'VESSEL';
  // Only the canonical legacy MOCK seed's synthetic leg ("EXAMPLE VOYAGER AI") is no
  // evidence. Any other offer — LIVE, or another MOCK offer — keeps that leg's ports,
  // voyage and times as evidence, like every carrier placeholder ("TO BE NOMINATED",
  // 9999999, an unassigned vessel).
  const legacy = isCanonicalLegacyDemoReference(offer, schedule);
  const oLegs = (offer.legs || []).filter(
    (l) => isVessel(l) && !(legacy && LEGACY_DEMO_LEG.test(norm(l.vesselName))),
  );
  const sLegs = (schedule.legs || []).filter(isVessel);
  if (oLegs.length === 0) return true;
  const both = (a?: string, b?: string) => Boolean(norm(a)) && Boolean(norm(b));
  const agrees = (a?: string, b?: string) => !both(a, b) || norm(a) === norm(b);
  /** 'same' | 'different' | undefined (not comparable: missing / placeholder on either side). */
  const vessel = (o: NormalizedOfferLeg, sl: TransportLeg): 'same' | 'different' | undefined => {
    if (isUnknownVessel(o.vesselName, o.vesselImoNumber) || sl.isDummyVessel || isUnknownVessel(sl.vesselName, sl.imoNumber))
      return undefined;
    const oImo = realImo(o.vesselImoNumber);
    const sImo = realImo(sl.imoNumber);
    if (oImo && sImo) return oImo === sImo ? 'same' : 'different';
    if (both(o.vesselName, sl.vesselName)) return norm(o.vesselName) === norm(sl.vesselName) ? 'same' : 'different';
    return undefined;
  };
  const timeAgrees = (raw: string | undefined, wall: string | undefined, tz: string | undefined) => {
    const t = offerInstant(raw);
    const u = scheduleInstant(wall, tz);
    return !Number.isFinite(t) || !Number.isFinite(u) || withinRotation(t, u);
  };
  if (oLegs.length === sLegs.length)
    return oLegs.every((o, i) => {
      const sl = sLegs[i];
      return (
        agrees(o.departureLocode, sl.polCode) &&
        agrees(o.arrivalLocode, sl.podCode) &&
        agrees(o.scheduleVoyageNumber, sl.voyageNumber) &&
        vessel(o, sl) !== 'different' &&
        timeAgrees(o.departureDateTime, sl.etd, sl.etdTimezone) &&
        timeAgrees(o.arrivalDateTime, sl.eta, sl.etaTimezone)
      );
    });
  if (!agrees(oLegs[0].departureLocode, schedule.pol?.unlocode)) return false;
  if (!agrees(oLegs[oLegs.length - 1].arrivalLocode, schedule.pod?.unlocode)) return false;
  // Each offer leg spans schedule legs [from..to], contiguous and in order. A span
  // that cannot be placed safely (excess legs, a gap, an unknown arrival before
  // another leg) is ambiguous evidence and fails closed.
  let next = 0;
  for (let k = 0; k < oLegs.length; k++) {
    const o = oLegs[k];
    const isLast = k === oLegs.length - 1;
    if (next >= sLegs.length) return false; // more offer legs than schedule calls left
    const from = norm(o.departureLocode)
      ? sLegs.findIndex((sl, i) => i >= next && norm(sl.polCode) === norm(o.departureLocode))
      : next;
    if (from !== next) return false; // departure port missing from the route, or a gap
    let to: number;
    if (norm(o.arrivalLocode)) {
      to = sLegs.findIndex((sl, i) => i >= from && norm(sl.podCode) === norm(o.arrivalLocode));
      if (to < 0) return false;
    } else if (isLast) {
      to = sLegs.length - 1; // the last leg ends at POD
    } else {
      return false; // unknown arrival before another leg: the split is ambiguous
    }
    if (isLast && to !== sLegs.length - 1) return false; // the routing must reach POD
    const span = sLegs.slice(from, to + 1);
    if (!timeAgrees(o.departureDateTime, sLegs[from].etd, sLegs[from].etdTimezone)) return false;
    if (!timeAgrees(o.arrivalDateTime, sLegs[to].eta, sLegs[to].etaTimezone)) return false;
    if (norm(o.scheduleVoyageNumber) && !span.some((sl) => !norm(sl.voyageNumber) || norm(sl.voyageNumber) === norm(o.scheduleVoyageNumber)))
      return false;
    const vessels = span.map((sl) => vessel(o, sl));
    if (vessels.some((v) => v !== undefined) && !vessels.includes('same')) return false;
    next = to + 1;
  }
  return true;
}

/** T&T movement comparison shares the canonical vessel/direction/rotation rules.
 * Ignoring ONE field is for exception detection, never a verified schedule link.
 */
export function matchTrackingMovement(
  planned: {
    carrierCode: string;
    sourceMode: string;
    pol: string;
    pod: string;
    vesselName?: string;
    vesselImo?: string;
    exportVoyage?: string;
    etd?: string;
    eta?: string;
  },
  reported: {
    carrierCode: string;
    sourceMode: string;
    pol: string;
    pod: string;
    vesselName?: string;
    vesselImo?: string;
    exportVoyage?: string;
    etd?: string;
    eta?: string;
  },
  exception?: 'vessel' | 'voyage' | 'ports',
): { matched: boolean } {
  if (
    !norm(planned.carrierCode) ||
    !['MOCK', 'LIVE'].includes(planned.sourceMode) ||
    ![planned.pol, planned.pod, reported.pol, reported.pod].every((p) =>
      norm(p),
    ) ||
    planned.carrierCode !== reported.carrierCode ||
    planned.sourceMode !== reported.sourceMode
  )
    return { matched: false };
  if (
    exception !== 'ports' &&
    (norm(planned.pol) !== norm(reported.pol) ||
      norm(planned.pod) !== norm(reported.pod))
  )
    return { matched: false };
  // Even a changed intermediate port needs one known endpoint of this leg.
  if (
    exception === 'ports' &&
    planned.pol !== reported.pol &&
    planned.pod !== reported.pod
  )
    return { matched: false };
  if (
    !norm(planned.exportVoyage) ||
    !norm(reported.exportVoyage) ||
    [planned.exportVoyage, reported.exportVoyage].some((v) =>
      ['N/A', 'TBA', 'TBN', 'TBD', 'UNKNOWN'].includes(norm(v)),
    ) ||
    (exception !== 'voyage' &&
      norm(planned.exportVoyage) !== norm(reported.exportVoyage))
  )
    return { matched: false };
  if (
    isPlaceholderVessel(planned.vesselName, planned.vesselImo) ||
    isPlaceholderVessel(reported.vesselName, reported.vesselImo)
  )
    return { matched: false };
  const p = realImo(planned.vesselImo),
    r = realImo(reported.vesselImo);
  if (
    exception === 'vessel'
      ? !p || !r
      : p && r
        ? p !== r
        : !norm(planned.vesselName) ||
          norm(planned.vesselName) !== norm(reported.vesselName)
  )
    return { matched: false };
  return {
    matched:
      withinRotation(offerInstant(planned.etd), offerInstant(reported.etd)) &&
      withinRotation(offerInstant(planned.eta), offerInstant(reported.eta)),
  };
}
