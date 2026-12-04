/**
 * Shipment insights — turns carrier data into user-facing facts, shared by every
 * screen (Planner, detail drawer, compare, Copilot, Monitoring).
 *
 * Rules: only derive from provided fields; never invent provider data or numbers.
 * Field semantics follow docs/openapi (Prices API v2.1.4, DCSA Schedules v1.0.2).
 */
import type { QuoteEvidence } from './operations.ts';
import type {
  CarrierIntegrationMode,
  CutOffMilestone,
  DemoFreightRateOffer,
  EquipmentRateBreakdown,
  MatchedScheduleRate,
  PlannerSearchFilters,
  QuoteProductType,
  RouteIntelligenceSummary,
  ScheduleOption,
} from './types.ts';
import { cutOffLabelVi, resolveCutOffCode, SCHEDULE_CUTOFF_DICTIONARY } from './carrierCore.ts';
import { summarizeOfferPrice } from './offerPricePresentation.ts';
import { parseUtcOffsetMinutes, wallClockMs } from './scheduleMonitoring.ts';

/** Display only supplied transshipment metadata; never infer a port from aggregate legs. */
export function formatTransshipmentPort(
  schedule: Pick<ScheduleOption, 'transshipmentPort' | 'transshipmentLocode'>,
  lang: 'vi' | 'en' = 'vi',
): string {
  return schedule.transshipmentPort?.trim() || schedule.transshipmentLocode?.trim()
    || (lang === 'vi' ? 'Cảng chưa xác định' : 'Port not provided');
}

