/**
 * Read-only presentation of the server-authoritative Track & Trace situation
 * (shared/tracking.ts → backend/tracking.ts). One vocabulary for shipment
 * details, list cards, Monitoring and Copilot; never a source of tracking rules:
 * nothing here infers events, locations or carrier confirmation.
 */
import {
  TRACKING_COVERAGE_UNCERTAINTY,
  type DestinationEvent,
  type ShipmentSituation,
  type TrackingBaseline,
  type TrackingEta,
  type TrackingEvent,
  type TrackingReference,
} from './tracking.ts';

export type TrackingTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** Tracking observations older than this are shown as stale. */
export const TRACKING_STALE_HOURS = 24;

const EVENT_LABELS: Record<string, string> = {
  STUF: 'Đóng hàng vào container',
  STRP: 'Rút hàng khỏi container',
  LOAD: 'Xếp lên tàu',
  DISC: 'Dỡ khỏi tàu',
  DEPA: 'Tàu rời cảng',
  ARRI: 'Tàu đến cảng',
  ISSU: 'Hãng phát hành chứng từ',
  CONF: 'Hãng xác nhận booking',
};
/** DCSA facilityTypeCode → plain words (T&T v2.3.3 enum); unknown codes stay visible. */
const FACILITY_TYPES: Record<string, string> = {
  POTE: 'cảng',
  DEPO: 'depot',
  OFFD: 'bãi ngoài cảng',
  COYA: 'bãi ngoài cảng',
  INTE: 'cảng cạn',
  COFS: 'kho CFS',
  BOCR: 'cửa khẩu',
};
export const trackingFacilityTypeLabel = (type?: string) =>
  type ? FACILITY_TYPES[type] || type : undefined;
const EMPTY_LABELS: Record<string, string> = { EMPTY: 'rỗng', LADEN: 'có hàng' };
export const trackingEmptyLabel = (indicator?: string) =>
  indicator ? EMPTY_LABELS[indicator] || indicator : undefined;
/**
 * Factual label from the carrier's own fields: event code + EMPTY/LADEN + facility
 * type ("Container rỗng ra khỏi depot"). It never names a business action
 * (pickup, return, delivery) the carrier did not state.
 */
export function trackingEventLabel(
  code: string,
  emptyIndicator?: string,
  facilityType?: string,
): string {
  const load = trackingEmptyLabel(emptyIndicator);
  if (code === 'GTOT' || code === 'GTIN') {
    const where = trackingFacilityTypeLabel(facilityType) || 'bãi';
    return `Container${load ? ` ${load}` : ''} ${code === 'GTOT' ? 'ra khỏi' : 'vào'} ${where}`;
  }
  const base = EVENT_LABELS[code] || `Sự kiện ${code}`;
  return emptyIndicator === 'EMPTY' && (code === 'LOAD' || code === 'DISC')
    ? `${base} (container rỗng)`
    : base;
}
const eventLabel = (e: Pick<TrackingEvent, 'code' | 'emptyIndicator' | 'facilityType'>) =>
  trackingEventLabel(e.code, e.emptyIndicator, e.facilityType);
/** "HHIT · cảng · HAIPHONG" from the carrier's facility and location fields only. */
export function trackingFacilityLabel(e: TrackingEvent): string | undefined {
  const name = [e.eventLocation, e.transportCall?.location as Record<string, unknown> | undefined]
    .map((l) => (typeof l?.locationName === 'string' ? l.locationName : ''))
    .find(Boolean);
  const parts = [e.facilityCode, trackingFacilityTypeLabel(e.facilityType), name].filter(Boolean);
  return parts.length ? parts.join(' · ') : undefined;
}

/** Source of every T&T view (header, Monitoring, timeline); TEST/MOCK is never shown as carrier data. */
export const trackingSourceLabel = (mode?: string) =>
  mode === 'LIVE' ? 'LIVE · dữ liệu hãng' : 'TEST/MOCK · không phải dữ liệu hãng thật';

export const TRACKING_CLASSIFIER_LABELS: Record<TrackingEvent['classifier'], string> = {
  ACT: 'Thực tế',
  EST: 'Ước tính',
  PLN: 'Kế hoạch',
};
const CLASSIFIER_RANK: Record<TrackingEvent['classifier'], number> = { ACT: 0, EST: 1, PLN: 2 };

const ETA_SOURCE: Record<TrackingEta['source'], { label: string; short: string; carrier: boolean }> = {
  TNT_ACT: { label: 'Thực tế từ T&T hãng (ACT)', short: 'ACT · T&T', carrier: true },
  TNT_EST: { label: 'Ước tính từ T&T hãng (EST)', short: 'EST · T&T', carrier: true },
  SCHEDULES_EST: { label: 'Ước tính từ lịch tàu (Schedules)', short: 'EST · lịch tàu', carrier: true },
  TNT_PLN: { label: 'Kế hoạch từ T&T hãng (PLN)', short: 'PLN · T&T', carrier: true },
  BASELINE: { label: 'Kế hoạch đã lưu — chưa có cập nhật từ hãng', short: 'kế hoạch đã lưu', carrier: false },
};
export const trackingEtaSourceLabel = (source: TrackingEta['source']) =>
  ETA_SOURCE[source]?.label || 'Nguồn chưa rõ';

