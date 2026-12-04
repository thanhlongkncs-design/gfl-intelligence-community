/**
 * Quota-efficient schedule monitoring (shared by backend endpoint and UI).
 *
 * Monitored itineraries are grouped by the mother vessel's carrierServiceCode,
 * so ONE DCSA `GET /vessel-schedules?carrierServiceCode=…` call covers every
 * monitored shipment on that service. Changes are detected only from what the
 * provider publishes (vessel, port calls, PLN/EST/ACT timestamps). This is
 * schedule monitoring — never container tracking.
 */
import type { NormalizedVesselSchedule, ScheduleOption } from './types.ts';

export interface MonitoredItinerary {
  recordId: string;
  scheduleId?: string;
  carrierCode: string;
  carrierServiceCode?: string;
  vesselName: string;
  vesselIMONumber?: string;
  voyage?: string;
  polCode: string;
  podCode: string;
  baselineEtd?: string; // "YYYY-MM-DD HH:mm" (port wall-clock) or ISO
  baselineEta?: string;
  /** Offsets of the baseline wall-clock times, e.g. ScheduleOption.etdTimezone "UTC+7". */
  baselineEtdTimezone?: string;
  baselineEtaTimezone?: string;
  /** Baseline taken from a demo record moved onto today's timeline (MOCK only). */
  demoShiftDays?: number;
}

/** Mother-vessel service code of an itinerary (the leg carried by the mother vessel, else the last leg). */
export function getMotherServiceCode(schedule: ScheduleOption): string | undefined {
  const legs = schedule.legs || [];
  const mother =
    legs.find((l) => (l.vesselName || '').toUpperCase() === (schedule.motherVessel || '').toUpperCase()) ||
    legs[legs.length - 1];
  return mother?.carrierServiceCode || undefined;
}

export function groupByServiceCode(items: MonitoredItinerary[]): {
  groups: Map<string, MonitoredItinerary[]>; // key "HLCU|FE3"
  unsupported: Array<{ item: MonitoredItinerary; reasonVi: string }>;
} {
  const groups = new Map<string, MonitoredItinerary[]>();
  const unsupported: Array<{ item: MonitoredItinerary; reasonVi: string }> = [];
  for (const item of items) {
    if (item.carrierCode !== 'HLCU') {
      unsupported.push({ item, reasonVi: 'Hãng này chưa có API lịch tàu theo tuyến dịch vụ trong hệ thống.' });
    } else if (!item.carrierServiceCode) {
      unsupported.push({ item, reasonVi: 'Chưa có mã tuyến dịch vụ (carrierServiceCode) cho chuyến này.' });
    } else {
      const key = `${item.carrierCode}|${item.carrierServiceCode.toUpperCase()}`;
      groups.set(key, [...(groups.get(key) || []), item]);
    }
  }
  return { groups, unsupported };
}

export type ScheduleChangeStatus =
  | 'ON_SCHEDULE'
  | 'DELAYED' // estimated / actual time later than saved
  | 'EARLIER' // estimated / actual time earlier than saved
  | 'SCHEDULE_CHANGED' // planned (PLN) time differs — a schedule revision, not a delay
  | 'CHECK_REQUIRED' // data exists but cannot support an alert (dummy vessel, …)
  | 'NOT_IN_SERVICE_SCHEDULE'
  | 'VOYAGE_NOT_FOUND'
  | 'PORT_CALL_MISSING';

export interface ScheduleChangeResult {
  recordId: string;
  status: ScheduleChangeStatus;
  tone: 'success' | 'warning' | 'danger' | 'info';
  summaryVi: string;
  etaShiftHours?: number;
  etdShiftHours?: number;
  newEta?: string;
  newEtd?: string;
  timestampKindVi?: string; // kế hoạch / dự kiến / thực tế
  isDummyVessel?: boolean;
  /** True when one side had no timezone and port wall-clock times were compared. */
  timezoneAssumed?: boolean;
}

