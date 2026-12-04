/** Track & Trace domain: pure evidence normalization and shipment interpretation. */
import type { ScheduleOption, TransportLeg, CutOffMilestone } from './types.ts';
import { matchTrackingMovement } from './sourceMatching.ts';
import { parseUtcOffsetMinutes, wallClockMs } from './scheduleMonitoring.ts';

/** Server limit text for incomplete container coverage (presentation replaces it with the specific reason). */
export const TRACKING_COVERAGE_UNCERTAINTY =
  'Phạm vi container chưa đủ hoặc chưa biết tổng số; chưa xác nhận trạng thái/vị trí toàn lô.';

export type TrackingMode = 'MOCK' | 'LIVE';
export type TrackingReference = {
  carrierCode: 'HLCU';
  kind: 'BOOKING' | 'BL' | 'EQUIPMENT';
  value: string;
};
export type BookingEvidence =
  | 'PIC_ENTERED'
  | 'CARRIER_HAS_DATA'
  | 'CARRIER_CONFIRMED';
export interface TrackingEvent {
  carrierCode: string;
  sourceMode: TrackingMode;
  identity: string;
  contentHash: string;
  providerEventId?: string;
  milestoneKey: string;
  type: 'EQUIPMENT' | 'TRANSPORT' | 'SHIPMENT';
  code: string;
  classifier: 'ACT' | 'EST' | 'PLN';
  eventTime: string;
  offset: string;
  createdAt: string;
  receivedAt: string;
  location?: string;
  eventLocation?: Record<string, unknown>;
  transportCall?: Record<string, unknown>;
  facilityCode?: string;
  facilityType?: string;
  modeOfTransport?: string;
  vesselName?: string;
  vesselImo?: string;
  exportVoyage?: string;
  importVoyage?: string;
  equipment?: string;
  isoEquipmentCode?: string;
  emptyIndicator?: string;
  documentId?: string;
  documentType?: string;
  documentReferences: {
    documentReferenceType: string;
    documentReferenceValue: string;
  }[];
  references: unknown[];
  raw: Record<string, unknown>;
}
export function canonicalTrackingJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map(canonicalTrackingJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonicalTrackingJson((value as Record<string, unknown>)[k])}`,
      )
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export async function trackingHash(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalTrackingJson(value)),
  );
  return Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
}
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;
const object = (v: unknown): Record<string, any> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v : {};
export const trackingInstant = (s?: string) =>
  s &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
    s,
  ) &&
  Number.isFinite(Date.parse(s))
    ? Date.parse(s)
    : NaN;
export function plannedInstant(
  raw?: string,
  timezone?: string,
): string | undefined {
  if (Number.isFinite(trackingInstant(raw))) return raw;
  const offset = parseUtcOffsetMinutes(timezone);
  if (offset === undefined || !raw) return undefined;
  const at = wallClockMs(raw, offset);
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}
export async function normalizeTrackingEvents(
  input: unknown,
  sourceMode: TrackingMode,
  receivedAt: string,
  carrierCode = 'HLCU',
): Promise<TrackingEvent[]> {
  if (!Array.isArray(input) || !Number.isFinite(trackingInstant(receivedAt)))
    throw new Error('Dữ liệu theo dõi không hợp lệ.');
  return Promise.all(
    input.map(async (value) => {
      const r = object(value),
        t = object(r.transportCall),
        loc = object(r.eventLocation),
        vessel = object(t.vessel);
      if (
        !['EQUIPMENT', 'TRANSPORT', 'SHIPMENT'].includes(r.eventType) ||
        !['ACT', 'EST', 'PLN'].includes(r.eventClassifierCode) ||
        (r.eventType === 'SHIPMENT' &&
          (r.eventClassifierCode !== 'ACT' ||
            !str(r.documentID) ||
            !['BKG', 'TRD'].includes(r.documentTypeCode))) ||
        !Number.isFinite(trackingInstant(r.eventDateTime)) ||
        !Number.isFinite(trackingInstant(r.eventCreatedDateTime))
      )
        throw new Error(
          'Sự kiện hãng thiếu loại, phân loại hoặc thời gian có múi giờ.',
        );
      const code = str(
        r.equipmentEventTypeCode ||
          r.transportEventTypeCode ||
          r.shipmentEventTypeCode,
      );
      if (
        !code ||
        !(
          {
            EQUIPMENT: ['LOAD', 'DISC', 'GTIN', 'GTOT', 'STUF', 'STRP'],
            TRANSPORT: ['ARRI', 'DEPA'],
            SHIPMENT: ['ISSU', 'CONF'],
          }[r.eventType as 'EQUIPMENT' | 'TRANSPORT' | 'SHIPMENT'] || []
        ).includes(code)
      )
        throw new Error('Sự kiện hãng thiếu mã.');
      const hash = await trackingHash(r),
        providerEventId = str(r.eventID);
      const documentReferences = Array.isArray(r.documentReferences)
        ? r.documentReferences
            .filter(
              (d: any) =>
                str(d?.documentReferenceType) && str(d?.documentReferenceValue),
            )
            .map((d: any) => ({
              documentReferenceType: d.documentReferenceType,
              documentReferenceValue: d.documentReferenceValue,
            }))
        : [];
      const locationValue = str(
        loc.UNLocationCode || t.UNLocationCode || t.location?.UNLocationCode,
      );
      const location =
        locationValue && /^[A-Z]{2}[A-Z0-9]{3}$/.test(locationValue)
          ? locationValue
          : undefined;
      // Classifier/time/ID are deliberately absent: PLN, EST, ACT stack together.
      const milestoneKey = canonicalTrackingJson([
        carrierCode,
        r.eventType,
        code,
        location || '',
        r.equipmentReference || '',
        t.exportVoyageNumber || t.importVoyageNumber || '',
        r.documentTypeCode || '',
        r.documentID || '',
        documentReferences
          .map(
            (d: any) =>
              `${d.documentReferenceType}:${d.documentReferenceValue}`,
          )
          .sort(),
      ]);
      return {
        carrierCode,
        sourceMode,
        identity: `${carrierCode}:${providerEventId ? `id:${providerEventId}` : `hash:${hash}`}`,
        contentHash: hash,
        providerEventId,
        milestoneKey,
        type: r.eventType,
        code,
        classifier: r.eventClassifierCode,
        eventTime: r.eventDateTime,
        offset: r.eventDateTime.match(/(Z|[+-]\d{2}:\d{2})$/)![1],
        createdAt: r.eventCreatedDateTime,
        receivedAt,
        location,
        eventLocation: loc,
        transportCall: t,
        facilityCode: str(t.facilityCode),
        facilityType: str(t.facilityTypeCode),
        modeOfTransport: str(t.modeOfTransport),
        vesselName: str(vessel.vesselName),
        vesselImo: str(vessel.vesselIMONumber),
        exportVoyage: str(t.exportVoyageNumber),
        importVoyage: str(t.importVoyageNumber),
        equipment: str(r.equipmentReference),
        isoEquipmentCode: str(r.ISOEquipmentCode),
        emptyIndicator: str(r.emptyIndicatorCode),
        documentId: str(r.documentID),
        documentType: str(r.documentTypeCode),
        documentReferences,
        references: Array.isArray(r.references) ? r.references : [],
        raw: r,
      };
    }),
  );
}
/** Latest revision by carrier creation time; equal-time corrections use response order. */
export function mergeTrackingEvents(
  previous: TrackingEvent[],
  incoming: TrackingEvent[],
  full: boolean,
): TrackingEvent[] {
  const current = new Map<string, TrackingEvent>();
  for (const event of [...(full ? [] : previous), ...incoming]) {
    const old = current.get(event.identity);
    if (!old || Date.parse(event.createdAt) >= Date.parse(old.createdAt))
      current.set(event.identity, event);
  }
  return [...current.values()];
}
export function trackingMilestones(events: TrackingEvent[]) {
  const groups = new Map<string, TrackingEvent[]>();
  for (const e of events)
    groups.set(e.milestoneKey, [...(groups.get(e.milestoneKey) || []), e]);
  return [...groups].map(([key, observations]) => ({
    key,
    observations: observations.sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    ),
  }));
}
export function bookingEvidence(
  events: TrackingEvent[],
  reference?: TrackingReference,
): BookingEvidence {
  if (reference?.kind !== 'BOOKING') return 'PIC_ENTERED';
  const relevant = events.filter(
    (e) =>
      e.carrierCode === reference.carrierCode &&
      (e.documentReferences.some(
        (d) =>
          d.documentReferenceType === 'BKG' &&
          d.documentReferenceValue === reference.value,
      ) ||
        (e.documentType === 'BKG' && e.documentId === reference.value)),
  );
  if (
    relevant.some(
      (e) =>
        e.type === 'SHIPMENT' &&
        e.classifier === 'ACT' &&
        e.code === 'CONF' &&
        e.documentType === 'BKG',
    )
  )
    return 'CARRIER_CONFIRMED';
  return relevant.length ? 'CARRIER_HAS_DATA' : 'PIC_ENTERED';
}
const statusOrder = ['BOOKED', 'IN_TRANSIT', 'ARRIVED', 'DELIVERED'];
export interface EquipmentExpectation {
  count: number | undefined;
  source: 'ISSUED_QUOTE' | 'STAFF_INPUT' | 'UNKNOWN';
  staffCount: number | undefined;
  quoteCount: number | undefined;
  disagreement: boolean;
}
/** Issued evidence wins; a staff attestation never repairs or rewrites an issued snapshot. */
export function expectedEquipment(shipment: {
  quote_revision_id?: unknown;
  quote_snapshot?: { revision?: { issued_at?: unknown; calculation?: { quantity?: unknown } }; evidence?: { quantity?: unknown } } | null;
  expected_equipment_count?: unknown;
  expected_equipment_source?: unknown;
}): EquipmentExpectation {
  const staff = shipment.expected_equipment_count;
  const staffCount = shipment.expected_equipment_source === 'STAFF_INPUT' && typeof staff === 'number' && Number.isInteger(staff) && staff > 0 ? staff : undefined;
  const issued = Boolean(shipment.quote_revision_id && shipment.quote_snapshot?.revision?.issued_at);
  const raw = [shipment.quote_snapshot?.evidence?.quantity,shipment.quote_snapshot?.revision?.calculation?.quantity].filter(v => v !== undefined && v !== null);
  const values = raw.map(v => typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN);
  const quoteCount = issued && values.length && values.every(v => Number.isInteger(v) && v > 0 && v === values[0]) ? values[0] : undefined;
  return { count:issued ? quoteCount : staffCount, source:issued ? 'ISSUED_QUOTE' : staffCount ? 'STAFF_INPUT' : 'UNKNOWN',
    staffCount,quoteCount,disagreement:staffCount !== undefined && quoteCount !== undefined && staffCount !== quoteCount };
}

export function trackingEquipmentCoverage(
  references: TrackingReference[],
  expectedCount?: number,
  events: TrackingEvent[] = [],
) {
  const required = [
    ...new Map(
      references
        .filter((r) => r.kind === 'EQUIPMENT')
        .map((r) => [canonicalTrackingJson([r.carrierCode, r.value]), r]),
    ).values(),
  ];
  const expected =
    Number.isInteger(expectedCount) && expectedCount! > 0
      ? expectedCount!
      : null;
  const unattachedEquipment = [
    ...new Map(
      events
        .filter(
          (e) =>
            e.type === 'EQUIPMENT' &&
            Boolean(e.equipment) &&
            references.some((r) => r.carrierCode === e.carrierCode) &&
            !required.some(
              (r) => r.carrierCode === e.carrierCode && r.value === e.equipment,
            ),
        )
        .map((e) => [
          canonicalTrackingJson([e.carrierCode, e.equipment]),
          { carrierCode: e.carrierCode, equipment: e.equipment! },
        ]),
    ).values(),
  ];
  const complete =
    expected !== null &&
    required.length === expected &&
    unattachedEquipment.length === 0;
  return {
    expectedCount: expected,
    attachedCount: required.length,
    complete,
    reason: complete
      ? 'COMPLETE'
      : unattachedEquipment.length
        ? 'UNATTACHED_EQUIPMENT'
        : expected === null
          ? 'UNKNOWN_TOTAL'
          : required.length < expected
            ? 'MISSING_REFERENCES'
            : 'COUNT_MISMATCH',
    required,
    unattachedEquipment,
  };
}
export function trackingEquipmentStates(
  events: TrackingEvent[],
  references: TrackingReference[],
  pol: string,
  pod: string,
) {
  return trackingEquipmentCoverage(references).required.map((ref) => {
    const actual = attachedActualEquipment(events, [ref]);
    const latestTime = actual.length
      ? Math.max(...actual.map((e) => Date.parse(e.eventTime)))
      : undefined;
    const latest = actual.filter((e) => Date.parse(e.eventTime) === latestTime);
    const locations = new Set(latest.map((e) => e.location));
    const ambiguous =
      new Set(actual.map((e) => e.sourceMode)).size > 1 || locations.size > 1;
    const status = ambiguous
      ? 'NOT_YET_KNOWN'
      : actual.some(
            (e) =>
              e.code === 'GTOT' &&
              e.emptyIndicator === 'LADEN' &&
              e.location === pod,
          )
        ? 'DELIVERED'
        : actual.some((e) => e.code === 'DISC' && e.location === pod)
          ? 'ARRIVED'
          : actual.some((e) => e.code === 'LOAD' && e.location === pol)
            ? 'IN_TRANSIT'
            : 'NOT_YET_KNOWN';
    return {
      carrierCode: ref.carrierCode,
      equipment: ref.value,
      status,
      currentLocation:
        !ambiguous && latest.length ? latest[0].location || null : null,
      // The carrier's own wall clock + offset (same instant), never re-zoned to UTC.
      lastEventTime: latest.length ? latest[0].eventTime : null,
      ambiguous,
    };
  });
}
export function trackingStatus(
  events: TrackingEvent[],
  pol: string,
  pod: string,
  references: TrackingReference[] = [],
  expectedCount?: number,
): string {
  const coverage = trackingEquipmentCoverage(references, expectedCount, events);
  const states = trackingEquipmentStates(events, references, pol, pod);
  if (coverage.complete && states.every((e) => e.status === 'DELIVERED'))
    return 'DELIVERED';
  if (
    coverage.complete &&
    states.every((e) => ['ARRIVED', 'DELIVERED'].includes(e.status))
  )
    return 'ARRIVED';
  if (
    attachedActualEquipment(events, references).some(
      (e) =>
        e.code === 'LOAD' &&
        e.location === pol &&
        !states.find(
          (state) =>
            state.carrierCode === e.carrierCode &&
            state.equipment === e.equipment,
        )?.ambiguous,
    )
  )
    return 'IN_TRANSIT';
  return 'BOOKED';
}
export function forwardTrackingStatus(
  current: string,
  events: TrackingEvent[],
  pol: string,
  pod: string,
  references: TrackingReference[] = [],
  expectedCount?: number,
) {
  const derived = trackingStatus(events, pol, pod, references, expectedCount);
  return statusOrder.includes(current) &&
    statusOrder.indexOf(derived) > statusOrder.indexOf(current)
    ? derived
    : current;
}
export function changedActualEvidence(
  previous: TrackingEvent[],
  current: TrackingEvent[],
): boolean {
  return previous.some(
    (e) =>
      e.classifier === 'ACT' &&
      !current.some(
        (n) => n.identity === e.identity && n.contentHash === e.contentHash,
      ),
  );
}
export interface PlannedTrackingLeg {
  index: number;
  carrierCode: string;
  sourceMode: TrackingMode;
  vesselName?: string;
  vesselImo?: string;
  exportVoyage?: string;
  importVoyage?: string;
  service?: string;
  pol: string;
  pod: string;
  etd?: string;
  eta?: string;
}
export interface TrackingBaseline {
  source: string;
  recordedAt: string;
  legs: PlannedTrackingLeg[];
  cutoffs: { code: string; at: string; pol: string }[];
}
/** Only saved, structurally complete route evidence. No synthesized vessel/ports/dates. */
export function plannedTrackingBaseline(
  schedule: Partial<ScheduleOption> | null | undefined,
  source: string,
  recordedAt: string,
): TrackingBaseline | null {
  if (!schedule?.carrierCode || !schedule.sourceMode || !schedule.legs?.length)
    return null;
  const legs = schedule.legs
    .filter((l) => !l.modeOfTransport || l.modeOfTransport === 'VESSEL')
    .map((l: TransportLeg, index) => ({
      index,
      carrierCode: schedule.carrierCode!,
      sourceMode: schedule.sourceMode!,
      vesselName: l.vesselName,
      vesselImo: l.imoNumber,
      exportVoyage: l.voyageNumber,
      importVoyage: l.importVoyageNumber,
      service: l.carrierServiceCode,
      pol: l.polCode,
      pod: l.podCode,
      etd: plannedInstant(l.etd, l.etdTimezone),
      eta: plannedInstant(l.eta, l.etaTimezone),
    }));
  if (!legs.length || legs.some((l) => !l.pol || !l.pod)) return null;
  const cutoffs = (schedule.cutOffs || [])
    .filter(
      (c: CutOffMilestone) =>
        ['FCL', 'FCO'].includes(c.code) || c.dcsaCode === 'FCO',
    )
    .flatMap((c) => {
      const at = plannedInstant(c.timestamp, c.timezone);
      return at ? [{ code: c.code, at, pol: legs[0].pol }] : [];
    });
  return { source, recordedAt, legs, cutoffs };
}
export interface TrackingMovement {
  carrierCode: string;
  sourceMode: TrackingMode;
  pol: string;
  pod: string;
  vesselName?: string;
  vesselImo?: string;
  exportVoyage?: string;
  etd?: string;
  eta?: string;
  departure: TrackingEvent;
  arrival: TrackingEvent;
}
/** No pairing by name alone: arrival needs the same real vessel and its export/import voyage. */
export function trackingMovements(events: TrackingEvent[]): TrackingMovement[] {
  const departures = events.filter(
    (e) =>
      e.modeOfTransport === 'VESSEL' &&
      ['DEPA', 'LOAD'].includes(e.code) &&
      e.exportVoyage,
  );
  const arrivals = events.filter(
    (e) =>
      e.modeOfTransport === 'VESSEL' &&
      ['ARRI', 'DISC'].includes(e.code) &&
      e.importVoyage,
  );
  const result: TrackingMovement[] = [];
  for (const d of departures)
    for (const a of arrivals) {
      if (
        a.sourceMode !== d.sourceMode ||
        a.carrierCode !== d.carrierCode ||
        a.importVoyage !== d.exportVoyage ||
        !d.location ||
        !a.location ||
        d.location === a.location ||
        Date.parse(a.eventTime) < Date.parse(d.eventTime)
      )
        continue;
      const sameVessel =
        d.vesselImo && a.vesselImo
          ? d.vesselImo === a.vesselImo
          : d.vesselName && d.vesselName === a.vesselName;
      if (!sameVessel) continue;
      const m = {
        carrierCode: d.carrierCode,
        sourceMode: d.sourceMode,
        pol: d.location,
        pod: a.location,
        vesselName: d.vesselName,
        vesselImo: d.vesselImo,
        exportVoyage: d.exportVoyage,
        etd: d.eventTime,
        eta: a.eventTime,
        departure: d,
        arrival: a,
      };
      // Equipment/transport events and classifier versions can describe one movement.
      if (!matchTrackingMovement(m, m).matched) continue;
      const old = result.find(
        (x) =>
          x.pol === m.pol &&
          x.pod === m.pod &&
          x.vesselImo === m.vesselImo &&
          x.vesselName === m.vesselName &&
          x.exportVoyage === m.exportVoyage &&
          Math.abs(Date.parse(x.etd!) - Date.parse(m.etd!)) <= 48 * 3600000 &&
          Math.abs(Date.parse(x.eta!) - Date.parse(m.eta!)) <= 48 * 3600000 &&
          x.carrierCode === m.carrierCode &&
          x.sourceMode === m.sourceMode,
      );
      const rank = { ACT: 3, EST: 2, PLN: 1 };
      if (!old) result.push(m);
      else {
        if (
          rank[d.classifier] > rank[old.departure.classifier] ||
          (rank[d.classifier] === rank[old.departure.classifier] &&
            ((d.code === 'DEPA' && old.departure.code !== 'DEPA') ||
              (d.code === old.departure.code &&
                Date.parse(d.createdAt) > Date.parse(old.departure.createdAt))))
        ) {
          old.departure = d;
          old.etd = d.eventTime;
        }
        if (
          rank[a.classifier] > rank[old.arrival.classifier] ||
          (rank[a.classifier] === rank[old.arrival.classifier] &&
            ((a.code === 'ARRI' && old.arrival.code !== 'ARRI') ||
              (a.code === old.arrival.code &&
                Date.parse(a.createdAt) > Date.parse(old.arrival.createdAt))))
        ) {
          old.arrival = a;
          old.eta = a.eventTime;
        }
      }
    }
  return result;
}
export interface TrackingScheduleEstimate {
  legIndex: number;
  eta: string;
  observedAt: string;
  movement: TrackingMovement;
}
export interface TrackingEta {
  at: string;
  source: 'TNT_ACT' | 'TNT_EST' | 'SCHEDULES_EST' | 'TNT_PLN' | 'BASELINE';
  observedAt: string;
  deltaHours?: number;
}
export function bestTrackingEta(
  leg: PlannedTrackingLeg,
  movement: TrackingMovement | undefined,
  estimate: TrackingScheduleEstimate | undefined,
  baselineObservedAt: string,
): TrackingEta | null {
  const e = movement?.arrival;
  let result: TrackingEta | null = null;
  if (e && ['ACT', 'EST'].includes(e.classifier))
    result = {
      at: e.eventTime,
      source: e.classifier === 'ACT' ? 'TNT_ACT' : 'TNT_EST',
      observedAt: e.receivedAt,
    };
  else if (
    estimate &&
    estimate.legIndex === leg.index &&
    matchTrackingMovement(estimate.movement, movement || leg).matched &&
    Number.isFinite(trackingInstant(estimate.eta))
  )
    result = {
      at: estimate.eta,
      source: 'SCHEDULES_EST',
      observedAt: estimate.observedAt,
    };
  else if (e)
    result = { at: e.eventTime, source: 'TNT_PLN', observedAt: e.receivedAt };
  else if (leg.eta)
    result = {
      at: leg.eta,
      source: 'BASELINE',
      observedAt: baselineObservedAt,
    };
  if (result && leg.eta)
    result.deltaHours = (Date.parse(result.at) - Date.parse(leg.eta)) / 3600000;
  return result;
}
export function compareItinerary(
  baseline: TrackingBaseline | null,
  events: TrackingEvent[],
  estimates: TrackingScheduleEstimate[] = [],
) {
  if (!baseline) return [];
  const movements = trackingMovements(events);
  return baseline.legs.map((leg) => {
    // Candidate association uses all invariant identity fields; a single changed
    // field is reported only when all the other evidence still identifies one leg.
    const changedTransfer = (m: TrackingMovement) =>
      ((leg.index > 0 && leg.pol !== m.pol && leg.pod === m.pod) ||
        (leg.index < baseline.legs.length - 1 &&
          leg.pod !== m.pod &&
          leg.pol === m.pol)) &&
      matchTrackingMovement(leg, m, 'ports').matched;
    const candidates = movements.filter(
      (m) =>
        matchTrackingMovement(leg, m).matched ||
        matchTrackingMovement(leg, m, 'vessel').matched ||
        matchTrackingMovement(leg, m, 'voyage').matched ||
        changedTransfer(m),
    );
    if (candidates.length !== 1)
      return {
        legIndex: leg.index,
        status: 'NOT_YET_KNOWN',
        eta: bestTrackingEta(leg, undefined, undefined, baseline.recordedAt),
        exceptions: [] as string[],
      };
    const m = candidates[0],
      exceptions: string[] = [];
    if (!matchTrackingMovement(leg, m).matched) {
      if (
        matchTrackingMovement(leg, m, 'vessel').matched &&
        leg.vesselImo &&
        m.vesselImo &&
        leg.vesselImo !== m.vesselImo
      )
        exceptions.push('VESSEL_CHANGED');
      if (
        matchTrackingMovement(leg, m, 'voyage').matched &&
        leg.exportVoyage !== m.exportVoyage &&
        m.departure.classifier === 'ACT'
      )
        exceptions.push('ROLLED_OVER');
      if (changedTransfer(m)) exceptions.push('TRANSSHIPMENT_PORT_CHANGED');
    }
    const eta = bestTrackingEta(
        leg,
        m,
        estimates.find((x) => x.legIndex === leg.index),
        baseline.recordedAt,
      ),
      delta = eta?.deltaHours;
    return {
      legIndex: leg.index,
      status:
        exceptions[0] ||
        (delta === undefined
          ? 'NOT_YET_KNOWN'
          : delta > 0
            ? 'DELAYED'
            : delta < 0
              ? 'EARLIER'
              : 'ON_TIME'),
      eta,
      exceptions,
    };
  });
}
export function evaluateTrackingCutoffs(
  baseline: TrackingBaseline | null,
  events: TrackingEvent[],
  now: string,
  references: TrackingReference[] = [],
  expectedCount?: number,
) {
  const scoped = events.filter(
    (e) =>
      e.sourceMode === baseline?.legs[0]?.sourceMode &&
      e.carrierCode === baseline?.legs[0]?.carrierCode,
  );
  const coverage = trackingEquipmentCoverage(references, expectedCount, scoped);
  return (baseline?.cutoffs || []).map((c) => {
    const satisfied: TrackingReference[] = [],
      late: TrackingReference[] = [],
      missing: TrackingReference[] = [];
    for (const ref of coverage.required) {
      const gateIns = attachedActualEquipment(events, [ref]).filter(
        (e) =>
          e.sourceMode === baseline?.legs[0]?.sourceMode &&
          e.carrierCode === baseline?.legs[0]?.carrierCode &&
          e.code === 'GTIN' &&
          e.emptyIndicator === 'LADEN' &&
          e.location === c.pol,
      );
      if (gateIns.some((e) => Date.parse(e.eventTime) <= Date.parse(c.at)))
        satisfied.push(ref);
      else if (gateIns.length) late.push(ref);
      else missing.push(ref);
    }
    const pastDue = Date.parse(now) > Date.parse(c.at);
    const status = !coverage.complete
      ? 'UNKNOWN'
      : satisfied.length === coverage.required.length
        ? 'SATISFIED'
        : late.length
          ? 'MISSED'
          : pastDue
            ? 'UNKNOWN'
            : 'PENDING';
    return {
      ...c,
      status,
      pastDue,
      coverage,
      satisfiedEquipment: satisfied,
      lateEquipment: late,
      missingEquipment: missing,
    };
  });
}
/**
 * Cutoff exceptions are the only situation exceptions that appear with the passage of
 * time alone (CUTOFF_UNVERIFIED once a PENDING/UNKNOWN cutoff is past due; MISSED comes
 * from events). This is the earliest instant that can happen for stored evidence, so a
 * stored attention fact can be exact without a clock-driven write. Null when none.
 */
export function trackingAttentionInstant(
  cutoffs: { at: string; status: string; pastDue: boolean }[],
): string | null {
  const due = cutoffs
    .filter((c) => !c.pastDue && (c.status === 'UNKNOWN' || c.status === 'PENDING'))
    .map((c) => Date.parse(c.at))
    .filter(Number.isFinite);
  return due.length ? new Date(Math.min(...due)).toISOString() : null;
}
export interface ShipmentSituation {
  sourceMode: TrackingMode;
  currentLocation: string | null;
  equipmentCoverage: ReturnType<typeof trackingEquipmentCoverage>;
  equipmentExpectation?: EquipmentExpectation;
  equipmentStates: ReturnType<typeof trackingEquipmentStates>;
  cutoffs: ReturnType<typeof evaluateTrackingCutoffs>;
  uncertainty: string[];
  statusEvidence: {
    storedStatus: string | null;
    supportedStage: string | null;
    fullySupported: boolean;
    requiresReview: boolean;
  };
  currentLeg: number | null;
  /** Earliest future non-ACT event (B4a rule), with its own source and scope. */
  nextMilestone: {
    code: string;
    location?: string;
    at: string;
    classifier: TrackingEvent['classifier'];
    type: TrackingEvent['type'];
    equipment?: string;
    vesselName?: string;
    emptyIndicator?: string;
    facilityType?: string;
    /** false = a container the carrier reports but staff have not attached. */
    attached: boolean;
  } | null;
  /**
   * Only without a verified plan: carrier PLN/EST events at the shipment POD,
   * each attributed to its own vessel or attached container. Evidence rows,
   * never a shipment-wide ETA; empty when the carrier's own events disagree.
   */
  destinationEvents: DestinationEvent[];
  bestEta: TrackingEta | null;
  legs: ReturnType<typeof compareItinerary>;
  exceptions: string[];
  evidenceLevel: BookingEvidence;
  freshness: {
    tracking: string | null;
    schedules: string | null;
    baseline: string | null;
  };
}
export interface DestinationEvent {
  code: string;
  classifier: 'EST' | 'PLN';
  at: string;
  location: string;
  scope: 'VESSEL' | 'CONTAINER';
  equipment?: string;
  vesselName?: string;
  voyage?: string;
  emptyIndicator?: string;
  facilityType?: string;
  createdAt: string;
}
/** PLN/EST arrival-side events at POD not superseded by an ACT of the same milestone. */
function destinationEvents(
  events: TrackingEvent[],
  references: TrackingReference[],
  pod: string,
): DestinationEvent[] {
  if (!pod) return [];
  const attached = new Set(
    references.filter((r) => r.kind === 'EQUIPMENT').map((r) => `${r.carrierCode}:${r.value}`),
  );
  const candidates = events.filter(
    (e) =>
      e.location === pod &&
      (e.classifier === 'EST' || e.classifier === 'PLN') &&
      !events.some((a) => a.classifier === 'ACT' && a.milestoneKey === e.milestoneKey) &&
      ((e.type === 'TRANSPORT' && e.code === 'ARRI') ||
        (e.type === 'EQUIPMENT' &&
          ['DISC', 'GTOT'].includes(e.code) &&
          attached.has(`${e.carrierCode}:${e.equipment}`))),
  );
  // One milestone → its strongest classifier (EST over PLN), latest carrier revision.
  // Two events of the same milestone and classifier that disagree → no claim at all.
  const byMilestone = new Map<string, TrackingEvent[]>();
  for (const e of candidates)
    byMilestone.set(e.milestoneKey, [...(byMilestone.get(e.milestoneKey) || []), e]);
  const rows: DestinationEvent[] = [];
  for (const list of byMilestone.values()) {
    const classifier = list.some((e) => e.classifier === 'EST') ? 'EST' : 'PLN';
    const same = list.filter((e) => e.classifier === classifier);
    const latest = Math.max(...same.map((e) => Date.parse(e.createdAt)));
    const current = same.filter((e) => Date.parse(e.createdAt) === latest);
    if (new Set(current.map((e) => e.eventTime)).size > 1) return [];
    const e = current[0];
    rows.push({
      code: e.code,
      classifier,
      at: e.eventTime,
      location: pod,
      scope: e.type === 'TRANSPORT' ? 'VESSEL' : 'CONTAINER',
      equipment: e.type === 'EQUIPMENT' ? e.equipment : undefined,
      vesselName: e.vesselName,
      voyage: e.importVoyage || e.exportVoyage,
      emptyIndicator: e.emptyIndicator,
      facilityType: e.facilityType,
      createdAt: e.createdAt,
    });
  }
  // Arrivals of more than one vessel/voyage at POD contradict each other.
  const vessels = new Set(
    rows.filter((r) => r.scope === 'VESSEL').map((r) => `${r.vesselName}|${r.voyage}`),
  );
  if (vessels.size > 1) return [];
  return rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
export function shipmentSituation(
  baseline: TrackingBaseline | null,
  events: TrackingEvent[],
  reference: TrackingReference | TrackingReference[] | undefined,
  sourceMode: TrackingMode,
  observedAt: string | null,
  now: string,
  estimates: TrackingScheduleEstimate[] = [],
  scope?: {
    expectedCount?: number;
    equipmentExpectation?: EquipmentExpectation;
    pol?: string;
    pod?: string;
    storedStatus?: string;
  },
): ShipmentSituation {
  const scoped = events.filter(
    (e) => e.sourceMode === sourceMode && e.carrierCode === 'HLCU',
  );
  const refs = Array.isArray(reference)
    ? reference
    : reference
      ? [reference]
      : [];
  const equipmentCoverage = trackingEquipmentCoverage(
    refs,
    scope?.expectedCount,
    scoped,
  );
  const equipmentStates = trackingEquipmentStates(
    scoped,
    refs,
    scope?.pol || baseline?.legs[0]?.pol || '',
    scope?.pod || baseline?.legs.at(-1)?.pod || '',
  );
  const locations = new Set(equipmentStates.map((e) => e.currentLocation));
  const currentLocation =
    equipmentCoverage.complete &&
    equipmentStates.every((e) => Boolean(e.currentLocation) && !e.ambiguous) &&
    locations.size === 1
      ? equipmentStates[0].currentLocation
      : null;
  const cutoffs = evaluateTrackingCutoffs(
    baseline,
    scoped,
    now,
    refs,
    scope?.expectedCount,
  );
  const uncertainty = [
    ...(!equipmentCoverage.complete
      ? [
          TRACKING_COVERAGE_UNCERTAINTY,
        ]
      : []),
    ...(equipmentStates.some((e) => !e.currentLocation) || locations.size > 1
      ? ['Các container có vị trí ACT khác nhau hoặc còn thiếu vị trí.']
      : []),
  ];
  const supported = trackingStatus(
    scoped,
    scope?.pol || baseline?.legs[0]?.pol || '',
    scope?.pod || baseline?.legs.at(-1)?.pod || '',
    refs,
    scope?.expectedCount,
  );
  const fullySupported = Boolean(
    scope?.storedStatus &&
    statusOrder.includes(scope.storedStatus) &&
    statusOrder.indexOf(supported) >= statusOrder.indexOf(scope.storedStatus),
  );
  const requiresReview = Boolean(
    scope?.storedStatus &&
    ['ARRIVED', 'DELIVERED'].includes(scope.storedStatus) &&
    !fullySupported,
  );
  const statusEvidence = {
    storedStatus: scope?.storedStatus || null,
    supportedStage: supported === 'BOOKED' ? null : supported,
    fullySupported,
    requiresReview,
  };
  if (requiresReview)
    uncertainty.push(
      'Trạng thái đã lưu chưa có đủ bằng chứng T&T cho toàn lô; giữ lịch sử và cần PIC kiểm tra.',
    );
  const actualEquipment = attachedActualEquipment(scoped, refs);
  const corroborated = new Set(
    trackingTransportCorroboration(scoped, refs)
      .filter((c) => c.equipment.length)
      .map((c) => c.identity),
  );
  const shipmentEvents = scoped.filter((e) => {
    if (e.classifier !== 'ACT') return true;
    if (!actualEquipment.includes(e) && !corroborated.has(e.identity))
      return false;
    // One container's arrival is not a shipment-wide actual ETA either.
    if (['ARRI', 'DISC', 'GTOT'].includes(e.code))
      return (
        equipmentCoverage.complete &&
        equipmentCoverage.required.every((ref) =>
          actualEquipment.some(
            (a) =>
              a.carrierCode === ref.carrierCode &&
              a.equipment === ref.value &&
              a.location === e.location &&
              ['DISC', 'LOAD', 'GTOT'].includes(a.code),
          ),
        )
      );
    return true;
  });
  const legs = compareItinerary(baseline, shipmentEvents, estimates),
    actual = actualEquipment
      .filter((e) => e.location)
      .sort((a, b) => Date.parse(b.eventTime) - Date.parse(a.eventTime));
  const upcoming = scoped
    .filter(
      (e) =>
        e.classifier !== 'ACT' &&
        !scoped.some(
          (a) => a.classifier === 'ACT' && a.milestoneKey === e.milestoneKey,
        ) &&
        Date.parse(e.eventTime) >= Date.parse(now),
    )
    .sort((a, b) => Date.parse(a.eventTime) - Date.parse(b.eventTime));
  const etaLeg =
    legs.find((l) => l.eta && Date.parse(l.eta.at) >= Date.parse(now)) ||
    legs.at(-1);
  return {
    sourceMode,
    currentLocation,
    equipmentCoverage,
    equipmentExpectation: scope?.equipmentExpectation,
    equipmentStates,
    cutoffs,
    uncertainty,
    statusEvidence,
    currentLeg: (() => {
      if (
        !currentLocation ||
        equipmentStates.some((e) => e.status === 'NOT_YET_KNOWN')
      )
        return null;
      const actualMovements = trackingMovements(shipmentEvents).filter(
        (m) =>
          m.departure.classifier === 'ACT' &&
          (m.pol === currentLocation || m.pod === currentLocation),
      );
      const candidates = (baseline?.legs || []).filter((l) =>
        actualMovements.some((m) => matchTrackingMovement(l, m).matched),
      );
      return candidates.length === 1 ? candidates[0].index : null;
    })(),
    nextMilestone: upcoming[0]
      ? {
          code: upcoming[0].code,
          location: upcoming[0].location,
          at: upcoming[0].eventTime,
          classifier: upcoming[0].classifier,
          type: upcoming[0].type,
          equipment: upcoming[0].equipment,
          vesselName: upcoming[0].vesselName,
          emptyIndicator: upcoming[0].emptyIndicator,
          facilityType: upcoming[0].facilityType,
          attached:
            upcoming[0].type !== 'EQUIPMENT' ||
            refs.some(
              (r) =>
                r.kind === 'EQUIPMENT' &&
                r.carrierCode === upcoming[0].carrierCode &&
                r.value === upcoming[0].equipment,
            ),
        }
      : null,
    // With a verified plan the B4a leg ETAs are the authority; carrier POD
    // rows are offered (to every consumer) only when there is no plan.
    destinationEvents: baseline?.legs.length
      ? []
      : destinationEvents(scoped, refs, scope?.pod || ''),
    bestEta: etaLeg?.eta || null,
    legs,
    exceptions: [
      ...new Set([
        ...(scope?.equipmentExpectation?.disagreement ? [`EXPECTED_EQUIPMENT_COUNT_MISMATCH:${scope.equipmentExpectation.staffCount}:${scope.equipmentExpectation.quoteCount}`] : []),
        ...legs.flatMap((l) => [
          ...l.exceptions,
          ...(l.status === 'DELAYED' ? [`DELAYED:LEG_${l.legIndex + 1}`] : []),
        ]),
        ...cutoffs
          .filter((c) => c.status === 'MISSED')
          .map((c) => `MISSED_CUTOFF:${c.code}`),
        ...cutoffs
          .filter((c) => c.status === 'UNKNOWN' && c.pastDue)
          .map((c) => `CUTOFF_UNVERIFIED:${c.code}`),
      ]),
    ],
    evidenceLevel: (() => {
      // A container/B/L response can carry booking evidence too, but only for
      // one explicitly attached booking reference, never an inferred booking.
      const refs = Array.isArray(reference)
        ? reference
        : reference
          ? [reference]
          : [];
      const matches = refs.filter(
        (r) =>
          r.kind === 'BOOKING' && bookingEvidence(scoped, r) !== 'PIC_ENTERED',
      );
      return matches.length === 1
        ? bookingEvidence(scoped, matches[0])
        : 'PIC_ENTERED';
    })(),
    freshness: {
      tracking: observedAt,
      schedules:
        estimates
          .map((e) => e.observedAt)
          .sort()
          .at(-1) || null,
      baseline: baseline?.recordedAt || null,
    },
  };
}

export type TrackingRefreshOutcome =
  | 'COMPLETE'
  | 'NO_NEW_DATA'
  | 'PARTIAL'
  | 'FAILED';
export interface TrackingReferenceEvidence {
  reference: TrackingReference;
  events: TrackingEvent[];
  observedAt: string | null;
  attemptedAt: string;
  outcome: TrackingRefreshOutcome;
  message?: string;
  estimates: TrackingScheduleEstimate[];
}
/** Join only a connected carrier-document cohort. Equipment numbers alone are
 * not cross-reference identity: the same box can serve unrelated bookings. */
export function aggregateTrackingReferences(
  snapshots: TrackingReferenceEvidence[],
  mode: TrackingMode,
) {
  const populated = snapshots.filter((s) => s.events.length > 0);
  const tokens = populated.map(
    (s) =>
      new Set([
        ...(s.reference.kind === 'BOOKING'
          ? [`BKG:${s.reference.value}`]
          : s.reference.kind === 'BL'
            ? [`TRD:${s.reference.value}`]
            : []),
        ...s.events.flatMap((e) =>
          e.documentReferences
            .filter((d) => ['BKG', 'TRD'].includes(d.documentReferenceType))
            .map(
              (d) => `${d.documentReferenceType}:${d.documentReferenceValue}`,
            ),
        ),
      ]),
  );
  let ambiguous = populated.some((s) =>
    s.events.some(
      (e) => e.sourceMode !== mode || e.carrierCode !== s.reference.carrierCode,
    ),
  );
  const bookings = new Set(
    tokens.flatMap((t) => [...t].filter((v) => v.startsWith('BKG:'))),
  );
  if (bookings.size > 1) ambiguous = true;
  const reached = new Set<number>(populated.length ? [0] : []);
  for (let pass = 0; pass < populated.length; pass++)
    for (let i = 0; i < populated.length; i++)
      if (
        !reached.has(i) &&
        [...reached].some((j) => [...tokens[i]].some((t) => tokens[j].has(t)))
      )
        reached.add(i);
  if (reached.size !== populated.length) ambiguous = true;
  const selected = new Map<string, TrackingEvent>();
  const provenance = new Map<
    string,
    { reference: TrackingReference; observedAt: string | null }[]
  >();
  for (const snapshot of populated)
    for (const event of snapshot.events) {
      const key = `${event.identity}:${event.contentHash}`;
      provenance.set(key, [
        ...(provenance.get(key) || []),
        { reference: snapshot.reference, observedAt: snapshot.observedAt },
      ]);
      const old = selected.get(event.identity);
      if (
        old &&
        old.contentHash !== event.contentHash &&
        Date.parse(old.createdAt) === Date.parse(event.createdAt)
      )
        ambiguous = true;
      if (
        !old ||
        Date.parse(event.createdAt) > Date.parse(old.createdAt) ||
        (event.contentHash === old.contentHash &&
          Date.parse(event.receivedAt) > Date.parse(old.receivedAt))
      )
        selected.set(event.identity, event);
    }
  // Distinct IDs that disagree about the same classifier/milestone across
  // references are not silently interpreted as a correction or array ordering.
  const milestones = new Map<
    string,
    { meaning: string; references: Set<string> }
  >();
  for (const snapshot of populated)
    for (const event of snapshot.events) {
      if (selected.get(event.identity)?.contentHash !== event.contentHash)
        continue;
      const key = event.milestoneKey + ':' + event.classifier;
      const meaning = canonicalTrackingJson([
        event.eventTime,
        event.vesselImo,
        event.exportVoyage,
        event.importVoyage,
      ]);
      const reference = canonicalTrackingJson(snapshot.reference),
        old = milestones.get(key);
      if (old && old.meaning !== meaning && !old.references.has(reference))
        ambiguous = true;
      if (!old)
        milestones.set(key, { meaning, references: new Set([reference]) });
      else old.references.add(reference);
    }
  const events = ambiguous ? [] : [...selected.values()];
  const evidence = events.map((e) => ({
    identity: e.identity,
    contentHash: e.contentHash,
    origins: provenance.get(`${e.identity}:${e.contentHash}`) || [],
  }));
  const observedAt =
    evidence
      .flatMap((e) =>
        e.origins
          .map((o) => o.observedAt)
          .filter((at): at is string => Boolean(at)),
      )
      .sort((a, b) => Date.parse(a) - Date.parse(b))
      .at(-1) || null;
  const estimates = ambiguous
    ? []
    : snapshots
        .flatMap((s) => s.estimates)
        .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  return { events, evidence, observedAt, estimates, ambiguous };
}

/** Status/location evidence requires an explicitly attached carrier/container. */
export function attachedActualEquipment(
  events: TrackingEvent[],
  references: TrackingReference[],
) {
  return events.filter(
    (e) =>
      e.type === 'EQUIPMENT' &&
      e.classifier === 'ACT' &&
      Boolean(e.equipment) &&
      references.some(
        (r) =>
          r.kind === 'EQUIPMENT' &&
          r.carrierCode === e.carrierCode &&
          r.value === e.equipment,
      ),
  );
}
/** Vessel movements may corroborate, never substitute for an equipment event.
 * The most recent ACT LOAD must be on that exact IMO/export voyage; an older
 * LOAD on a voyage the container has since left cannot corroborate arrival. */
export function trackingTransportCorroboration(
  events: TrackingEvent[],
  references: TrackingReference[],
) {
  const actual = attachedActualEquipment(events, references);
  const loads = actual.filter((e) => e.code === 'LOAD');
  return events
    .filter((e) => e.type === 'TRANSPORT' && e.classifier === 'ACT')
    .map((event) => {
      const voyage =
        event.code === 'DEPA' ? event.exportVoyage : event.importVoyage;
      const latest = new Map<string, TrackingEvent[]>();
      for (const load of loads.filter(
        (l) =>
          l.sourceMode === event.sourceMode &&
          l.carrierCode === event.carrierCode &&
          Date.parse(l.eventTime) <= Date.parse(event.eventTime),
      )) {
        const old = latest.get(load.equipment!);
        if (!old || Date.parse(old[0].eventTime) < Date.parse(load.eventTime))
          latest.set(load.equipment!, [load]);
        else if (Date.parse(old[0].eventTime) === Date.parse(load.eventTime))
          old.push(load);
      }
      const equipment = [...latest.values()]
        .filter(
          (group) =>
            new Set(
              group.map((l) =>
                canonicalTrackingJson([
                  l.vesselImo,
                  l.exportVoyage,
                  l.location,
                ]),
              ),
            ).size === 1,
        )
        .map((group) => group[0])
        .filter(
          (l) =>
            /^\d{7}$/.test(l.vesselImo || '') &&
            !['0000000', '9999999'].includes(l.vesselImo!) &&
            l.vesselImo === event.vesselImo &&
            Boolean(voyage) &&
            !actual.some(
              (exit) =>
                exit.equipment === l.equipment &&
                exit.carrierCode === l.carrierCode &&
                exit.sourceMode === l.sourceMode &&
                ['DISC', 'GTOT'].includes(exit.code) &&
                Date.parse(exit.eventTime) >= Date.parse(l.eventTime) &&
                Date.parse(exit.eventTime) <= Date.parse(event.eventTime),
            ) &&
            l.exportVoyage === voyage &&
            (event.code !== 'DEPA' || l.location === event.location),
        )
        .map((l) => l.equipment!);
      return { identity: event.identity, equipment };
    });
}
