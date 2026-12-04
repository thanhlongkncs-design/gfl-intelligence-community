/**
 * MOCK Planner data that stays usable over time.
 *
 * The seeded demo dataset (seed-data/gfl-demo-v1.json) has fixed dates around
 * October–November 2026. For Planner searches in MOCK only, its records are
 * moved forward by whole weeks so the first demo departure is always at least
 * 5 days ahead of "today" (weekday and rotation kept; deterministic for a given
 * clock). The moved record carries `demoShiftDays`, so moving it again is
 * idempotent, and it is a view of seeded evidence — never ingested as a new
 * catalog version (see PostgresCarrierCatalog.ingest).
 *
 * Demo offers get the per-leg routing a real Quick Quotes offer carries
 * (vessel, IMO, export voyage, service, instants, cut-offs) copied from their
 * demo schedule, and the dataset covers every Planner case:
 *  - QQ (+ Spot) on its demo schedule (explicit demo reference, same legs);
 *  - a priced departure Schedules does not return (Prices-only option);
 *  - a schedule without any price (Schedules-only option);
 *  - Spot refused for one routing (CAPACITY) and one lane (RESTRICTIONS);
 *  - DG requests priced with the DG declaration (DGP estimate).
 * Only seeded demo providers are touched; simulation and LIVE data never are.
 */
import type {
  ContainerEquipmentType,
  DemoFreightRateOffer,
  NormalizedOfferLeg,
  OfferDepartureAvailability,
  ScheduleOption,
} from '../../shared/types.ts';
import type { NormalizedRateSearchRequest } from '../../shared/carrierCore.ts';
import { routingKeyOf } from '../../shared/sourceMatching.ts';
import { parseUtcOffsetMinutes, wallClockMs } from '../../shared/scheduleMonitoring.ts';
import { describeHapagUnavailableReasonVi } from './hapagLloydPricesAdapter.ts';

/** Seed timeline anchor: the seeded demo search window starts here. */
export const DEMO_TIMELINE_ANCHOR = '2026-10-20';
const DAY_MS = 86_400_000;
const DEMO_PROVIDERS = new Set(['HAPAG_LLOYD_DEMO', 'MAERSK_DEMO']);
/** Schedules does not return this departure, Prices does: the Prices-only demo case. */
export const DEMO_PRICES_ONLY_SCHEDULE_IDS = new Set(['HL-VNHPH-DEHAM-OPT-D']);
/** Demo offer that also gets a Spot sibling on the same routing (QQ + Spot priced). */
const DEMO_SPOT_SIBLING: Record<string, string> = {
  'RATE-VNHPH-DEHAM-OPT-A': 'RATE-VNHPH-DEHAM-OPT-B',
};
/** Demo Spot refusals per schedule routing. */
const DEMO_SPOT_REFUSALS: Record<string, 'CAPACITY' | 'RESTRICTIONS'> = {
  'HL-VNHPH-DEHAM-OPT-D': 'CAPACITY',
  'HL-VNSGN-NLRTM-OPT-A': 'RESTRICTIONS',
};

export function isSeededDemoRecord(record: { sourceProvider?: string } | undefined): boolean {
  return Boolean(record && DEMO_PROVIDERS.has(record.sourceProvider || ''));
}

/** Whole weeks that move the seed anchor to today or later (0 before the anchor). */
export function demoShiftDaysFor(now: number = Date.now()): number {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const behind = Math.ceil((today - Date.parse(`${DEMO_TIMELINE_ANCHOR}T00:00:00Z`)) / DAY_MS);
  return behind <= 0 ? 0 : Math.ceil(behind / 7) * 7;
}

const DATE_TEXT = /^(\d{4}-\d{2}-\d{2})(?=$|[T ]\d{2}:\d{2})/;