/** Unknown route metrics have one display/decision policy across all screens. */
export function knownTransitDays(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function formatTransitDays(value: number | undefined, lang: 'vi' | 'en' = 'vi'): string {
  return knownTransitDays(value)
    ? `${value} ${lang === 'vi' ? 'ngày' : 'days'}`
    : lang === 'vi' ? 'Chưa có thời gian vận chuyển' : 'Transit not provided';
}

export function transshipmentCountOf(
  schedule: Pick<ScheduleOption, 'transshipmentCount'> &
    Partial<Pick<ScheduleOption, 'routeSource' | 'legs' | 'pol' | 'pod'>>,
): number | undefined {
  if (schedule.routeSource === 'PRICES') {
    const legs = schedule.legs || [];
    const first = legs[0], last = legs.at(-1);
    if (!first || !last || first.polCode !== schedule.pol?.unlocode || last.podCode !== schedule.pod?.unlocode ||
      legs.some((leg, i) => !leg.polCode || !leg.podCode || (i > 0 && legs[i - 1].podCode !== leg.polCode))) {
      return undefined;
    }
  }
  const count = schedule.transshipmentCount;
  return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : undefined;
}

export function formatTransshipment(
  schedule: Pick<
    ScheduleOption,
    "transshipmentCount" | "transshipmentPort" | "transshipmentLocode"
  > &
    Partial<Pick<ScheduleOption, "routeSource" | "legs" | "pol" | "pod">>,
  lang: "vi" | "en" = "vi",
): string {
  const count = transshipmentCountOf(schedule);
  if (count === undefined)
    return lang === "vi" ? "Chưa rõ chuyển tải" : "Transshipments not provided";
  if (count === 0)
    return lang === "vi"
      ? "Đi thẳng (0 chuyển tải)"
      : "Direct (0 transshipments)";
  return lang === "vi"
    ? `${count} chuyển tải (${formatTransshipmentPort(schedule, lang)})`
    : `${count} transshipment${count === 1 ? "" : "s"} (${formatTransshipmentPort(schedule, lang)})`;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type InsightTone = 'info' | 'success' | 'warning' | 'danger';

/** "3 ngày 4 giờ", "45 phút" … */
export function formatDurationVi(ms: number): string {
  const abs = Math.max(0, ms);
  if (abs >= DAY_MS) {
    const d = Math.floor(abs / DAY_MS);
    const h = Math.floor((abs % DAY_MS) / HOUR_MS);
    return h ? `${d} ngày ${h} giờ` : `${d} ngày`;
  }
  if (abs >= HOUR_MS) return `${Math.floor(abs / HOUR_MS)} giờ`;
  // Below 2 minutes show seconds, so the 60 s gap is not rounded up to "2 phút".
  if (abs < 120_000) return `${Math.max(1, Math.ceil(abs / 1000))} giây`;
  return `${Math.ceil(abs / 60_000)} phút`;
}

// -----------------------------------------------------------------------------
// Offer validity (Offer.offerValidTo — "After that time the offer can not be used anymore")
// -----------------------------------------------------------------------------

export interface OfferValidity {
  state: 'VALID' | 'EXPIRING_SOON' | 'EXPIRED' | 'UNKNOWN';
  expiresAt?: string;
  tone: InsightTone;
  labelVi: string;
}

export function getOfferValidity(
  offer: Pick<DemoFreightRateOffer, 'offerValidTo' | 'sourceMode'>,
  now: number = Date.now()
): OfferValidity {
  const t = Date.parse(offer.offerValidTo || '');
  if (!Number.isFinite(t)) {
    return { state: 'UNKNOWN', tone: 'info', labelVi: 'Hãng không trả hạn hiệu lực' };
  }
  const expiresAt = new Date(t).toISOString();
  const demo = offer.sourceMode !== 'LIVE' ? ' (dữ liệu mẫu)' : '';
  const left = t - now;
  if (left <= 0) {
    return { state: 'EXPIRED', expiresAt, tone: 'danger', labelVi: `Giá đã hết hiệu lực${demo}` };
  }
  if (left <= DAY_MS) {
    return {
      state: 'EXPIRING_SOON',
      expiresAt,
      tone: 'warning',
      labelVi: `Giá hết hạn sau ${formatDurationVi(left)}${demo}`,
    };
  }
  return { state: 'VALID', expiresAt, tone: 'success', labelVi: `Giá còn hiệu lực ${formatDurationVi(left)}${demo}` };
}

/** Quantified same-currency source scope; expiry and cross-offer compatibility are separate checks. */
export function comparableOfferScope(
  offer: DemoFreightRateOffer,
  breakdown?: EquipmentRateBreakdown,
): boolean {
  return Boolean(
    breakdown &&
    (breakdown.isComparableInCurrency ??
      (offer.isCompleteComparable && (breakdown.isCompleteComparable ?? true))),
  );
}

/** Read view of immutable quote evidence: never treat a sailing window as offer expiry. */
export function quotationEvidenceView(evidence: QuoteEvidence): QuoteEvidence {
  const offer = evidence.offer;
  const breakdowns = Object.values(offer.equipmentRates || {});
  const breakdown = evidence.equipmentType
    ? offer.equipmentRates[evidence.equipmentType]
    : breakdowns.length === 1
      ? breakdowns[0]
      : undefined;
  const comparable = comparableOfferScope(offer, breakdown);
  return {
    ...evidence,
    comparable,
    warning: comparable ? '' : evidence.warning,
    validUntil: getOfferValidity(offer).expiresAt ? offer.offerValidTo : undefined,
  };
}

/** Calendar-day evidence shared by deadline evaluation and arrival ranking. */
export function scheduleDayTime(value?: string): number | undefined {
  if (!value || !Number.isFinite(Date.parse(value))) return undefined;
  const day = value.slice(0, 10),
    time = Date.parse(day);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === day
    ? time
    : undefined;
}

/** Evaluate supplied calendar days only; absent or malformed ETA never meets/misses a deadline. */
export function evaluateEtaDeadline(
  eta: string,
  deadline?: string,
): {
  state: 'NO_DEADLINE' | 'UNKNOWN' | 'ON_TIME' | 'LATE';
  daysLate?: number;
} {
  const due = scheduleDayTime(deadline),
    arrival = scheduleDayTime(eta);
  if (due === undefined) return { state: 'NO_DEADLINE' };
  if (arrival === undefined) return { state: 'UNKNOWN' };
  const daysLate = Math.round((arrival - due) / DAY_MS);
  return daysLate > 0 ? { state: 'LATE', daysLate } : { state: 'ON_TIME' };
}
// -----------------------------------------------------------------------------
// Offer risks
// -----------------------------------------------------------------------------

export interface InsightFlag {
  code:
    | 'OFFER_EXPIRED'
    | 'OFFER_EXPIRING'
    | 'GRI_RISK'
    | 'TWIN_CITY_ORIGIN'
    | 'TWIN_CITY_DESTINATION'
    | 'DUMMY_VESSEL'
    | 'ETA_OVERDUE';
  tone: InsightTone;
  labelVi: string;
  detailVi: string;
}

/** True when the ocean freight (SEA) rate may change before validity ends (Rate.subjectToGri). */
export function hasGriRisk(breakdown?: EquipmentRateBreakdown): boolean {
  return Boolean(breakdown?.charges?.some((c) => c.subjectToGri));
}

export function getOfferRiskFlags(
  offer: DemoFreightRateOffer,
  breakdown?: EquipmentRateBreakdown,
  now: number = Date.now()
): InsightFlag[] {
  const flags: InsightFlag[] = [];
  const validity = getOfferValidity(offer, now);
  if (validity.state === 'EXPIRED') {
    flags.push({
      code: 'OFFER_EXPIRED',
      tone: 'danger',
      labelVi: 'Hết hiệu lực',
      detailVi: 'Không dùng giá này để chào khách hoặc tạo Quotation — cần tra cứu lại.',
    });
  } else if (validity.state === 'EXPIRING_SOON') {
    flags.push({ code: 'OFFER_EXPIRING', tone: 'warning', labelVi: 'Sắp hết hạn', detailVi: validity.labelVi });
  }
  const breakdowns = breakdown ? [breakdown] : Object.values(offer.equipmentRates || {});
  if (breakdowns.some((b) => hasGriRisk(b))) {
    flags.push({
      code: 'GRI_RISK',
      tone: 'warning',
      labelVi: 'Có thể tăng giá (GRI)',
      detailVi:
        'Cước biển theo giá thị trường, có thể thay đổi trước khi hết hiệu lực khi hãng áp dụng GRI.',
    });
  }
  if (offer.isOriginLocationExchangedWithTwinCity) {
    flags.push({
      code: 'TWIN_CITY_ORIGIN',
      tone: 'danger',
      labelVi: 'Đổi điểm nhận hàng',
      detailVi: 'Hãng đã báo giá cho thành phố lân cận thay cho điểm nhận bạn chọn. Kiểm tra lại trước khi chào khách.',
    });
  }
  if (offer.isDestinationLocationExchangedWithTwinCity) {
    flags.push({
      code: 'TWIN_CITY_DESTINATION',
      tone: 'danger',
      labelVi: 'Đổi điểm giao hàng',
      detailVi: 'Hãng đã báo giá cho thành phố lân cận thay cho điểm giao bạn chọn. Kiểm tra lại trước khi chào khách.',
    });
  }
  return flags;
}

/** VesselSchedule.isDummyVessel (DCSA): vessel not yet assigned. Point-to-point routes do not carry it. */
export function getDummyVesselFlag(isDummyVessel?: boolean): InsightFlag | null {
  return isDummyVessel
    ? {
        code: 'DUMMY_VESSEL',
        tone: 'warning',
        labelVi: 'Tàu chưa chỉ định',
        detailVi: 'Hãng chưa gán tàu thật cho chuyến này; tên tàu và lịch có thể thay đổi.',
      }
    : null;
}

// -----------------------------------------------------------------------------
// Deadline timeline: vessel-schedule cut-offs + Prices offer deadlines in one list
// -----------------------------------------------------------------------------

export interface DeadlineEntry {
  key: string;
  labelVi: string;
  at: string; // ISO or "YYYY-MM-DD HH:mm"
  /** Port-local offset the source stated (schedule cut-offs), e.g. "UTC+7". */
  timezone?: string;
  /** Spec definition shown as secondary help (e.g. STA/SPA are acceptance cut-offs). */
  noteVi?: string;
  sources: Array<'Lịch tàu' | 'Báo giá'>;
  /** Raw carrier cut-off codes in this row (an alias pair with one instant → both). */
  codes?: string[];
  kind: 'CUTOFF' | 'DEPARTURE' | 'ARRIVAL' | 'OFFER_VALIDITY';
  isPast: boolean;
}

const OFFER_DEADLINE_LABELS = {
  FCL: cutOffLabelVi('FCL', 'FCO')!,
  DOC: cutOffLabelVi('DOC', 'DCO')!,
  VGM: cutOffLabelVi('VGM', 'VCO')!,
};

function toTime(at: string): number {
  const iso = at.includes('T') ? at : at.replace(' ', 'T');
  return Date.parse(iso);
}

export function buildDeadlineTimeline(
  schedule: ScheduleOption,
  offer?: DemoFreightRateOffer,
  now: number = Date.now()
): DeadlineEntry[] {
  const map = new Map<string, DeadlineEntry>();
  const instants = new Map<DeadlineEntry, number>();
  // Wall-clock schedule times are instants only together with their stated offset.
  const instantOf = (at: string, tz?: string) => {
    const offset = parseUtcOffsetMinutes(tz);
    return offset === undefined ? toTime(at) : wallClockMs(at, offset);
  };
  const add = (key: string, labelVi: string, at: string | undefined, source: 'Lịch tàu' | 'Báo giá', kind: DeadlineEntry['kind'], extra: Pick<DeadlineEntry, 'timezone' | 'noteVi'> = {}, code?: { raw: string; isSpec: boolean }) => {
    if (!at) return;
    const t = instantOf(at, extra.timezone);
    if (!Number.isFinite(t)) return;
    // Same meaning AND same instant → one row; a different instant stays its own row.
    const id = `${key}@${Math.floor(t / 60_000)}`;
    const existing = map.get(id);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      if (!existing.timezone && extra.timezone) Object.assign(existing, { at, ...extra });
      if (code) {
        if (!existing.codes?.includes(code.raw)) existing.codes = [...(existing.codes || []), code.raw];
        // A DCSA code names the row; the carrier alias is listed in `codes`.
        if (code.isSpec) Object.assign(existing, { labelVi, noteVi: extra.noteVi ?? existing.noteVi });
      }
      return;
    }
    const entry: DeadlineEntry = { key, labelVi, at, ...extra, ...(code ? { codes: [code.raw] } : {}), sources: [source], kind, isPast: t < now };
    map.set(id, entry);
    instants.set(entry, t);
  };

  // Unknown carrier codes are kept (raw, "mã của hãng"); nothing is invented for
  // codes the carrier did not send (e.g. no STA/SPA on a lane → no row).
  for (const c of schedule.cutOffs || []) {
    // Legacy snapshots carry only the short uiCode (no dcsaCode): label it as before.
    const raw = (c.dcsaCode || '').toUpperCase();
    const resolved = raw ? resolveCutOffCode(raw) : undefined;
    const dict = resolved?.kind === 'DCSA' ? SCHEDULE_CUTOFF_DICTIONARY[raw] : undefined;
    const labelVi = resolved && resolved.kind !== 'DCSA' ? resolved.labelVi : cutOffLabelVi(c.code, c.dcsaCode) || c.name;
    add(resolved?.uiCode || c.code, labelVi, c.timestamp, 'Lịch tàu', 'CUTOFF', {
      timezone: c.timezone,
      noteVi: dict ? `${dict.specName} — ${dict.definitionVi}` : resolved?.definitionVi || c.standardDefinition,
    }, raw ? { raw, isSpec: resolved?.kind === 'DCSA' } : undefined);
  }
  if (offer) {
    add('FCL', OFFER_DEADLINE_LABELS.FCL, offer.cutOffDateTime, 'Báo giá', 'CUTOFF');
    add('DOC', OFFER_DEADLINE_LABELS.DOC, offer.documentationClosureDateTime, 'Báo giá', 'CUTOFF');
    add('VGM', OFFER_DEADLINE_LABELS.VGM, offer.verifiedGrossMassDateTime, 'Báo giá', 'CUTOFF');
    add('OFFER', 'Hạn dùng báo giá', offer.offerValidTo, 'Báo giá', 'OFFER_VALIDITY');
  }
  const itinerarySource = schedule.routeSource === 'PRICES' ? 'Báo giá' : 'Lịch tàu';
  add('ETD', `Tàu chạy (ETD) · ${schedule.pol.name}`, schedule.etd, itinerarySource, 'DEPARTURE', { timezone: schedule.etdTimezone });
  add('ETA', `Tàu đến (ETA) · ${schedule.pod.name}`, schedule.eta, itinerarySource, 'ARRIVAL', { timezone: schedule.etaTimezone });

  return [...map.values()].sort((a, b) => instants.get(a)! - instants.get(b)!);
}

/**
 * Cut-off rows for one port call (e.g. a DCSA vessel-schedule transport call),
 * with the same rules as the timeline: carrier codes kept, an alias pair with
 * one instant collapsed, nothing invented.
 */
export function buildCutOffRows(
  cutOffs: CutOffMilestone[] | undefined,
  now: number = Date.now()
): DeadlineEntry[] {
  const callOnly = { cutOffs: cutOffs || [], pol: { name: '' }, pod: { name: '' }, etd: '', eta: '' } as unknown as ScheduleOption;
  return buildDeadlineTimeline(callOnly, undefined, now).filter((e) => e.kind === 'CUTOFF');
}

// -----------------------------------------------------------------------------
// Actionable guidance for carrier / validation errors (Prices ErrorReason + local codes)
// -----------------------------------------------------------------------------

export type GuidanceFix =
  | { kind: 'SET_DEPARTURE_FROM_TODAY'; days: number }
  /** Prices-only earliest departure (today + days); the Schedules date is kept. */
  | { kind: 'SET_PRICES_DEPARTURE'; days: number }
  | { kind: 'SHIFT_DATES'; days: number }
  | { kind: 'SET_PRODUCT'; product: QuoteProductType }
  | { kind: 'EDIT_FIELD'; field: 'cargoGrossWeightKg' | 'containerQuantity' | 'latestEta' };

export interface ErrorGuidance {
  actionVi: string;
  /** Edits the search filters only — the UI never re-submits a LIVE request by itself. */
  fix?: GuidanceFix;
  fixLabelVi?: string;
}

const GUIDANCE: Array<[RegExp, ErrorGuidance]> = [
  [/LIVE_NOT_REQUESTED$/, { actionVi: 'Bấm nút tra cứu khi đã chọn xong điều kiện (dùng 1 lượt API nếu chưa có kết quả còn hạn).' }],
  [/_LOCAL_(MIN_INTERVAL|DAILY_QUOTA|CARRIER_QUOTA)_GUARD$/, { actionVi: 'Chờ đến thời điểm được phép gọi tiếp (xem thanh hạn mức), hoặc dùng kết quả đã lưu.' }],
  [/CREDENTIALS_MISSING$|LIVE_QUOTATION_/, { actionVi: 'Cần quản trị viên cấu hình biến môi trường trên máy chủ.' }],
  // Carrier per-departure reason: that sailing is before / too close to the requested
  // earliest departure. Not the local +4-day rule — other departures stay valid.
  [/^DEPARTURE_DATE_TO_EARLY$/, { actionVi: 'Hãng không chào giá chuyến khởi hành trước hoặc quá sát ngày khởi hành sớm nhất đã yêu cầu — chọn chuyến khác đã có giá, hoặc tra lại với ngày muộn hơn.' }],
  [/^PRICES_OFFERS_EXPIRED$/, { actionVi: 'Giá LIVE chỉ dùng được khoảng 6 giờ — bấm "Làm mới" để tra lại (dùng 1 lượt).' }],
  [/^PRICES_DEPARTURE_TOO_SOON$/, {
    actionVi: 'Giá cần khởi hành từ hôm nay + 4 ngày; lịch tàu vẫn tra theo ngày đã chọn.',
    fix: { kind: 'SET_PRICES_DEPARTURE', days: 4 },
    fixLabelVi: 'Dùng ngày +4 cho giá',
  }],
  [/^(PRICES_HISTORICAL_OR_DEMO_DATE_IN_LIVE|DCSA_HISTORICAL_OR_DEMO_DATE_IN_LIVE)$/, {
    actionVi: 'Chọn ngày khởi hành từ hôm nay + 4 ngày trở đi.',
    fix: { kind: 'SET_DEPARTURE_FROM_TODAY', days: 4 },
    fixLabelVi: 'Dời ngày đi sang +4 ngày',
  }],
  [/^PRICES_DATE_WINDOW_EXCEEDED$/, { actionVi: 'Hạn ETA gửi Prices tối đa 42 ngày sau ngày khởi hành.', fix: { kind: 'EDIT_FIELD', field: 'latestEta' }, fixLabelVi: 'Sửa hạn ETA' }],
  [/^PRICES_MISSING_LIVE_CARGO_WEIGHT$|^PRICES_INVALID_CARGO_WEIGHT$/, { actionVi: 'Nhập trọng lượng hàng thực tế.', fix: { kind: 'EDIT_FIELD', field: 'cargoGrossWeightKg' }, fixLabelVi: 'Nhập trọng lượng' }],
  [/^PRICES_MISSING_LIVE_CONTAINER_QUANTITY$|^PRICES_INVALID_EQUIPMENT_UNITS$/, { actionVi: 'Chọn số lượng container thực tế (1–20).', fix: { kind: 'EDIT_FIELD', field: 'containerQuantity' }, fixLabelVi: 'Chọn số lượng' }],
  [/^(USER_UNKNOWN|PRICES_MISSING_LIVE_CUSTOMER_IDENTIFIER|PRICES_INVALID_CUSTOMER_IDENTIFIER)$/, { actionVi: 'Tài khoản Hapag-Lloyd do máy chủ cấu hình (HAPAG_LLOYD_CUSTOMER_IDENTIFIER) chưa hợp lệ — báo quản trị hệ thống kiểm tra.' }],
  [/^CAPACITY$/, { actionVi: 'Hết chỗ cho lựa chọn này — thử khung ngày tuần sau.', fix: { kind: 'SHIFT_DATES', days: 7 }, fixLabelVi: 'Dời sang tuần sau' }],
  [/^(SOC_PROHIBITED_FOR_SPOT|QQS_CAN_NOT_BE_OFFERED_FOR_LIGHT_USER|COMMODITY_PROHIBITED_FOR_REEFER_AND_SPOT)$/, { actionVi: 'Không áp dụng giá Spot cho trường hợp này — chỉ tra giá Quick Quotes.', fix: { kind: 'SET_PRODUCT', product: 'QUICK_QUOTES' }, fixLabelVi: 'Chỉ lấy Quick Quotes' }],
  [/^BUSINESS_HTTP_409$/, { actionVi: 'Hãng từ chối vì lý do nghiệp vụ (409) — kiểm tra điều kiện hàng/ngày, hoặc liên hệ sales Hapag-Lloyd kèm mã tra cứu.' }],
  [/^(MISSING_PERMISSIONS)$/, { actionVi: 'Tài khoản chưa được cấp quyền sản phẩm này — liên hệ quản trị viên cổng Hapag-Lloyd.' }],
  [/^(TECHNICAL_ERROR|.*NETWORK_ERROR|.*TIMEOUT|.*HTTP_5\d\d)$/, { actionVi: 'Lỗi tạm thời phía hãng/mạng — thử lại sau ít phút (mỗi lần thử dùng 1 lượt).' }],
  [/^(RESTRICTIONS|CAN_NOT_BE_OFFERED|DANGEROUS_GOODS_RESTRICTION|IN_GAUGE_PROHIBITED|JONES_ACT|INLAND_UNAVAILABLE|INLAND_RESTRICTIONS|OPTIMIZED_ROUTING|NO_ROUTE_FOR_EQUIPMENT|MISSING_INFORMATION)$/, { actionVi: 'Không báo giá tự động được — liên hệ bộ phận sales Hapag-Lloyd kèm mã tra cứu.' }],
];

export function getErrorGuidance(code?: string, now: number = Date.now()): ErrorGuidance | undefined {
  if (!code) return undefined;
  const found = GUIDANCE.find(([re]) => re.test(code))?.[1];
  if (found?.fix?.kind === 'SET_PRICES_DEPARTURE') {
    const date = new Date(now + found.fix.days * DAY_MS).toISOString().slice(0, 10);
    return { ...found, fixLabelVi: `Dùng ${date.slice(8, 10)}/${date.slice(5, 7)} cho giá` };
  }
  return found;
}

function addDaysYmd(ymd: string, days: number): string {
  const t = Date.parse(`${ymd.slice(0, 10)}T00:00:00Z`);
  return new Date((Number.isFinite(t) ? t : Date.now()) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Applies a guidance fix to the filters (EDIT_FIELD returns filters unchanged — the UI focuses the field). */
export function applyGuidanceFix(
  filters: PlannerSearchFilters,
  fix: GuidanceFix,
  now: number = Date.now()
): PlannerSearchFilters {
  if (fix.kind === 'SET_PRICES_DEPARTURE') {
    const today = new Date(now).toISOString().slice(0, 10);
    return { ...filters, pricesEarliestDeparture: addDaysYmd(today, fix.days) };
  }
  if (fix.kind === 'SET_DEPARTURE_FROM_TODAY') {
    const from = new Date(now + fix.days * DAY_MS).toISOString().slice(0, 10);
    const span = filters.etdTo && filters.etdFrom ? Math.max(1, (toTime(filters.etdTo) - toTime(filters.etdFrom)) / DAY_MS) : 16;
    return { ...filters, isUsingDemoSnapshotDefaults: false, etdFrom: from, etdTo: addDaysYmd(from, span) };
  }
  if (fix.kind === 'SHIFT_DATES') {
    return {
      ...filters,
      isUsingDemoSnapshotDefaults: false,
      etdFrom: filters.etdFrom && addDaysYmd(filters.etdFrom, fix.days),
      etdTo: filters.etdTo && addDaysYmd(filters.etdTo, fix.days),
      latestEta: filters.latestEta && addDaysYmd(filters.latestEta, fix.days),
    };
  }
  if (fix.kind === 'SET_PRODUCT') return { ...filters, quoteProductFilter: fix.product };
  return filters;
}

// -----------------------------------------------------------------------------
// Data source / freshness label (shared by every result list)
// -----------------------------------------------------------------------------

export function describeDataSource(
  mode: CarrierIntegrationMode | undefined,
  freshness?: { origin: 'NETWORK' | 'CACHE' | 'NOT_REQUESTED'; fetchedAt?: string; expiresAt?: string },
  now: number = Date.now()
): { labelVi: string; tone: InsightTone } {
  if (mode !== 'LIVE') return { labelVi: 'DEMO', tone: 'info' };
  if (!freshness) return { labelVi: 'LIVE · chưa có dữ liệu', tone: 'warning' };
  if (freshness.origin === 'NOT_REQUESTED') return { labelVi: 'LIVE · chưa tra cứu', tone: 'warning' };
  const age = freshness.fetchedAt ? now - Date.parse(freshness.fetchedAt) : 0;
  const ageVi = age < 60_000 ? 'vừa xong' : `${formatDurationVi(age)} trước`;
  return freshness.origin === 'CACHE'
    ? { labelVi: `LIVE · đã lưu ${ageVi}`, tone: 'info' }
    : { labelVi: `LIVE · cập nhật ${ageVi}`, tone: 'success' };
}

// -----------------------------------------------------------------------------
// AI recommendation (deterministic): every number comes from computed data.
// The Copilot may explain it, but never produces its own figures.
// -----------------------------------------------------------------------------

export interface RouteRecommendation {
  schedule: ScheduleOption;
  rate: MatchedScheduleRate | null;
  headlineVi: string;
  reasonsVi: string[];
  risks: InsightFlag[];
  nextDeadline?: DeadlineEntry;
}

export function buildRouteRecommendation(
  intelligence: RouteIntelligenceSummary,
  matchRate: (schedule: ScheduleOption) => MatchedScheduleRate | null,
  now: number = Date.now()
): RouteRecommendation | null {
  const pick =
    intelligence.recommendedOption ||
    intelligence.earliestEtaOption;
  if (!pick) return null;
  const rate = matchRate(pick);
  // An expired offer never earns price-based praise (it can no longer be used).
  const rateExpired = rate ? getOfferValidity(rate.offer, now).state === 'EXPIRED' : false;
  const reasons: string[] = [];
  if (intelligence.bestBalanceOption?.id === pick.id && rate && comparableOfferScope(rate.offer, rate.breakdown) && !rateExpired) {
    reasons.push('Cân bằng tốt nhất giữa giá so sánh được và thời gian đến');
  }
  if (intelligence.lowestPriceOption?.id === pick.id && !rateExpired) reasons.push('Giá so sánh thấp nhất');
  if (intelligence.earliestEtaOption?.id === pick.id) reasons.push('Đến sớm nhất');
  if (intelligence.shortestTransitOption?.id === pick.id) reasons.push(`Transit ngắn nhất (${pick.transitDays} ngày)`);
  if (intelligence.priority === 'EARLIEST_ETD' && Number.isFinite(Date.parse(pick.etd.split(' ')[0]))) reasons.push('Khởi hành sớm nhất');
  if (
    intelligence.fewestTransshipmentOption?.id === pick.id &&
    transshipmentCountOf(pick) !== undefined &&
    pick.transshipmentCount! > 0
  )
    reasons.push(`Ít chuyển tải nhất (${pick.transshipmentCount} lần)`);
  if (transshipmentCountOf(pick) === 0)
    reasons.push("Đi thẳng, không chuyển tải");
  const overdue = intelligence.nonCompliantOptions.find((n) => n.option.id === pick.id);
  if (intelligence.hasEtaDeadline === true && scheduleDayTime(pick.eta) !== undefined && !overdue && intelligence.compliantOptions.some((c) => c.id === pick.id)) {
    reasons.push('Kịp hạn ETA yêu cầu');
  }
  const risks = rate ? getOfferRiskFlags(rate.offer, rate.breakdown, now) : [];
  if (overdue) {
    risks.unshift({
      code: 'ETA_OVERDUE',
      tone: 'danger',
      labelVi: `Trễ hạn ETA ${overdue.daysOverdue} ngày`,
      detailVi: 'Không có phương án nào kịp hạn ETA; đây là phương án theo tiêu chí ưu tiên hiện tại.',
    });
  }
  const nextDeadline = buildDeadlineTimeline(pick, rate?.offer, now).find(
    (e) => !e.isPast && e.kind === 'CUTOFF'
  );
  // regression case: never headline the partial subtotal as "the price".
  const sea = rate ? summarizeOfferPrice(rate.breakdown).oceanFreightAmount : undefined;
  const price = rate
    ? `${rateExpired ? 'giá đã hết hạn · ' : ''}${sea !== undefined && sea !== rate.unitPrice ? `SEA ${sea.toLocaleString('en-US')} ${rate.currency} · ` : ''}phần ${rate.currency}/${rate.equipmentType} ${rate.unitPrice.toLocaleString('en-US')} (chưa all-in)`
    : 'chưa có giá khớp';
  return {
    schedule: pick,
    rate,
    headlineVi: `${pick.motherVessel} · ${pick.carrierName} · ${formatTransitDays(pick.transitDays)} · ${price}`,
    reasonsVi: reasons.length
      ? reasons
      : ["Phương án phù hợp nhất với bộ lọc hiện tại"],
    risks,
    nextDeadline,
  };
}

// -----------------------------------------------------------------------------
// Customer quotation draft (selling price = carrier price + markup). Text only:
// never creates an official carrier Quotation.
// -----------------------------------------------------------------------------

export interface CustomerQuoteDraft {
  sellUnitPrice: number;
  sellTotal: number;
  currency: string;
  subjectLine: string;
  body: string;
  warningsVi: string[];
}

export function buildCustomerQuoteDraft(input: {
  schedule: ScheduleOption;
  rate: MatchedScheduleRate;
  markupPerContainer: number;
  lang: 'vi' | 'en';
  customerName?: string;
  validity?: OfferValidity;
  formatDate: (value: string) => string;
}): CustomerQuoteDraft {
  const { schedule, rate, lang, customerName, formatDate } = input;
  const validity = input.validity ?? getOfferValidity(rate.offer);
  const markup = Math.max(0, Number(input.markupPerContainer) || 0);
  const sellUnitPrice = Math.round((rate.unitPrice + markup) * 100) / 100;
  const sellTotal = Math.round(sellUnitPrice * rate.quantity * 100) / 100;
  const money = (n: number) => `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${rate.currency}`;
  const expiresAt = getOfferValidity(rate.offer).expiresAt;
  const validUntil = expiresAt ? formatDate(expiresAt) : lang === 'vi' ? 'Chưa xác định' : 'Not provided';
  const via = formatTransshipment(schedule, lang);

  const warningsVi: string[] = [];
  if (!comparableOfferScope(rate.offer, rate.breakdown)) {
    warningsVi.push(`Giá chưa đầy đủ để chào trọn gói: ${rate.incomparabilityReason || 'thiếu phụ phí hoặc khác tiền tệ'}.`);
  }
  if (validity?.state === 'EXPIRED') warningsVi.push('Giá gốc đã hết hiệu lực — tra cứu lại trước khi gửi khách.');
  if (hasGriRisk(rate.breakdown)) warningsVi.push('Cước biển có thể tăng theo GRI — nên ghi chú cho khách.');
  if (rate.offer.sourceMode !== 'LIVE') warningsVi.push('Đang dùng giá DEMO — không gửi cho khách thật.');

  const subjectLine =
    lang === 'vi'
      ? `Báo giá cước biển ${schedule.pol.name} → ${schedule.pod.name} · ${rate.quantity}×${rate.equipmentType}`
      : `Ocean freight quotation ${schedule.pol.name} → ${schedule.pod.name} · ${rate.quantity}x${rate.equipmentType}`;

  const body =
    lang === "vi"
      ? [
          `Kính gửi ${customerName || "Quý khách"},`,
          "",
          `GFL Intelligence Community Edition xin gửi báo giá cước biển cho lô hàng ${schedule.pol.name} → ${schedule.pod.name}:`,
          "",
          `• Hãng tàu: ${schedule.carrierName} · Tàu ${schedule.motherVessel} ${schedule.motherVoyage}`,
          `• ETD ${formatDate(schedule.etd)} → ETA ${formatDate(schedule.eta)} · ${formatTransitDays(schedule.transitDays)} (${via})`,
          `• Đơn giá: ${money(sellUnitPrice)} / ${rate.equipmentType}`,
          `• Tổng ${rate.quantity} cont: ${money(sellTotal)}`,
          `• Điều kiện: ${schedule.serviceMode}${rate.offer.commodityGroup ? ` · Hàng ${rate.offer.commodityGroup}` : ""}`,
          `• Hiệu lực báo giá đến: ${validUntil}`,
          ...(hasGriRisk(rate.breakdown)
            ? ["• Lưu ý: cước biển có thể điều chỉnh theo GRI của hãng tàu."]
            : []),
          "",
          "Báo giá chưa bao gồm phí địa phương và các phụ phí phát sinh ngoài danh mục trên. Vui lòng phản hồi để GFL giữ chỗ.",
          "",
          "Trân trọng,",
          "GFL — Connect friends",
        ].join("\n")
      : [
          `Dear ${customerName || "Customer"},`,
          "",
          `GFL Intelligence Community Edition is pleased to quote ocean freight ${schedule.pol.name} → ${schedule.pod.name}:`,
          "",
          `• Carrier: ${schedule.carrierName} · Vessel ${schedule.motherVessel} ${schedule.motherVoyage}`,
          `• ETD ${formatDate(schedule.etd)} → ETA ${formatDate(schedule.eta)} · ${formatTransitDays(schedule.transitDays, "en")} (${via})`,
          `• Rate: ${money(sellUnitPrice)} per ${rate.equipmentType}`,
          `• Total ${rate.quantity} containers: ${money(sellTotal)}`,
          `• Terms: ${schedule.serviceMode}${rate.offer.commodityGroup ? ` · Commodity ${rate.offer.commodityGroup}` : ""}`,
          `• Valid until: ${validUntil}`,
          ...(hasGriRisk(rate.breakdown)
            ? ["• Note: ocean freight is subject to carrier GRI."]
            : []),
          "",
          "Local charges and surcharges not listed above are excluded. Please confirm so we can secure space.",
          "",
          "Best regards,",
          "GFL — Connect friends",
        ].join("\n");

  return { sellUnitPrice, sellTotal, currency: rate.currency, subjectLine, body, warningsVi };
}