export const TRACKING_EVIDENCE_LABELS: Record<ShipmentSituation['evidenceLevel'], string> = {
  PIC_ENTERED: 'PIC nhập — chưa có xác nhận booking từ hãng',
  CARRIER_HAS_DATA: 'Hãng có dữ liệu cho mã booking này (chưa phải xác nhận)',
  CARRIER_CONFIRMED: 'Hãng đã xác nhận booking (CONF · ACT)',
};

const BASELINE_SOURCES: Record<string, string> = {
  ISSUED_QUOTE_SNAPSHOT: 'báo giá đã phát hành',
  SAVED_MONITOR_EVIDENCE: 'lịch đã lưu khi theo dõi',
  SAVED_SEARCH: 'kết quả tra cứu đã lưu',
  MONITOR_BASELINE: 'mốc theo dõi đã lưu',
};
export const trackingBaselineSourceLabel = (source?: string | null) =>
  `Kế hoạch theo ${source ? BASELINE_SOURCES[source] || source : 'nguồn đã lưu'}`;

const COVERAGE_LABELS: Record<string, string> = {
  COMPLETE: 'Đủ mã container theo tổng đã cung cấp',
  UNATTACHED_EQUIPMENT: 'Hãng có container chưa gắn vào lô',
  UNKNOWN_TOTAL: 'Chưa biết tổng số container; xác nhận tổng trong thông tin lô hàng',
  MISSING_REFERENCES: 'Còn thiếu mã container',
  COUNT_MISMATCH: 'Số mã container không khớp tổng đã cung cấp',
};
export const trackingCoverageLabel = (reason: string) =>
  COVERAGE_LABELS[reason] || 'Phạm vi container chưa rõ';
export const equipmentExpectationLabel = (source?: string, count?: number | null) => source === 'ISSUED_QUOTE' ? 'báo giá đã phát hành'
  : source === 'STAFF_INPUT' ? 'PIC xác nhận · STAFF_INPUT' : source === 'UNKNOWN' || count === null ? 'chưa xác nhận tổng' : 'tổng đã cung cấp';

export interface TrackingExceptionView {
  code: string;
  label: string;
  tone: TrackingTone;
}
/** Vietnamese label for each exception code produced by the server. Unknown codes stay visible. */
export function trackingExceptionView(code: string): TrackingExceptionView {
  const [kind, arg = ''] = code.split(':');
  const leg = /^LEG_(\d+)$/.exec(arg)?.[1];
  const view = (label: string, tone: TrackingTone) => ({ code, label, tone });
  switch (kind) {
    case 'EXPECTED_EQUIPMENT_COUNT_MISMATCH': {
      const [,staff,quote]=code.split(':');
      return view(`Tổng PIC ${staff} (STAFF_INPUT) khác báo giá đã phát hành ${quote}; dùng số từ báo giá, giữ nguyên cả hai nguồn.`, 'warning');
    }
    case 'DELAYED':
      return view(`ETA ${leg ? `chặng ${leg} ` : ''}muộn hơn kế hoạch`, 'danger');
    case 'VESSEL_CHANGED':
      return view('Tàu khác với kế hoạch', 'warning');
    case 'ROLLED_OVER':
      return view('Có dấu hiệu rớt chuyến (đổi chuyến)', 'danger');
    case 'TRANSSHIPMENT_PORT_CHANGED':
      return view('Cảng chuyển tải khác kế hoạch', 'warning');
    case 'MISSED_CUTOFF':
      return view(`Trễ hạn ${arg === 'FCL' || arg === 'FCO' ? 'hạ bãi' : arg}`, 'danger');
    case 'CUTOFF_UNVERIFIED':
      return view(`Chưa xác minh kịp hạn ${arg === 'FCL' || arg === 'FCO' ? 'hạ bãi' : arg}`, 'warning');
    case 'TRACKING_REFERENCE_AMBIGUOUS':
      return view('Các mã theo dõi cho kết quả mâu thuẫn — chưa dùng sự kiện', 'danger');
    case 'TRACKING_REFRESH_UNCERTAIN':
      return view('Lần cập nhật gần nhất chưa đầy đủ', 'warning');
    case 'CARRIER_DATA_CHANGED':
      return view('Dữ liệu hãng thay đổi so với lần trước', 'warning');
    default:
      return view(`Cần đối chiếu (${code})`, 'warning');
  }
}