/** Moves the calendar date of a date / wall-clock / ISO text by `days`, keeping time and offset. */
export function shiftDateText(value: string, days: number): string {
  const m = value.match(DATE_TEXT);
  if (!m || !days) return value;
  const moved = new Date(Date.parse(`${m[1]}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
  return moved + value.slice(m[1].length);
}

function shiftDeep(value: unknown, days: number): unknown {
  if (typeof value === 'string') return shiftDateText(value, days);
  if (Array.isArray(value)) return value.map((v) => shiftDeep(v, days));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shiftDeep(v, days)]));
  return value;
}

/** The record on the demo timeline `targetShift` (idempotent via `demoShiftDays`). */
export function rebaseDemoRecord<T extends object>(record: T, targetShift: number): T {
  const current = (record as { demoShiftDays?: number }).demoShiftDays ?? 0;
  const delta = targetShift - current;
  if (!delta) return record;
  return { ...(shiftDeep(record, delta) as T), demoShiftDays: targetShift };
}

function isoOf(wallClock?: string, tz?: string): string | undefined {
  const ms = wallClockMs(wallClock, parseUtcOffsetMinutes(tz) ?? 0);
  return Number.isFinite(ms) && parseUtcOffsetMinutes(tz) !== undefined ? new Date(ms).toISOString() : undefined;
}

/** Offer legs as the Prices API states them, copied from the demo schedule. */
function offerLegsOf(schedule: ScheduleOption, withVessel: boolean): NormalizedOfferLeg[] {
  return (schedule.legs || []).map((l, i) => ({
    sequenceNumber: i + 1,
    modeOfTransport: 'VESSEL',
    departureLocode: l.polCode,
    departureLocationName: l.polName,
    departureDateTime: isoOf(l.etd, l.etdTimezone) || '',
    arrivalLocode: l.podCode,
    arrivalLocationName: l.podName,
    arrivalDateTime: isoOf(l.eta, l.etaTimezone) || '',
    // Real QQS legs carry no vessel; QQ legs name vessel and IMO.
    ...(withVessel ? { vesselName: l.vesselName, vesselImoNumber: l.imoNumber } : {}),
    scheduleVoyageNumber: l.voyageNumber,
    carrierServiceName: l.carrierServiceCode || l.carrierServiceName,
  }));
}

function cutOffIso(schedule: ScheduleOption, code: string): string | undefined {
  const c = schedule.cutOffs.find((x) => x.code === code && x.timestamp);
  return c ? isoOf(c.timestamp, c.timezone || schedule.etdTimezone) : undefined;
}

/**
 * A demo offer with the routing of its demo schedule. It keeps its explicit demo
 * reference (`scheduleId`): re-published TEST copies of a demo route must not make
 * the demo ambiguous. When Schedules does not return that departure the reference
 * resolves to nothing and the offer is a Prices-only option.
 */
function withRouting(offer: DemoFreightRateOffer, schedule: ScheduleOption): DemoFreightRateOffer {
  const legs = offerLegsOf(schedule, offer.productType === 'QUICK_QUOTES');
  const first = legs[0];
  const last = legs[legs.length - 1];
  return {
    ...offer,
    legs,
    placeOfReceiptDate: first?.departureDateTime || offer.placeOfReceiptDate,
    portOfLoadingDateTime: first?.departureDateTime || offer.portOfLoadingDateTime,
    portOfDischargeDateTime: last?.arrivalDateTime || offer.portOfDischargeDateTime,
    placeOfDeliveryDateTime: last?.arrivalDateTime || offer.placeOfDeliveryDateTime,
    transitTimeDays: schedule.transitDays,
    cutOffDateTime: cutOffIso(schedule, 'FCL') || offer.cutOffDateTime,
    documentationClosureDateTime: cutOffIso(schedule, 'DOC') || offer.documentationClosureDateTime,
    verifiedGrossMassDateTime: cutOffIso(schedule, 'VGM') || offer.verifiedGrossMassDateTime,
  };
}

/** Schedules MOCK answer: demo routes on today's timeline, minus the Prices-only departure. */
export function demoPlannerSchedules(schedules: ScheduleOption[], now: number = Date.now()): ScheduleOption[] {
  const shift = demoShiftDaysFor(now);
  return schedules
    .filter((s) => !(isSeededDemoRecord(s) && DEMO_PRICES_ONLY_SCHEDULE_IDS.has(s.id)))
    .map((s) => (isSeededDemoRecord(s) ? rebaseDemoRecord(s, shift) : s));
}

function availabilityOf(
  offer: DemoFreightRateOffer,
  productType: OfferDepartureAvailability['productType'],
  request: NormalizedRateSearchRequest,
  refusal?: 'CAPACITY' | 'RESTRICTIONS',
): OfferDepartureAvailability {
  const legs = (offer.legs || []).map((l) => ({
    serviceName: l.carrierServiceName,
    voyageNumber: l.scheduleVoyageNumber,
    departureLocode: l.departureLocode,
    arrivalLocode: l.arrivalLocode,
    departureDateTime: l.departureDateTime,
    arrivalDateTime: l.arrivalDateTime,
  }));
  const departureDateTime = offer.placeOfReceiptDate || offer.portOfLoadingDateTime || legs[0]?.departureDateTime;
  const reason = refusal ? describeHapagUnavailableReasonVi(refusal, { departureDateTime }) : undefined;
  const equipmentType = request.equipmentType as ContainerEquipmentType;
  return {
    carrierCode: offer.carrierCode,
    sourceMode: 'MOCK',
    productType,
    carrierOfferRequestReference: offer.carrierOfferRequestReference,
    ...(refusal ? {} : { offerId: offer.id }),
    departureDateTime,
    firstVesselName: offer.legs?.[0]?.vesselName,
    firstVoyageNumber: offer.legs?.[0]?.scheduleVoyageNumber,
    routingKey: routingKeyOf(departureDateTime, legs),
    legs,
    offered: !refusal,
    status: refusal || 'OFFERED',
    ...(typeof request.quantity === 'number' ? { requestedUnits: request.quantity } : {}),
    ...(refusal ? { reasonCode: refusal, reasonShortVi: reason!.shortVi, reasonVi: reason!.fullVi } : {}),
    equipment: [
      {
        isoCode: String(request.isoEquipmentSizeType || equipmentType || ''),
        ...(equipmentType ? { equipmentType } : {}),
        requested: true,
        offered: !refusal,
        ...(refusal ? { reasonCode: refusal } : {}),
      },
    ],
  };
}

/**
 * Prices MOCK answer for one request: demo offers with real-looking routing on
 * today's timeline, a Spot sibling, Spot refusals and the DG declaration.
 */
export function demoPlannerPrices(
  offers: DemoFreightRateOffer[],
  catalogSchedules: ScheduleOption[],
  request: NormalizedRateSearchRequest,
  requested: Set<string>,
  now: number = Date.now(),
): { offers: DemoFreightRateOffer[]; availability: OfferDepartureAvailability[] } {
  const shift = demoShiftDaysFor(now);
  const scheduleById = new Map(catalogSchedules.map((s) => [s.id, s]));
  const byId = new Map(offers.map((o) => [o.id, o]));
  const dangerousGoods: DemoFreightRateOffer['dangerousGoods'] | undefined = request.isHazardous
    ? request.unNumber
      ? { requestMode: 'UN_NUMBER', unNumber: request.unNumber, ...(request.imoClass ? { imoClass: request.imoClass } : {}) }
      : request.imoClass
        ? { requestMode: 'IMO_CLASS', imoClass: request.imoClass }
        : { requestMode: 'FLAG_ONLY' }
    : undefined;
  const out: DemoFreightRateOffer[] = [];
  const availability: OfferDepartureAvailability[] = [];
  const push = (offer: DemoFreightRateOffer) => {
    const priced = dangerousGoods ? { ...offer, dangerousGoods } : offer;
    out.push(priced);
    if (offer.legs?.length) availability.push(availabilityOf(priced, priced.productType, request));
  };
  for (const raw of offers) {
    if (!isSeededDemoRecord(raw)) {
      if (requested.has(raw.productType)) out.push(raw);
      continue;
    }
    // Both on today's timeline first (idempotent), then the routing is copied: never shifted twice.
    const seeded = scheduleById.get(raw.scheduleId);
    const schedule = seeded && rebaseDemoRecord(seeded, shift);
    const base = rebaseDemoRecord(raw, shift);
    const offer = schedule && raw.carrierCode === 'HLCU' ? withRouting(base, schedule) : base;
    if (requested.has(offer.productType)) push(offer);
    const siblingOf = DEMO_SPOT_SIBLING[raw.id] && byId.get(DEMO_SPOT_SIBLING[raw.id]);
    if (siblingOf && schedule && requested.has('QUICK_QUOTES_SPOT')) {
      const sibling = rebaseDemoRecord(siblingOf, shift);
      push(
        withRouting(
          {
            ...base,
            id: `${raw.id}-QQS`,
            carrierOfferRequestReference: sibling.carrierOfferRequestReference
              ? `${sibling.carrierOfferRequestReference}-A`
              : undefined,
            productType: 'QUICK_QUOTES_SPOT',
            productLabel: 'Quick Quotes Spot',
            equipmentRates: sibling.equipmentRates,
            offerValidTo: sibling.offerValidTo,
          },
          schedule,
        ),
      );
    }
    const refusal = DEMO_SPOT_REFUSALS[raw.scheduleId];
    if (refusal && schedule && offer.legs?.length && requested.has('QUICK_QUOTES_SPOT'))
      availability.push(availabilityOf(offer, 'QUICK_QUOTES_SPOT', request, refusal));
  }
  return { offers: out, availability };
}

/** Seeded synthetic RFQs (canonical TEST seed and browser seed variants). */
const SEEDED_RFQ_ORIGIN = /^(smart-requests|gfl-browser-v1:[a-f0-9]{64}):rfq:/;
const RFQ_DATE_KEYS = ['cargoReadyDate', 'etdFrom', 'etdTo', 'latestEta'] as const;

/**
 * A seeded TEST RFQ that no staff member has saved yet follows the same demo
 * timeline as the MOCK schedules and offers. This is a read view only: the row
 * and its original email text are never rewritten. Once staff save the RFQ,
 * their values are the record and are shown as stored.
 */
export function isUntouchedSeededRequest(row: {
  fixture_origin?: string | null;
  updated_by?: string | null;
  data_kind?: string;
}): boolean {
  return row.data_kind === 'TEST' && !row.updated_by && SEEDED_RFQ_ORIGIN.test(row.fixture_origin || '');
}

/** RFQ extracted dates on the demo timeline (only real YYYY-MM-DD values move). */
export function demoTimelineExtracted<T extends object>(
  extracted: T,
  now: number = Date.now(),
): { extracted: T; shiftDays: number } {
  const shiftDays = demoShiftDaysFor(now);
  const moved = { ...extracted } as Record<string, unknown>;
  for (const key of RFQ_DATE_KEYS) {
    const v = moved[key];
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) moved[key] = shiftDateText(v, shiftDays);
  }
  return { extracted: moved as T, shiftDays };
}