const CLASSIFIER_VI: Record<string, string> = { PLN: 'kế hoạch', EST: 'dự kiến', ACT: 'thực tế' };
/** Changes below this many hours are treated as unchanged (rounding noise). */
export const SCHEDULE_CHANGE_THRESHOLD_HOURS = 6;
/** A port call further than this from the saved time belongs to another rotation. */
export const SAME_ROTATION_WINDOW_DAYS = 21;

/** "UTC+7" / "UTC-5" / "UTC+5:30" / "UTC" → minutes east of UTC; undefined if unknown. */
export function parseUtcOffsetMinutes(label?: string): number | undefined {
  if (!label) return undefined;
  const m = label.trim().match(/^UTC(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/i);
  if (!m) return undefined;
  if (!m[1]) return 0;
  const minutes = Number(m[2]) * 60 + Number(m[3] || 0);
  return m[1] === '-' ? -minutes : minutes;
}

/** Wall-clock "YYYY-MM-DD HH:mm" (or ISO) → epoch ms in the given offset; NaN when unparsable. */
export function wallClockMs(value: string | undefined, offsetMinutes = 0): number {
  if (!value) return NaN;
  const iso = value.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/);
  if (!iso) return NaN;
  if (iso[3]) return Date.parse(`${iso[1]}T${iso[2]}:00${iso[3] === 'Z' ? 'Z' : iso[3]}`);
  return Date.parse(`${iso[1]}T${iso[2]}:00Z`) - offsetMinutes * 60_000;
}

/**
 * Hours between saved and published times. Uses real instants when both
 * offsets are known; otherwise compares port wall-clock times (same port, same
 * local time) and reports the assumption.
 */
export function shiftHoursBetween(
  baseline: string | undefined,
  baselineTz: string | undefined,
  published: string | undefined,
  publishedTz: string | undefined
): { hours?: number; timezoneAssumed: boolean } {
  const bOff = parseUtcOffsetMinutes(baselineTz);
  const pOff = parseUtcOffsetMinutes(publishedTz);
  const known = bOff !== undefined && pOff !== undefined;
  const a = wallClockMs(baseline, known ? bOff : 0);
  const b = wallClockMs(published, known ? pOff : 0);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return { timezoneAssumed: !known };
  return { hours: Math.round((b - a) / 3_600_000), timezoneAssumed: !known };
}

const norm = (v?: string) => (v || '').trim().toUpperCase();

function callMatchesVoyage(
  call: NormalizedVesselSchedule['transportCalls'][number],
  voyage?: string
): boolean {
  if (!voyage) return true;
  const v = norm(voyage);
  return [
    call.carrierImportVoyageNumber,
    call.carrierExportVoyageNumber,
    call.universalImportVoyageReference,
    call.universalExportVoyageReference,
  ].some((x) => norm(x) === v);
}

/**
 * Compares one monitored itinerary with the provider's published vessel schedules.
 * Matching: vessel by IMO when known (else exact name), then the voyage, then the
 * POD call of that voyage closest to the saved ETA within the same rotation; the
 * POL call (if the mother vessel calls it) must depart before the POD arrival.
 * Only estimated/actual times raise delay alerts; planned revisions are reported
 * as schedule changes; dummy vessels never raise alerts.
 */