/** "dd/mm/yyyy HH:MM (UTC+7)" from the carrier's own wall-clock + offset; never re-zoned. */
export function formatTrackingTime(iso?: string | null): string {
  if (!iso) return 'Chưa rõ';
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.exec(iso);
  if (!m) return iso;
  const [, y, mo, d, h, mi, z] = m;
  const zone =
    z === 'Z' || /^[+-]00:?00$/.test(z)
      ? 'UTC'
      : `UTC${z[0]}${Number(z.slice(1, 3))}${z.slice(-2) !== '00' ? `:${z.slice(-2)}` : ''}`;
  return `${d}/${mo}/${y} ${h}:${mi} (${zone})`;
}

/** Signed hours vs the saved plan in words; undefined when there is no plan to compare. */
export function trackingDeltaLabel(deltaHours?: number): string | undefined {
  if (deltaHours === undefined || !Number.isFinite(deltaHours)) return undefined;
  const h = Math.round(Math.abs(deltaHours));
  if (h === 0) return 'Đúng kế hoạch';
  const size = h >= 24 ? `${(h / 24).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} ngày (${h} giờ)` : `${h} giờ`;
  return `${deltaHours > 0 ? 'Muộn' : 'Sớm'} ${size} so với kế hoạch`;
}

export function trackingFreshness(observedAt: string | null | undefined, now: number) {
  if (!observedAt || !Number.isFinite(Date.parse(observedAt)))
    return { label: 'Chưa có quan sát T&T', stale: false, never: true };
  const hours = (now - Date.parse(observedAt)) / 3_600_000;
  const ago =
    hours < 1
      ? `${Math.max(0, Math.round(hours * 60))} phút trước`
      : hours < 48
        ? `${Math.round(hours)} giờ trước`
        : `${Math.round(hours / 24)} ngày trước`;
  const stale = hours > TRACKING_STALE_HOURS;
  return {
    label: `T&T quan sát ${ago}${stale ? ' — dữ liệu cũ' : ''}`,
    stale,
    never: false,
  };
}

const LEG_STATUS: Record<string, { label: string; tone: TrackingTone }> = {
  ON_TIME: { label: 'Đúng kế hoạch', tone: 'success' },
  DELAYED: { label: 'Muộn hơn kế hoạch', tone: 'danger' },
  EARLIER: { label: 'Sớm hơn kế hoạch', tone: 'info' },
  NOT_YET_KNOWN: { label: 'Chưa có bằng chứng', tone: 'neutral' },
};
export const trackingLegStatusView = (status: string) =>
  LEG_STATUS[status] ||
  (({ label, tone }) => ({ label, tone }))(trackingExceptionView(status));

export interface TrackingEtaView {
  at: string;
  sourceLabel: string;
  /** Compact provenance for dense rows ("PLN · T&T"); the full label stays available. */
  sourceShort: string;
  fromCarrier: boolean;
  /** Only against a different source: a saved plan compared with itself has no delta. */
  delta?: string;
  deltaHours?: number;
  /** "chặng 1/2" when the shipment has several legs. */
  legLabel?: string;
}
function etaView(eta: TrackingEta, legIndex?: number, legCount = 0): TrackingEtaView {
  const planOnly = eta.source === 'BASELINE';
  return {
    at: eta.at,
    sourceLabel: trackingEtaSourceLabel(eta.source),
    sourceShort: ETA_SOURCE[eta.source]?.short || 'nguồn chưa rõ',
    fromCarrier: ETA_SOURCE[eta.source]?.carrier ?? false,
    delta: planOnly ? undefined : trackingDeltaLabel(eta.deltaHours),
    deltaHours: planOnly ? undefined : eta.deltaHours,
    legLabel: legCount > 1 && legIndex !== undefined ? `chặng ${legIndex + 1}/${legCount}` : undefined,
  };
}
export interface NextMilestoneView {
  label: string;
  location?: string;
  at: string;
  classifier: TrackingEvent['classifier'];
  classifierLabel: string;
  /** Whose milestone this is: the vessel, an attached container, or one not attached. */
  scopeLabel: string;
  attached: boolean;
}
export interface ContainerRowView {
  equipment: string;
  status: { label: string; tone: TrackingTone };
  /** Latest ACT location of this container (attached evidence only). */
  location: string | null;
  /** Carrier event time of that ACT, not the observation time. */
  lastEventAt: string | null;
  ambiguous: boolean;
  /** One sentence about this container's ACT evidence, shared by UI and Copilot. */
  actText: string;
  latest?: { label: string; facility?: string; load?: string };
  cutoffs: { label: string; status: string; tone: TrackingTone }[];
}
export interface CutoffView {
  label: string;
  at: string;
  status: string;
  tone: TrackingTone;
  late: string[];
  missing: string[];
}
export interface DestinationEventView {
  label: string;
  classifierLabel: string;
  at: string;
  location: string;
  scopeLabel: string;
}
const CUTOFF_NAMES: Record<string, string> = { FCL: 'Hạn hạ bãi (FCL)', FCO: 'Hạn hạ bãi (FCO)' };
const cutoffName = (code: string) => CUTOFF_NAMES[code] || `Hạn ${code}`;
/** Per-container status words mirror the server rules in trackingEquipmentStates. */
const CONTAINER_STATUS: Record<string, { label: string; tone: TrackingTone }> = {
  IN_TRANSIT: { label: 'Đã xếp lên tàu tại cảng đi', tone: 'info' },
  ARRIVED: { label: 'Đã dỡ khỏi tàu tại cảng đích', tone: 'success' },
  // GTOT LADEN at POD, whatever the facility (terminal, depot or unknown).
  DELIVERED: { label: 'Container có hàng đã ra khỏi bãi tại cảng đích', tone: 'success' },
  NOT_YET_KNOWN: { label: 'Chưa đủ bằng chứng', tone: 'neutral' },
};
function containerRows(situation: ShipmentSituation, events: TrackingEvent[] = []): ContainerRowView[] {
  return situation.equipmentStates.map((state) => {
    const latest = events.find(
      (e) =>
        e.classifier === 'ACT' &&
        e.type === 'EQUIPMENT' &&
        e.carrierCode === state.carrierCode &&
        e.equipment === state.equipment &&
        state.lastEventTime !== null &&
        Date.parse(e.eventTime) === Date.parse(state.lastEventTime),
    );
    const label = latest && !state.ambiguous ? eventLabel(latest) : undefined;
    const actText = state.ambiguous
      ? 'Sự kiện thực tế (ACT) của hãng mâu thuẫn — chưa xác định vị trí'
      : state.lastEventTime && state.currentLocation
        ? `Thực tế gần nhất: ${label ? `${label} · ` : ''}${state.currentLocation} · ${formatTrackingTime(state.lastEventTime)}`
        : state.lastEventTime
          ? `Thực tế gần nhất lúc ${formatTrackingTime(state.lastEventTime)} — hãng không ghi vị trí`
          : 'Chưa có sự kiện thực tế (ACT) của container này';
    return {
      equipment: state.equipment,
      actText,
      status: state.ambiguous
        ? { label: 'Dữ liệu hãng mâu thuẫn', tone: 'warning' }
        : CONTAINER_STATUS[state.status] || CONTAINER_STATUS.NOT_YET_KNOWN,
      location: state.currentLocation,
      lastEventAt: state.lastEventTime,
      ambiguous: state.ambiguous,
      latest:
        latest && !state.ambiguous
          ? {
              label: eventLabel(latest),
              facility: trackingFacilityLabel(latest),
              load: trackingEmptyLabel(latest.emptyIndicator),
            }
          : undefined,
      cutoffs: situation.cutoffs.map((c) => {
        const has = (list: TrackingReference[]) => list.some((r) => r.value === state.equipment);
        // Only a LADEN gate-in at POL counts (B4a); absence of evidence is said as such.
        return has(c.satisfiedEquipment)
          ? { label: cutoffName(c.code), status: 'Hạ bãi (có hàng) trước hạn', tone: 'success' as const }
          : has(c.lateEquipment)
            ? { label: cutoffName(c.code), status: 'Hạ bãi (có hàng) sau hạn', tone: 'danger' as const }
            : c.pastDue
              ? { label: cutoffName(c.code), status: 'Đã quá hạn — chưa có bằng chứng hạ bãi', tone: 'warning' as const }
              : { label: cutoffName(c.code), status: 'Chưa đến hạn — chưa có bằng chứng hạ bãi', tone: 'neutral' as const };
      }),
    };
  });
}
function cutoffViews(situation: ShipmentSituation): CutoffView[] {
  return situation.cutoffs.map((c) => {
    const late = c.lateEquipment.map((r) => r.value),
      missing = c.missingEquipment.map((r) => r.value);
    const [status, tone]: [string, TrackingTone] =
      c.status === 'SATISFIED'
        ? ['Tất cả container đã hạ bãi (có hàng) trước hạn', 'success']
        : c.status === 'MISSED'
          ? ['Có container hạ bãi sau hạn', 'danger']
          : c.status === 'PENDING'
            ? ['Chưa đến hạn — còn container chưa có bằng chứng hạ bãi', 'neutral']
            : !c.coverage.complete
              ? [`Chưa xác định — ${trackingCoverageLabel(c.coverage.reason).toLowerCase()} · ${equipmentExpectationLabel(situation.equipmentExpectation?.source,situation.equipmentCoverage.expectedCount)}`, 'warning']
              : ['Đã quá hạn — còn container chưa có bằng chứng hạ bãi', 'warning'];
    return { label: cutoffName(c.code), at: c.at, status, tone, late, missing };
  });
}
function destinationViews(rows: DestinationEvent[] = []): DestinationEventView[] {
  return rows.map((r) => ({
    label: trackingEventLabel(r.code, r.emptyIndicator, r.facilityType),
    classifierLabel: TRACKING_CLASSIFIER_LABELS[r.classifier],
    at: r.at,
    location: r.location,
    scopeLabel:
      r.scope === 'VESSEL'
        ? `tàu ${[r.vesselName, r.voyage].filter(Boolean).join(' · ') || 'chưa rõ tên'}`
        : `container ${r.equipment}`,
  }));
}
function nextView(next: ShipmentSituation['nextMilestone']): NextMilestoneView | null {
  if (!next) return null;
  const scopeLabel =
    next.type === 'TRANSPORT'
      ? `tàu${next.vesselName ? ` ${next.vesselName}` : ''}`
      : next.type === 'EQUIPMENT'
        ? `container ${next.equipment || 'chưa rõ số'}${next.attached ? '' : ' — chưa gắn vào lô'}`
        : 'chứng từ';
  return {
    label: trackingEventLabel(next.code, next.emptyIndicator, next.facilityType),
    location: next.location,
    at: next.at,
    classifier: next.classifier,
    classifierLabel: TRACKING_CLASSIFIER_LABELS[next.classifier],
    scopeLabel,
    attached: next.attached,
  };
}
/**
 * One "needs attention" row: server exceptions, evidence limits and containers
 * the carrier reports but staff have not attached. Never collapsed in the UI.
 */