export function detectScheduleChange(
  item: MonitoredItinerary,
  vesselSchedules: NormalizedVesselSchedule[]
): ScheduleChangeResult {
  // IMO is authoritative when both sides have it; a same-name ship with another IMO
  // is a different vessel. Name matching only applies when the provider omits the IMO.
  const candidates = vesselSchedules.filter((v) =>
    item.vesselIMONumber && v.vesselIMONumber
      ? v.vesselIMONumber === item.vesselIMONumber
      : norm(v.vesselName) === norm(item.vesselName)
  );
  if (candidates.length === 0) {
    return {
      recordId: item.recordId,
      status: 'NOT_IN_SERVICE_SCHEDULE',
      tone: 'warning',
      summaryVi: `Không thấy tàu ${item.vesselName}${item.vesselIMONumber ? ` (IMO ${item.vesselIMONumber})` : ''} trong lịch tuyến ${item.carrierServiceCode} do hãng công bố — cần kiểm tra lại với hãng.`,
    };
  }

  if (!item.vesselIMONumber && new Set(candidates.map(v => v.vesselIMONumber).filter(Boolean)).size > 1) {
    return { recordId: item.recordId, status: 'CHECK_REQUIRED', tone: 'warning', summaryVi: 'Có nhiều tàu cùng tên nhưng khác IMO — cần xác nhận tàu trước khi so sánh.' };
  }
  const podCalls = candidates.flatMap((v) =>
    v.transportCalls.filter((c) => c.unlocode === item.podCode && c.arrivalDateTime).map((c) => ({ v, c }))
  );
  const voyageCalls = podCalls.filter(({ c }) => callMatchesVoyage(c, item.voyage));
  if (podCalls.length > 0 && voyageCalls.length === 0) {
    return {
      recordId: item.recordId,
      status: 'VOYAGE_NOT_FOUND',
      tone: 'warning',
      summaryVi: `Lịch tuyến ${item.carrierServiceCode} có tàu ${item.vesselName} ghé ${item.podCode} nhưng không phải chuyến ${item.voyage} — không so sánh để tránh cảnh báo sai.`,
    };
  }
  // Without a usable saved ETA nothing can be compared, and the rotation cannot be chosen.
  if (voyageCalls.length > 0 && !Number.isFinite(wallClockMs(item.baselineEta))) {
    const only = voyageCalls.length === 1 ? voyageCalls[0] : undefined;
    return {
      recordId: item.recordId,
      status: 'CHECK_REQUIRED',
      tone: 'warning',
      newEta: only?.c.arrivalDateTime,
      isDummyVessel: only?.v.isDummyVessel,
      summaryVi: `Chưa có mốc ETA đã lưu hợp lệ cho ${item.vesselName} — không so sánh được${
        only ? ` (hãng công bố ETA ${item.podCode} ${only.c.arrivalDateTime})` : `, lịch có ${voyageCalls.length} điểm ghé ${item.podCode}`
      }. Cần kiểm tra thủ công.`,
    };
  }
  // Closest POD call to the saved ETA = same rotation; unparsable published times never win.
  const scored = voyageCalls
    .map(({ v, c }) => ({
      v,
      c,
      shift: shiftHoursBetween(item.baselineEta, item.baselineEtaTimezone, c.arrivalDateTime, c.arrivalTimezone),
    }))
    .sort((x, y) => Math.abs(x.shift.hours ?? Infinity) - Math.abs(y.shift.hours ?? Infinity));
  const best = scored[0];
  if (!best || (best.shift.hours !== undefined && Math.abs(best.shift.hours) > SAME_ROTATION_WINDOW_DAYS * 24)) {
    return {
      recordId: item.recordId,
      status: 'PORT_CALL_MISSING',
      tone: 'warning',
      summaryVi: `Lịch tuyến ${item.carrierServiceCode} chưa có điểm ghé ${item.podCode} của tàu ${item.vesselName} gần mốc đã lưu.`,
    };
  }
  if (best.shift.hours === undefined) {
    return {
      recordId: item.recordId,
      status: 'CHECK_REQUIRED',
      tone: 'warning',
      isDummyVessel: best.v.isDummyVessel,
      summaryVi: `Giờ đến ${item.podCode} do hãng công bố không đọc được — không so sánh được với mốc đã lưu. Cần kiểm tra thủ công.`,
    };
  }
  const tied = scored[1];
  if (tied && Math.abs(tied.shift.hours ?? Infinity) === Math.abs(best.shift.hours) && tied.c.arrivalDateTime !== best.c.arrivalDateTime) {
    return { recordId: item.recordId, status: 'CHECK_REQUIRED', tone: 'warning', summaryVi: 'Có nhiều vòng quay gần mốc đã lưu như nhau — cần xác nhận lịch trước khi so sánh.' };
  }
  const { v: vessel, c: podCall } = best;
  // POL call of the same rotation: the latest departure before this POD arrival.
  const podMs = wallClockMs(podCall.arrivalDateTime, parseUtcOffsetMinutes(podCall.arrivalTimezone) ?? 0);
  const depMs = (c: (typeof vessel.transportCalls)[number]) =>
    wallClockMs(c.departureDateTime, parseUtcOffsetMinutes(c.departureTimezone) ?? 0);
  const polCall = vessel.transportCalls
    .filter((c) => c.unlocode === item.polCode && callMatchesVoyage(c, item.voyage) && depMs(c) <= podMs)
    .sort((a, b) => depMs(b) - depMs(a))[0];
  const polBeforePod = Boolean(polCall);
  const etd = polCall && polBeforePod
    ? shiftHoursBetween(item.baselineEtd, item.baselineEtdTimezone, polCall.departureDateTime, polCall.departureTimezone)
    : { hours: undefined, timezoneAssumed: false };

  const etaShift = best.shift.hours as number;
  const timezoneAssumed = best.shift.timezoneAssumed || etd.timezoneAssumed;
  const classifier = norm(podCall.arrivalClassifierCode);
  const kind = CLASSIFIER_VI[classifier] || 'đã công bố';
  const tzNote = timezoneAssumed ? ' (so theo giờ địa phương cảng — thiếu múi giờ)' : '';
  const base = {
    recordId: item.recordId,
    etaShiftHours: etaShift,
    etdShiftHours: etd.hours,
    newEta: podCall.arrivalDateTime,
    newEtd: polBeforePod ? polCall?.departureDateTime : undefined,
    timestampKindVi: kind,
    isDummyVessel: vessel.isDummyVessel,
    timezoneAssumed,
  };

  if (vessel.isDummyVessel) {
    return {
      ...base,
      status: 'CHECK_REQUIRED',
      tone: 'warning',
      summaryVi: `Tàu chưa được hãng chỉ định cho chuyến này — giờ ${kind} tại ${item.podCode} chỉ để tham khảo, không phát cảnh báo trễ.`,
    };
  }
  if (Math.abs(etaShift) < SCHEDULE_CHANGE_THRESHOLD_HOURS) {
    return { ...base, status: 'ON_SCHEDULE', tone: 'success', summaryVi: `ETA ${item.podCode} theo lịch ${kind} khớp mốc đã lưu${tzNote}.` };
  }
  const days = Math.round((Math.abs(etaShift) / 24) * 10) / 10;
  const direction = etaShift > 0 ? `muộn hơn ${days} ngày (${etaShift} giờ)` : `sớm hơn ${days} ngày`;
  if (classifier !== 'EST' && classifier !== 'ACT') {
    return {
      ...base,
      status: 'SCHEDULE_CHANGED',
      tone: 'warning',
      summaryVi: `Lịch ${kind} của hãng cho ETA ${item.podCode} ${direction} so với mốc đã lưu — đây là thay đổi lịch, chưa phải giờ dự kiến/thực tế${tzNote}.`,
    };
  }
  return etaShift > 0
    ? { ...base, status: 'DELAYED', tone: 'danger', summaryVi: `ETA ${item.podCode} theo giờ ${kind} ${direction} so với mốc đã lưu${tzNote}.` }
    : { ...base, status: 'EARLIER', tone: 'info', summaryVi: `ETA ${item.podCode} theo giờ ${kind} ${direction} so với mốc đã lưu${tzNote}.` };
}