export interface TrackingAttentionView {
  key: string;
  label: string;
  tone: TrackingTone;
  /** Server exception code, when the row is one. */
  exception?: string;
  /** Unattached containers (staff may pre-fill the reference form with them). */
  equipment?: string[];
}
const TONE_RANK: Record<TrackingTone, number> = { danger: 0, warning: 1, info: 2, neutral: 3, success: 4 };

export interface ShipmentSituationView {
  sourceMode: string;
  location: string | null;
  legLabel: string | null;
  next: NextMilestoneView | null;
  /** Server bestEta: the next leg arrival still ahead (or the last leg). */
  eta: TrackingEtaView | null;
  /** Final-leg ETA when it differs from `eta` (multi-leg shipments). */
  finalEta: TrackingEtaView | null;
  /** The final leg's ETA (arrival at the destination port); null when that leg has none. */
  destinationEta: TrackingEtaView | null;
  freshness: ReturnType<typeof trackingFreshness>;
  evidence: string;
  /** "n/m container đã gắn so với báo giá" or "n container đã gắn · chưa biết tổng số". */
  containerCount: string;
  coverage: string;
  exceptions: TrackingExceptionView[];
  uncertainty: string[];
  statusNote: string | null;
  containers: ContainerRowView[];
  /** "1/2 container đã gắn có vị trí thực tế" — null when no container is attached. */
  containerSummary: string | null;
  /** Containers the carrier reports for these references but staff have not attached. */
  unattached: string[];
  cutoffs: CutoffView[];
  /** Carrier PLN/EST at POD, per vessel/container; never a shipment-wide ETA. */
  destination: DestinationEventView[];
  /** Without an ETA: the first attributed POD row, worded so it never reads as a shipment ETA. */
  destinationNote: string | null;
  /** Exceptions first (by severity), then evidence limits and unattached containers. */
  attention: TrackingAttentionView[];
}
/** Concise, truthful situation for cards, details, Monitoring and Copilot presentation. */
export function summarizeShipmentSituation(
  situation: ShipmentSituation,
  now: number,
  /** Current events, when available, enrich container rows with facility/EMPTY-LADEN. */
  events?: TrackingEvent[],
): ShipmentSituationView {
  const eta = situation.bestEta;
  const status = situation.statusEvidence;
  const legCount = situation.legs.length;
  const etaLeg = eta
    ? situation.legs.find((l) => l.eta?.at === eta.at && l.eta?.source === eta.source)
    : undefined;
  const last = situation.legs.at(-1);
  const exceptions = situation.exceptions.map(trackingExceptionView);
  const destination = destinationViews(situation.destinationEvents);
  const unattached = situation.equipmentCoverage.unattachedEquipment.map((e) => e.equipment);
  const first = destination[0];
  const etaView0 = eta ? etaView(eta, etaLeg?.legIndex, legCount) : null;
  // Destination = the final leg's own ETA. An intermediate leg's ETA is never promoted
  // to "destination" when the final leg has none (it stays labelled as a leg ETA).
  const destinationEta = last?.eta ? etaView(last.eta, last.legIndex, legCount) : null;
  const finalEta = destinationEta && etaLeg && last!.legIndex !== etaLeg.legIndex ? destinationEta : null;
  const coverage = situation.equipmentCoverage;
  return {
    sourceMode: situation.sourceMode,
    location: situation.currentLocation,
    legLabel: situation.currentLeg === null ? null : `Chặng ${situation.currentLeg + 1}`,
    next: nextView(situation.nextMilestone),
    eta: etaView0,
    finalEta,
    destinationEta,
    freshness: trackingFreshness(situation.freshness.tracking, now),
    evidence: TRACKING_EVIDENCE_LABELS[situation.evidenceLevel] || situation.evidenceLevel,
    // Attached by staff, not a verified total: the total comes only from the issued quotation.
    containerCount:
      coverage.expectedCount !== null
        ? `${coverage.attachedCount}/${coverage.expectedCount} container đã gắn · ${equipmentExpectationLabel(situation.equipmentExpectation?.source,situation.equipmentCoverage.expectedCount)}`
        : `${coverage.attachedCount} container đã gắn · chưa biết tổng số`,
    coverage: `${trackingCoverageLabel(situation.equipmentCoverage.reason)} · ${equipmentExpectationLabel(situation.equipmentExpectation?.source,situation.equipmentCoverage.expectedCount)}`,
    exceptions,
    uncertainty: situation.uncertainty,
    statusNote: status.requiresReview
      ? 'Trạng thái nhân viên ghi nhận chưa đủ bằng chứng T&T cho toàn lô.'
      : status.supportedStage && !status.fullySupported
        ? `T&T có bằng chứng đến giai đoạn ${status.supportedStage}.`
        : null,
    containers: containerRows(situation, events),
    containerSummary: situation.equipmentStates.length
      ? `${situation.equipmentStates.filter((e) => e.currentLocation).length}/${situation.equipmentStates.length} container đã gắn có vị trí thực tế`
      : null,
    unattached,
    cutoffs: cutoffViews(situation),
    destination,
    destinationNote:
      !eta && first
        ? `Hãng dự kiến tại POD ${formatTrackingTime(first.at)} (${first.classifierLabel.toLowerCase()} · ${first.scopeLabel}; không phải ETA toàn lô)`
        : null,
    attention: [
      ...[...exceptions]
        .sort((a, b) => TONE_RANK[a.tone] - TONE_RANK[b.tone])
        .map((e) => ({ key: `x:${e.code}`, label: e.label, tone: e.tone, exception: e.code })),
      // Incomplete coverage: the specific reason once (the unattached row below explains that case).
      ...(!coverage.complete && coverage.reason !== 'UNATTACHED_EQUIPMENT'
        ? [
            {
              key: 'coverage',
              label: `Chưa xác nhận vị trí/trạng thái toàn lô: ${trackingCoverageLabel(coverage.reason).toLowerCase()} · ${equipmentExpectationLabel(situation.equipmentExpectation?.source,situation.equipmentCoverage.expectedCount)}.`,
              tone: 'warning' as const,
            },
          ]
        : []),
      ...situation.uncertainty
        .filter((u) => u !== TRACKING_COVERAGE_UNCERTAINTY)
        .map((u) => ({ key: `u:${u}`, label: u, tone: 'warning' as const })),
      ...(unattached.length
        ? [
            {
              key: 'unattached',
              label: 'Hãng báo container chưa gắn vào lô (không tính vào trạng thái toàn lô):',
              tone: 'warning' as const,
              equipment: unattached,
            },
          ]
        : []),
    ],
  };
}

/**
 * One-line situation for list cards: the same destination ETA (and provenance)
 * as the detail card, a location only when evidenced, and the stale flag.
 * Coverage/uncertainty prose stays in the detail's attention list.
 */
export function shipmentSituationLineText(view: ShipmentSituationView): string {
  if (view.freshness.never) return 'Chưa có T&T';
  const eta = view.destinationEta;
  return [
    view.location ? `Tại ${view.location}` : '',
    eta
      ? `ETA cảng đích ${formatTrackingTime(eta.at)} (${eta.sourceShort})${eta.delta && eta.delta !== 'Đúng kế hoạch' ? ` · ${eta.delta.replace(' so với kế hoạch', '')}` : ''}`
      : view.destinationNote ||
        (view.eta
          ? `Chưa có ETA cảng đích · ETA ${view.eta.legLabel || 'chặng'} ${formatTrackingTime(view.eta.at)} (${view.eta.sourceShort})`
          : 'Chưa có ETA'),
    view.freshness.stale ? 'dữ liệu cũ' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export interface TimelineLegView {
  index: number;
  title: string;
  pol: string;
  pod: string;
  vessel?: string;
  voyage?: string;
  plannedEtd?: string;
  plannedEta?: string;
  eta: TrackingEtaView | null;
  status: { label: string; tone: TrackingTone };
  exceptions: TrackingExceptionView[];
  current: boolean;
}
export interface TimelineMilestoneView {
  key: string;
  label: string;
  code: string;
  location?: string;
  equipment?: string;
  /** Equipment event for a container not attached to this shipment. */
  unattachedEquipment: boolean;
  vessel?: string;
  voyage?: string;
  classifier: TrackingEvent['classifier'];
  classifierLabel: string;
  at: string;
  /** Other classifiers of the same milestone (e.g. the plan behind an actual). */
  alternatives: { classifier: TrackingEvent['classifier']; classifierLabel: string; at: string }[];
  sourceMode: string;
  past: boolean;
  /** Expandable carrier facts; absent fields are simply not listed. */
  details: {
    facility?: string;
    load?: string;
    isoEquipmentCode?: string;
    /** Carrier creation time of the shown revision (eventCreatedDateTime). */
    createdAt: string;
    /** Earlier accepted revisions of the same carrier event (same identity), oldest first. */
    revisions: { at: string; classifierLabel: string; createdAt: string }[];
  };
}
export interface ShipmentTimelineView {
  planLabel: string | null;
  legs: TimelineLegView[];
  milestones: TimelineMilestoneView[];
}

/**
 * Timeline for any record with a saved plan and/or carrier events (shipment
 * today, Booking Watch later). Each milestone shows its strongest evidence
 * (ACT > EST > PLN, latest carrier revision) and keeps the others visible.
 */
export function buildShipmentTimeline(input: {
  baseline: TrackingBaseline | null;
  situation: ShipmentSituation | null;
  events: TrackingEvent[];
  references: TrackingReference[];
  now: number;
  /** Immutable accepted revisions (GET /tracking `history`); optional. */
  history?: TrackingEvent[];
}): ShipmentTimelineView {
  const { baseline, situation, events, references, now, history = [] } = input;
  const legs: TimelineLegView[] = (baseline?.legs || []).map((leg) => {
    const compared = situation?.legs.find((l) => l.legIndex === leg.index);
    const eta = compared?.eta;
    return {
      index: leg.index,
      title: `Chặng ${leg.index + 1}`,
      pol: leg.pol,
      pod: leg.pod,
      vessel: leg.vesselName,
      voyage: leg.exportVoyage,
      plannedEtd: leg.etd,
      plannedEta: leg.eta,
      eta: eta ? etaView(eta) : null,
      status: trackingLegStatusView(compared?.status || 'NOT_YET_KNOWN'),
      exceptions: (compared?.exceptions || []).map(trackingExceptionView),
      current: situation?.currentLeg === leg.index,
    };
  });
  const attached = new Set(
    references.filter((r) => r.kind === 'EQUIPMENT').map((r) => `${r.carrierCode}:${r.value}`),
  );
  const groups = new Map<string, TrackingEvent[]>();
  for (const e of events) groups.set(e.milestoneKey, [...(groups.get(e.milestoneKey) || []), e]);
  const best = (list: TrackingEvent[]) =>
    [...list].sort(
      (a, b) =>
        CLASSIFIER_RANK[a.classifier] - CLASSIFIER_RANK[b.classifier] ||
        Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
  const milestones = [...groups].map(([key, list]): TimelineMilestoneView => {
    const ranked = best(list);
    const primary = ranked[0];
    const alternatives = [
      ...new Map(
        ranked
          .slice(1)
          .filter((e) => e.classifier !== primary.classifier)
          .map((e) => [e.classifier, e] as const)
          .reverse(),
      ).values(),
    ]
      .sort((a, b) => CLASSIFIER_RANK[a.classifier] - CLASSIFIER_RANK[b.classifier])
      .map((e) => ({
        classifier: e.classifier,
        classifierLabel: TRACKING_CLASSIFIER_LABELS[e.classifier],
        at: e.eventTime,
      }));
    // Revisions are matched by the carrier's event identity, never by time or code.
    const revisions = [
      ...new Map(
        history
          .filter((h) => h.identity === primary.identity && h.contentHash !== primary.contentHash)
          .map((h) => [h.contentHash, h] as const),
      ).values(),
    ]
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map((h) => ({
        at: h.eventTime,
        classifierLabel: TRACKING_CLASSIFIER_LABELS[h.classifier],
        createdAt: h.createdAt,
      }));
    return {
      key,
      label: eventLabel(primary),
      code: primary.code,
      location: primary.location,
      equipment: primary.equipment,
      unattachedEquipment:
        primary.type === 'EQUIPMENT' &&
        Boolean(primary.equipment) &&
        !attached.has(`${primary.carrierCode}:${primary.equipment}`),
      vessel: primary.vesselName,
      voyage: primary.exportVoyage || primary.importVoyage,
      classifier: primary.classifier,
      classifierLabel: TRACKING_CLASSIFIER_LABELS[primary.classifier],
      at: primary.eventTime,
      alternatives,
      sourceMode: primary.sourceMode,
      past: Date.parse(primary.eventTime) <= now,
      details: {
        facility: trackingFacilityLabel(primary),
        load: trackingEmptyLabel(primary.emptyIndicator),
        isoEquipmentCode: primary.isoEquipmentCode,
        createdAt: primary.createdAt,
        revisions,
      },
    };
  });
  milestones.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.key.localeCompare(b.key));
  return {
    planLabel: baseline ? trackingBaselineSourceLabel(baseline.source) : null,
    legs,
    milestones,
  };
}

/**
 * Default compact timeline: the latest relevant ACT (a movement, attached evidence first),
 * the next milestone and the destination arrival, deduplicated, in time order.
 * Every other milestone stays one click away; nothing is merged or inferred.
 */
export function compactMilestoneKeys(timeline: ShipmentTimelineView): string[] {
  const ms = timeline.milestones;
  const acts = ms.filter((m) => m.classifier === 'ACT' && m.past);
  // Relevant = a movement (not a document event) of this shipment's own evidence.
  const movement = (m: TimelineMilestoneView) => m.code !== 'ISSU' && m.code !== 'CONF';
  const latestAct =
    acts.filter((m) => movement(m) && !m.unattachedEquipment).at(-1) ||
    acts.filter(movement).at(-1) ||
    acts.at(-1);
  const next = ms.find((m) => !m.past);
  const pod = timeline.legs.at(-1)?.pod;
  const atPod = (code: string) => ms.filter((m) => m.code === code && (!pod || m.location === pod)).at(-1);
  const destination = atPod('ARRI') || atPod('DISC');
  // Nothing selectable (e.g. only past plans): the latest milestone, never an empty list.
  const keys = new Set([latestAct, next, destination, ...(latestAct || next || destination ? [] : [ms.at(-1)])].filter(Boolean).map((m) => m!.key));
  return ms.filter((m) => keys.has(m.key)).map((m) => m.key);
}

/** Copilot/Monitoring lines from the same view; only evidenced facts, with their sources. */
export function shipmentSituationLines(view: ShipmentSituationView): {
  situation: string[];
  findings: string[];
  limits: string[];
} {
  const mode = view.sourceMode === 'LIVE' ? 'LIVE' : 'TEST/MOCK';
  const situation: string[] = [],
    findings: string[] = [],
    limits: string[] = [];
  if (view.freshness.never) {
    limits.push('Chưa có quan sát Track & Trace; không suy ra vị trí, ETA hãng hay xác nhận booking.');
  } else {
    situation.push(
      `T&T (${mode}): ${view.location ? `vị trí thực tế gần nhất ${view.location}` : 'chưa xác định vị trí toàn lô'}${view.legLabel ? ` · ${view.legLabel}` : ''}. ${view.freshness.label}.`,
    );
    if (view.freshness.stale) limits.push('Dữ liệu T&T đã cũ; cần cập nhật thủ công trước khi trả lời khách.');
  }
  for (const [label, eta] of [
    ['ETA', view.eta],
    ['ETA cảng đích', view.finalEta],
  ] as const)
    if (eta)
      findings.push(
        `${label}${eta.legLabel ? ` (${eta.legLabel})` : ''} ${formatTrackingTime(eta.at)} — ${eta.sourceLabel}${eta.delta ? ` · ${eta.delta}` : ''}.`,
      );
  if (view.next)
    findings.push(
      `Mốc tiếp theo (${view.next.classifierLabel.toLowerCase()} · ${view.next.scopeLabel}): ${view.next.label}${view.next.location ? ` tại ${view.next.location}` : ''} · ${formatTrackingTime(view.next.at)} (chưa xảy ra).`,
    );
  const shown = view.containers.slice(0, 5);
  for (const c of shown) findings.push(`Container ${c.equipment}: ${c.status.label} · ${c.actText}.`);
  if (view.containers.length > shown.length)
    findings.push(`Còn ${view.containers.length - shown.length} container khác trong lô.`);
  for (const c of view.cutoffs)
    findings.push(
      `${c.label} ${formatTrackingTime(c.at)}: ${c.status}${c.late.length ? ` (sau hạn: ${c.late.join(', ')})` : ''}${c.missing.length && c.tone !== 'success' ? ` (chưa có bằng chứng: ${c.missing.join(', ')})` : ''}.`,
    );
  for (const d of view.destination)
    findings.push(
      `Hãng dự kiến tại cảng đích (${d.classifierLabel.toLowerCase()} · ${d.scopeLabel}): ${d.label} tại ${d.location} · ${formatTrackingTime(d.at)} — không phải ETA toàn lô.`,
    );
  if (view.unattached.length)
    limits.push(`Hãng báo container chưa gắn vào lô: ${view.unattached.join(', ')}; không tính vào trạng thái lô.`);
  for (const e of view.exceptions) findings.push(`Cần kiểm tra: ${e.label}.`);
  if (!view.freshness.never) limits.push(`Booking: ${view.evidence}.`);
  limits.push(...view.uncertainty);
  if (view.statusNote) limits.push(view.statusNote);
  return { situation, findings, limits };
}
