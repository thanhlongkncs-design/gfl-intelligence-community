/** Read-only presentation of stored operational facts; never a source of business rules. */
import { isCommercialActionRequest } from "./aiGrounding.ts";
import type { GroundedOptionFact } from "./aiGrounding.ts";
import { parseExtractedQuantity } from "./intelligence.ts";
import type { OperationalCopilotRefs } from "./operations.ts";
import type { ScheduleChangeResult } from "./scheduleMonitoring.ts";
import type {
  EquipmentRateBreakdown,
  MonitoringRecord,
  ExtractedEmailFields,
  PlannerSearchFilters,
  ScheduleOption,
  SavedCarrierQuotation,
} from "./types.ts";
import {
  getLifecycleStatusMeta,
  isAlertApplicableToRecord,
  isRecordActivelyMonitored,
} from "./oceanDomain.ts";
import type { ShipmentSituation } from "./tracking.ts";
import {
  shipmentSituationLines,
  summarizeShipmentSituation,
} from "./trackingPresentation.ts";

const labels: Record<string, string> = {
  SAVED: "Đã lưu yêu cầu",
  ITINERARY: "Theo dõi hành trình",
  ACTIVE: "Đang theo dõi",
  PAUSED: "Tạm dừng",
  CLOSED: "Đã đóng",
  OPEN: "Cần xem xét",
  REVIEWED: "Đã xem xét",
  RESOLVED: "Đã xử lý",
  PENDING: "Chờ kiểm tra",
  RUNNING: "Đang kiểm tra",
  SUCCEEDED: "Đã kiểm tra",
  DONE: "Đã kiểm tra",
  FAILED: "Kiểm tra chưa thành công",
  RETRY: "Chờ thử lại",
  ON_SCHEDULE: "Lịch không đổi",
  DELAYED: "ETA muộn hơn",
  EARLIER: "ETA sớm hơn",
  SCHEDULE_CHANGED: "Lịch dự kiến thay đổi",
  CHECK_REQUIRED: "Cần đối chiếu thêm",
  NOT_IN_SERVICE_SCHEDULE: "Chưa tìm thấy trong lịch dịch vụ",
  VOYAGE_NOT_FOUND: "Chưa tìm thấy chuyến",
  PORT_CALL_MISSING: "Thiếu thông tin ghé cảng",
  NEW_MATCHING_SCHEDULE: "Có lịch phù hợp mới",
  PRICE_AVAILABLE: "Đã có giá",
  PRICE_INCREASED: "Giá tăng",
  PRICE_DECREASED: "Giá giảm",
  PRICE_UNAVAILABLE: "Không còn giá",
  PRICE_STRUCTURE_CHANGED: "Cấu trúc giá thay đổi",
  PRICE_COMPONENTS_CHANGED: "Chi tiết giá thay đổi",
  PRICE_BETTER_ALTERNATIVE: "Có phương án rẻ hơn",
  PRICE_OFFER_EXPIRED: "Giá đã hết hiệu lực",
  CUTOFF_CHANGED: "Đổi hạn chót",
  CUTOFF_APPROACHING: "Sắp đến hạn chót",
  VESSEL_VOYAGE_CHANGED: "Đổi tàu/chuyến",
  CHECKED: "Đã kiểm tra",
  NO_CHANGE: "Chưa có thay đổi",
  NO_DATA: "Chưa đủ dữ liệu",
  ERROR: "Chưa thể đối chiếu",
  ROUTE_REQUIREMENT: "Theo dõi tuyến",
  SAVED_SCHEDULE: "Theo dõi lịch đã lưu",
  SHIPMENT: "Theo dõi lô hàng",
  DRAFT: "Bản nháp",
  CONFIRMED: "Đã xác nhận",
};
export function operationalLabel(value?: string | null): string {
  if (!value) return "Chưa xác định";
  return (
    labels[value] ||
    (/^(SEARCHING|ACTIVE_SEARCH|WATCHING|SAVED_WATCH|BOOKED|IN_TRANSIT|ARRIVED|DELIVERED|COMPLETED|CANCELLED)$/.test(
      value,
    )
      ? getLifecycleStatusMeta(value).labelVi
      : "Cần đối chiếu")
  );
}
export function operationalSourceLabel(mode?: string | null): string {
  if (mode === "MOCK" || mode === "TEST" || mode?.includes("DEMO"))
    return "TEST/MOCK · dữ liệu mô phỏng";
  if (mode === "LIVE") return "Nguồn LIVE đã lưu · cần kiểm tra thời điểm";
  if (mode === "MIXED")
    return "Nguồn kết hợp đã lưu · kiểm tra chế độ từng bản ghi";
  if (mode === "MANUAL" || mode === "STAFF" || mode === "STAFF_INPUT")
    return "Nhân viên nhập";
  if (mode === "SAVED_EVIDENCE") return "Nguồn tra cứu đã lưu";
  return "Hồ sơ nội bộ";
}
/** Conversation identity follows saved source selectors, never Planner display preferences. */
export const quotationStatusLabel = {
  CREATED: 'Đã lưu xác nhận hãng',
  UNKNOWN: 'Chưa rõ kết quả · cần đối soát',
  IN_PROGRESS: 'Đang xử lý · không gửi lại',
  REJECTED: 'Yêu cầu chưa được tạo',
};
export function operationalContextKey(refs: OperationalCopilotRefs): string {
  return JSON.stringify(Object.fromEntries(Object.entries(refs)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))));
}
type ContextSelector = keyof OperationalCopilotRefs;

// resolveOperationalContext enriches saved threads with links from the selected record.
// Only accept extra selectors reachable through those links, not unrelated context.
const resolvedLinks: Partial<Record<ContextSelector, readonly ContextSelector[]>> = {
  alertId: ["monitorId", "observationId"],
  observationId: ["monitorId"],
  monitorId: ["shipmentId", "customerId", "searchId", "rfqId"],
  shipmentId: ["customerId", "quoteRevisionId"],
  quoteRevisionId: ["customerId", "searchId", "rfqId", "rfqVersion"],
  searchId: ["customerId", "rfqId", "rfqVersion"],
  rfqId: ["customerId", "rfqVersion"],
};

export function operationalContextMatches(
  selected: OperationalCopilotRefs,
  saved: OperationalCopilotRefs,
): boolean {
  const selectedKeys = (Object.keys(selected) as ContextSelector[])
    .filter(key => selected[key] !== undefined);
  if (selectedKeys.some(key => selected[key] !== saved[key])) return false;
  const allowed = new Set(selectedKeys);
  // Set iteration visits links added along the way, including transitive ones.
  for (const key of allowed)
    for (const link of resolvedLinks[key] ?? []) allowed.add(link);
  return (Object.keys(saved) as ContextSelector[])
    .every(key => saved[key] === undefined || allowed.has(key));
}

export function operationalContextTitle(refs: OperationalCopilotRefs): string {
  if (refs.carrierQuotationId) return "Quotation hãng đang xem";
  return refs.alertId
    ? "Cảnh báo đang xem"
    : refs.observationId
      ? "Kết quả đối chiếu đang xem"
      : refs.monitorId
        ? "Theo dõi đang xem"
        : refs.shipmentId
          ? "Lô hàng đang xem"
          : refs.quoteRevisionId
            ? "Báo giá đang xem"
            : refs.rfqId
              ? "Yêu cầu khách hàng đang xem"
              : refs.searchId
                ? "Phương án vừa tra cứu"
                : refs.customerId
                  ? "Khách hàng đang xem"
                  : "Chọn hồ sơ và bấm Hỏi GFL AI";
}
/** Refuse developer dumps in the business surface. Original text stays in technical evidence. */
export function businessText(
  value: unknown,
  fallback = "Thông tin chi tiết nằm trong hồ sơ nguồn.",
): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  const text = value.trim();
  if (
    /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\{[\s\S]*[":]|\[[\s\S]*\{|<\/?[a-z][^>]*>|\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/|\/api\/|\b[a-z]+(?:_[a-z]+)+\b|\b(?:customerId|rfqId|rfqVersion|searchId|quoteRevisionId|shipmentId|monitorId|observationId|alertId|sourceMode|sourceProvider|baselineEta|baselineEtd|carrierServiceCode|dataKind|targetKind|createdAt|validUntil|legSequence)\b|\b[A-Z]{2,}_[A-Z_]+\b/.test(
      text,
    )
  )
    return fallback;
  return text;
}
export function hasUnitemizedRate(
  offer: Pick<EquipmentRateBreakdown, "charges">,
): boolean {
  return Boolean(offer.charges?.some((c) => c.code === "SIMULATED_LUMP_SUM"));
}
/** Same existing eligibility helpers used by the workspace and shell counters. */
type MonitorCounterRow = {
  state: string;
  shipment_status?: string;
  target_kind: string;
};
type AlertCounterRow = {
  state: string;
  monitor_state: string;
  shipment_status?: string;
  target_kind: string;
  result: { status?: string; legacy?: { category?: string } };
};
function counterRecord(
  state: string,
  shipmentStatus: string | undefined,
  kind: string,
) {
  return {
    lifecycleStatus:
      shipmentStatus ||
      (kind === "ROUTE_REQUIREMENT" ? "SEARCHING" : "WATCHING"),
    activeStatus: state,
  } as MonitoringRecord;
}
export function isOperationalAlertActionable(a: AlertCounterRow): boolean {
  return (
    a.state !== "RESOLVED" &&
    isAlertApplicableToRecord(
      a.result.status === "NEW_MATCHING_SCHEDULE" ||
        a.result.legacy?.category === "NEW_MATCHING_SCHEDULE"
        ? "NEW_MATCHING_SCHEDULE"
        : "ETA_CHANGED",
      counterRecord(a.monitor_state, a.shipment_status, a.target_kind),
    )
  );
}
export function monitoringCounts(
  monitors: MonitorCounterRow[],
  alerts: AlertCounterRow[],
) {
  return {
    active: monitors.filter((m) =>
      isRecordActivelyMonitored(
        counterRecord(m.state, m.shipment_status, m.target_kind),
      ),
    ).length,
    actionable: alerts.filter(isOperationalAlertActionable).length,
  };
}
export interface OperationalPresentation {
  /** Projected only from the server-resolved customer, never from the chat body. */
  customerName?: string;
  customerDraft?: { vi: string; en: string; sourceEn: string };
  draftLanguage?: "vi" | "en";
  title: string;
  sourceLabel: string;
  sections: Array<{ heading: string; items: string[] }>;
}
export interface OperationalSnapshot {
  dataKind: string;
  customerName?: string;
  carrierQuotation?: SavedCarrierQuotation;
  search?: {
    filters: PlannerSearchFilters;
    schedules: ScheduleOption[];
    offerCount: number;
    recordedAt: string;
    current: boolean;
    sourceMode: string;
  };
  rfq?: {
    subject: string;
    extracted: Partial<
      Pick<
        ExtractedEmailFields,
        "originLocode" | "destinationLocode" | "quantity" | "equipment"
      >
    >;
  };
  shipment?: {
    reference: string;
    status: string;
    pol_code: string;
    pod_code: string;
    booking_reference?: string | null;
  };
  quote?: {
    revision: number;
    issued_at?: unknown;
    calculation: {
      baseUnit: string;
      sellUnit: string;
      quantity: number;
      total: string;
      currency: string;
      markup?: string;
    };
    evidence: { validUntil?: string; sourceMode: string };
  };
  monitor?: {
    state: string;
    source: string;
    baseline: { baselineEta?: string; baselineEtaTimezone?: string };
  };
  observation?: {
    baseline: { baselineEta?: string; baselineEtaTimezone?: string };
    source_mode: string;
    result: Partial<ScheduleChangeResult>;
  };
  alert?: { state: string };
  /** Server-read T&T situation of the selected shipment (backend/tracking.ts). */
  tracking?: { situation: ShipmentSituation; now: number };
}
/** Customer correspondence uses structured stored facts, not translated UI strings or query-supplied facts. */
function buildCustomerDraft(
  s: OperationalSnapshot,
): NonNullable<OperationalPresentation["customerDraft"]> {
  const vi: string[] = [],
    en: string[] = [];
  const pol =
    s.shipment?.pol_code ||
    s.rfq?.extracted.originLocode ||
    s.search?.filters.polCode;
  const pod =
    s.shipment?.pod_code ||
    s.rfq?.extracted.destinationLocode ||
    s.search?.filters.podCode;
  if (pol && pod) {
    vi.push(
      `Theo hồ sơ đã lưu, tuyến vận chuyển là ${businessText(pol)} → ${businessText(pod)}.`,
    );
    en.push(
      `The route recorded in our file is ${businessText(pol)} → ${businessText(pod)}.`,
    );
  }
  const result = s.observation?.result;
  const oldEta =
    s.observation?.baseline?.baselineEta || s.monitor?.baseline?.baselineEta;
  if (result) {
    const hours = result.etaShiftHours;
    if (typeof hours === "number" && Number.isFinite(hours) && hours !== 0) {
      const n = Math.abs(hours),
        days = n % 24 === 0 ? n / 24 : undefined;
      vi.push(
        `ETA trong lịch đã lưu ${hours > 0 ? "muộn" : "sớm"} hơn ${n} giờ${days ? ` (${days} ngày)` : ""} so với mốc đối chiếu.`,
      );
      en.push(
        `The ETA in the saved schedule is ${n} ${n === 1 ? "hour" : "hours"}${days ? ` (${days} ${days === 1 ? "day" : "days"})` : ""} ${hours > 0 ? "later" : "earlier"} than the saved baseline.`,
      );
    }
    if (oldEta) {
      vi.push(`ETA mốc đã lưu: ${businessText(oldEta)}.`);
      en.push(`Previous recorded ETA: ${businessText(oldEta)}.`);
    }
    if (result.newEta) {
      vi.push(
        `ETA cập nhật trong nguồn đã lưu: ${businessText(result.newEta)}.`,
      );
      en.push(
        `Updated ETA in the saved source: ${businessText(result.newEta)}.`,
      );
    }
    if (!result.newEta) {
      vi.push("Chưa có ETA cập nhật đủ căn cứ để thông báo.");
      en.push("The saved record does not provide a supported updated ETA.");
    }
  } else if (s.quote) {
    const c = s.quote.calculation;
    vi.push(
      `Giá bán trong báo giá đã lưu là ${c.sellUnit} ${c.currency}/cont cho ${c.quantity} cont, tổng ${c.total} ${c.currency}.`,
    );
    en.push(
      `The selling rate in the saved quotation is ${c.sellUnit} ${c.currency} per container for ${c.quantity} containers, totaling ${c.total} ${c.currency}.`,
    );
    const expiry = s.quote.evidence.validUntil;
    vi.push(
      `Hạn giá nguồn đã lưu: ${expiry || "chưa được cung cấp"}; cần đối chiếu lại hiệu lực trước khi sử dụng.`,
    );
    en.push(
      `Recorded source-price validity: ${expiry || "not provided"}; please recheck validity before using this quotation.`,
    );
  } else {
    const quantity = s.rfq
      ? parseExtractedQuantity(s.rfq.extracted.quantity)
      : s.search?.filters.containerQuantity;
    const equipment =
      s.rfq?.extracted.equipment || s.search?.filters.equipmentType;
    if (quantity && equipment) {
      vi.push(`Lượng hàng đã lưu: ${quantity} × ${businessText(equipment)}.`);
      en.push(
        `Recorded cargo quantity: ${quantity} × ${businessText(equipment)}.`,
      );
    }
    vi.push(
      "Cần đối chiếu thông tin hàng hóa và phương án trước khi lập báo giá cho khách.",
    );
    en.push(
      "The cargo details and proposed schedule need to be checked before a customer quotation can be prepared.",
    );
  }
  const customer = businessText(s.customerName, "");
  const sourceEn =
    s.dataKind === "TEST"
      ? "TEST/MOCK — simulation data; not confirmation from a carrier."
      : "Stored internal source data — not a new confirmation from a carrier.";
  return {
    sourceEn,
    vi: [
      "Kính gửi Quý khách,",
      s.dataKind === "TEST"
        ? "TEST/MOCK: Dữ liệu mô phỏng, chưa có xác nhận từ hãng."
        : "Thông tin từ hồ sơ nội bộ đã lưu; chưa có xác nhận mới từ hãng.",
      ...vi,
      "Vui lòng đối chiếu lịch và thời điểm với hãng/đại lý trước khi thay đổi kế hoạch nhận hàng. Thông tin này không xác nhận giao hàng, booking hoặc cam kết của hãng.",
      "Trân trọng.",
    ].join("\n\n"),
    en: [
      customer ? `Dear ${customer} team,` : "Dear Customer,",
      sourceEn,
      ...en,
      "Please verify the schedule and applicable time zone with the carrier or agent before changing receiving plans. This update does not confirm delivery, a booking or any carrier commitment.",
      "Kind regards,",
    ].join("\n\n"),
  };
}

/** Only explicit stored fields become business facts. No model text or inferred itinerary/impact. */
export function buildOperationalPresentation(
  s: OperationalSnapshot,
): OperationalPresentation {
  const situation: string[] = [],
    finding: string[] = [],
    impact: string[] = [],
    next: string[] = [],
    limits: string[] = [];
  if (s.carrierQuotation) {
    const item = s.carrierQuotation;
    situation.push(`Quotation hãng ${item.quotation?.quotationNumber || 'chưa có mã xác nhận'} · ${quotationStatusLabel[item.status]}.`, `Tuyến ${item.preview.polCode || 'chưa rõ'} → ${item.preview.podCode || 'chưa rõ'} · ${item.preview.productLabel}.`);
    finding.push(`Hiệu lực Quotation: ${item.quotation?.validFrom || 'hãng chưa cung cấp'} → ${item.quotation?.validTo || 'hãng chưa cung cấp'}.`);
    next.push(item.status === 'UNKNOWN' || item.status === 'IN_PROGRESS' ? 'Đối soát trạng thái với hãng trước khi quyết định gửi yêu cầu khác.' : 'Mở Quotation đã lưu để xem bảng phí, VAS và điều kiện nguồn.');
    limits.push('Đây là bằng chứng đã lưu; không tự tạo lại, không phải booking, tổng all-in hay xác nhận giao PDF.');
  }
  if (s.customerName)
    situation.push(
      `Khách hàng: ${businessText(s.customerName, "Xem tên khách hàng trong hồ sơ nguồn")}.`,
    );
  if (s.shipment)
    situation.push(
      `Lô hàng ${businessText(s.shipment.reference, "đã chọn")} · ${operationalLabel(s.shipment.status)} (nhân viên ghi nhận) · ${s.shipment.pol_code} → ${s.shipment.pod_code}.`,
    );
  else if (s.rfq) {
    const r = s.rfq.extracted,
      quantity = parseExtractedQuantity(r.quantity);
    situation.push(
      `Yêu cầu: ${businessText(s.rfq.subject, "Yêu cầu đã lưu")} · ${r.originLocode || "Chưa rõ cảng đi"} → ${r.destinationLocode || "Chưa rõ cảng đến"} · ${quantity ? `${quantity} × ${r.equipment || "chưa rõ loại cont"}` : "Chưa có số lượng"}.`,
    );
    next.push(
      "Đối chiếu cảng, loại cont, số lượng và ngày đi với yêu cầu khách hàng.",
    );
  }
  if (s.search && !s.shipment && !s.quote) {
    const search = s.search,
      f = search.filters;
    situation.push(
      `Tra cứu đã lưu: ${f.polCode || "Chưa rõ cảng đi"} → ${f.podCode || "Chưa rõ cảng đến"} · ${f.containerQuantity ? `${f.containerQuantity} × ${f.equipmentType || "chưa rõ loại cont"}` : "Chưa có số lượng container"}.`,
    );
    finding.push(
      `${search.schedules.length} phương án lịch và ${search.offerCount} bản ghi giá trong lần tra cứu này.`,
    );
    for (const schedule of search.schedules.slice(0, 3)) {
      finding.push(
        `${businessText(schedule.vesselName || schedule.motherVessel, "Tàu chưa được cung cấp")} · ETD ${businessText(schedule.etd, "chưa rõ")} · ETA ${businessText(schedule.eta, "chưa rõ")} (lịch đã lưu).`,
      );
    }
    limits.push(
      `Ghi nhận lúc ${search.recordedAt}. ${search.current ? "Đã đối chiếu nguồn tra cứu nội bộ; cần kiểm tra hiệu lực từng giá trước khi dùng." : "Tra cứu đã quá hạn hoặc cấu hình nguồn đã đổi; không dùng giá cũ làm giá hiện tại."}`,
    );
    if (!s.rfq)
      limits.push(
        "Tra cứu này chưa liên kết yêu cầu/khách hàng hoặc lô hàng; chưa có thông tin để kết luận về các hồ sơ đó.",
      );
    if (!f.containerQuantity)
      limits.push("Chưa có số lượng nên chưa đủ dữ liệu để tính tổng báo giá.");
    next.push(
      "Chọn phương án và kiểm tra điều kiện hàng hóa, hiệu lực giá trước khi lập báo giá.",
    );
  }
  if (s.shipment && s.tracking) {
    const lines = shipmentSituationLines(
      summarizeShipmentSituation(s.tracking.situation, s.tracking.now),
    );
    situation.push(...lines.situation);
    finding.push(...lines.findings);
    limits.push(...lines.limits);
  }
  // With T&T the booking evidence line above already states what is (not) confirmed.
  if (s.shipment && !s.shipment.booking_reference && !s.tracking)
    limits.push(
      "Chưa ghi nhận mã booking; trạng thái nội bộ không xác nhận hãng đã nhận booking.",
    );
  if (s.quote && !s.alert && !s.observation) {
    const q = s.quote,
      c = q.calculation;
    situation.push(
      `Báo giá phiên bản ${q.revision} · ${q.issued_at ? "đã ghi nhận phát hành thủ công" : "bản nháp"}.`,
    );
    finding.push(
      `Giá nguồn ${c.baseUnit} ${c.currency}/cont; giá bán ${c.sellUnit} ${c.currency}/cont × ${c.quantity} cont = ${c.total} ${c.currency}.`,
      ...(c.markup !== undefined
        ? [`Cộng thêm ${c.markup} ${c.currency}/cont (từ phép tính đã lưu).`]
        : []),
    );
    limits.push(
      `Hạn giá nguồn đã lưu: ${q.evidence.validUntil || "chưa được cung cấp"}. Báo giá lịch sử không xác nhận giá hiện tại hoặc khách đã chấp nhận.`,
    );
  }
  if (s.monitor && !s.shipment)
    situation.push(`Theo dõi: ${operationalLabel(s.monitor.state)}.`);
  const result = s.observation?.result;
  if (result) {
    const shift = result.etaShiftHours;
    if (typeof shift === "number" && Number.isFinite(shift) && shift !== 0) {
      finding.push(
        `ETA ${shift > 0 ? "muộn" : "sớm"} hơn ${Math.abs(shift)} giờ${Math.abs(shift) % 24 === 0 ? ` (${Math.abs(shift) / 24} ngày)` : ""} so với mốc đã lưu.`,
      );
      const oldEta =
        s.observation?.baseline?.baselineEta ||
        s.monitor?.baseline?.baselineEta;
      if (oldEta) finding.push(`ETA mốc: ${businessText(oldEta)}.`);
      if (result.newEta)
        finding.push(`ETA mới trong nguồn: ${businessText(result.newEta)}.`);
      impact.push(
        "Thời điểm đến trong lịch đã thay đổi; cần rà soát kế hoạch nhận hàng dựa trên ETA mới.",
      );
      next.push(
        "Đối chiếu lại với hãng/đại lý trước khi thông báo ETA cho khách; ghi nhận kết quả xem xét cảnh báo.",
      );
    } else
      finding.push(
        `${operationalLabel(result.status)}. ${businessText(result.summaryVi, "Xem kết quả đối chiếu trong hồ sơ nguồn.")}`,
      );
  }
  if (s.alert) finding.push(`Cảnh báo: ${operationalLabel(s.alert.state)}.`);
  if (!finding.length)
    finding.push("Chưa có kết quả đối chiếu mới trong hồ sơ đã chọn.");
  if (!next.length)
    next.push(
      "Kiểm tra nguồn và thời điểm ghi nhận trước khi dùng thông tin để xử lý công việc.",
    );
  limits.push(
    s.dataKind === "TEST"
      ? "TEST/MOCK: mô phỏng để kiểm thử; không xác nhận giá hoặc sự kiện thực tế của hãng."
      : "Đối chiếu hồ sơ nội bộ đã lưu; trạng thái nhân viên nhập không phải xác nhận từ hãng.",
  );
  if (s.observation)
    limits.push(
      "Đối chiếu lịch không chứng minh lô hàng đã di chuyển hoặc khách đã nhận thông báo.",
    );
  return {
    customerName: s.customerName,
    customerDraft: buildCustomerDraft(s),
    title: s.carrierQuotation ? "Quotation hãng đã lưu" : s.alert
      ? "Tóm tắt cảnh báo"
      : s.shipment
        ? "Tóm tắt lô hàng"
        : s.quote
          ? "Tóm tắt báo giá"
          : s.search
            ? "Tóm tắt kết quả tra cứu"
            : "Tóm tắt hồ sơ",
    sourceLabel:
      s.dataKind === "TEST"
        ? operationalSourceLabel("MOCK")
        : operationalSourceLabel(
            s.carrierQuotation?.sourceMode || s.observation?.source_mode ||
              s.quote?.evidence.sourceMode ||
              s.monitor?.source ||
              s.search?.sourceMode,
          ),
    sections: [
      {
        heading: "Tình hình hiện tại",
        items: situation.length ? situation : ["Chưa chọn hồ sơ vận hành."],
      },
      { heading: "Điểm cần chú ý", items: finding },
      ...(impact.length
        ? [{ heading: "Ảnh hưởng cần xem xét", items: impact }]
        : []),
      { heading: "Bước tiếp theo", items: next },
      { heading: "Giới hạn nguồn", items: limits },
    ],
  };
}
export function formatOperationalPresentation(
  p: OperationalPresentation,
): string {
  return [
    p.title,
    p.sourceLabel,
    ...p.sections.map(
      (s) =>
        `${s.heading}\n${s.items.map((i) => `• ${businessText(i)}`).join("\n")}`,
    ),
  ].join("\n\n");
}

/** Short, server-authored answer; the complete projection remains available as evidence. */
export function conversationalOperationalReply(p: OperationalPresentation): string {
  // Drafts must retain their complete content and explicit UNSENT label.
  if (p.customerDraft && /nháp|Draft/.test(p.title)) return formatOperationalPresentation(p);
  const prose = (item: string) => businessText(item)
    .replace(/^Lô hàng (.+) · (.+) \(nhân viên ghi nhận\) · (.+)\.$/,
      "Theo hồ sơ nội bộ, lô hàng $1 được nhân viên ghi nhận là $2, trên tuyến $3.")
    .replace(/^T&T \(([^)]+)\): /, "Theo T&T đã lưu ($1), ");
  const relevant = p.sections.filter(s => s.heading !== "Giới hạn nguồn");
  const paragraphs = relevant.slice(0, 1).map(s =>
    s.items.map(prose).join(" "),
  ).filter(Boolean);
  // Operational findings are already bounded by the projection. Keep their
  // dates, container scope and destination plan together instead of truncating.
  const supporting = relevant.slice(1).flatMap(s =>
    s.heading === "Bước tiếp theo" ? s.items.slice(0, 1) : s.items,
  );
  if (supporting.length) paragraphs.push(supporting.map(prose).join(" "));
  const limits = p.sections.find(s => s.heading === "Giới hạn nguồn");
  if (limits?.items.length) paragraphs.push([...new Set(limits.items)].map(i => businessText(i)).join(" "));
  return paragraphs.join("\n\n") || "Chưa có đủ dữ kiện trong hồ sơ đã chọn để trả lời câu hỏi này.";
}

const foldQuestion = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d");
/** Last explicit, non-negated supported language wins; no translation of raw source prose. */
function requestedDraftLanguage(query: string): "vi" | "en" {
  const q = foldQuestion(query);
  let language: "vi" | "en" = "vi";
  for (const match of q.matchAll(/tieng anh|english|tieng viet|vietnamese/g)) {
    if (
      /(?:khong(?: dung| viet| soan| bang)?|not(?: in)?|do not use)\s*$/.test(
        q.slice(0, match.index),
      )
    )
      continue;
    language = /anh|english/.test(match[0]) ? "en" : "vi";
  }
  return language;
}

/** Select relevant stored facts without turning the question/history into evidence. */
export function answerOperationalQuestion(
  p: OperationalPresentation,
  query: string,
  verifiedSearchOptions: Array<
    Pick<GroundedOptionFact, "vessel" | "rate">
  > = [],
): OperationalPresentation {
  // Only the server's existing grounding validation supplies these rates, never raw offers or browser facts.
  const prices = verifiedSearchOptions
    .flatMap((o) =>
      o.rate
        ? [
            `Giá nguồn ${o.rate.unitPrice} ${o.rate.currency}/cont × ${o.rate.quantity} cont = ${o.rate.totalPrice} ${o.rate.currency} (chỉ phần phí theo container; không phải all-in) · ${o.rate.equipmentType} · ${businessText(o.vessel, "Tàu đã tra cứu")} (tra cứu đã lưu); hạn nguồn ${businessText(o.rate.offerValidTo, "chưa được cung cấp")}${o.rate.comparable ? "" : "; phạm vi chưa đủ để so sánh trực tiếp"}.`,
          ]
        : [],
    )
    .slice(0, 3);
  if (prices.length)
    p = {
      ...p,
      sections: p.sections.map((s) =>
        s.heading === "Điểm cần chú ý"
          ? { ...s, items: [...s.items, ...prices] }
          : s,
      ),
    };
  const q = foldQuestion(query);
  const section = (heading: string) =>
    p.sections.find((s) => s.heading === heading);
  const limits = section("Giới hạn nguồn")!;
  const finding = section("Điểm cần chú ý")!;
  const next = section("Bước tiếp theo")!;
  let title: string, sections: OperationalPresentation["sections"];
  if (
    isCommercialActionRequest(query) ||
    /da giao|da nhan hang|cam ket|boi thuong|guarantee|delivered/.test(q) ||
    (/\b(send|issue|resolve)\b|gui (email|tin nhan)|phat hanh|dat booking|cap nhat trang thai/.test(
      q,
    ) &&
      !/soan|ban nhap|draft/.test(q))
  ) {
    title = "Giới hạn của yêu cầu";
    sections = [
      {
        heading: "Chưa thể xác nhận hoặc thực hiện",
        items: [
          "GFL AI chỉ đọc hồ sơ và gợi ý nội dung; không gửi email, phát hành báo giá hoặc thay đổi trạng thái.",
          "Hồ sơ hiện có chưa đủ bằng chứng để xác nhận sự kiện hoặc cam kết được yêu cầu.",
        ],
      },
      next,
      limits,
    ];
  } else if (
    /soan|viet.*(email|tin nhan|thu)|ban nhap.*(email|tin nhan|thu)|draft.*(email|message|letter)|(email|message|letter).*draft|write.*(email|message|letter)/.test(
      q,
    )
  ) {
    const language = requestedDraftLanguage(query);
    const english = language === "en";
    const draft = p.customerDraft;
    title = english
      ? "Draft customer message · UNSENT"
      : "Bản nháp tin nhắn cho khách";
    sections = [
      {
        heading: english
          ? "Suggested message · not sent"
          : "Nội dung gợi ý · chưa gửi",
        items: [
          draft
            ? draft[language]
            : english
              ? "Dear Customer,\n\nThe saved record does not contain enough detail for a supported customer update. Please check the source with the carrier or agent.\n\nKind regards,"
              : "Kính gửi Quý khách,\n\nVui lòng kiểm tra hồ sơ nguồn trước khi thông báo cho khách.\n\nTrân trọng.",
        ],
      },
      {
        heading: english ? "Source and limitations" : "Giới hạn nguồn",
        items: english
          ? [
              draft?.sourceEn ||
                "Stored internal data; not a new carrier confirmation.",
              "UNSENT: GFL AI has not sent this message. Staff must check and edit it before use; no delivery confirmation, promise or new price is implied.",
            ]
          : [
              ...limits.items,
              "CHƯA GỬI: GFL AI chưa gửi nội dung này. Nhân viên cần kiểm tra và sửa nội dung trước khi sử dụng.",
            ],
      },
    ];
    return {
      ...p,
      title,
      sections,
      draftLanguage: language,
      sourceLabel: english
        ? draft?.sourceEn || "Stored internal data"
        : p.sourceLabel,
    };
  } else if (
    /\bkhach hang\b.{0,60}\bla ai\b|\bai\b.{0,40}\bkhach hang\b|\b(?:ten|danh tinh|thong tin) (?:cua )?khach hang\b|\bwho\b.{0,40}\b(?:customer|client)\b|\b(?:customer|client) (?:name|identity)\b/.test(
      q,
    )
  ) {
    title = "Khách hàng trong hồ sơ đã lưu";
    sections = [
      p.customerName
        ? {
            heading: "Khách hàng đã liên kết",
            items: [
              `Khách hàng: ${businessText(p.customerName, "Xem tên khách hàng trong hồ sơ nguồn")}.`,
            ],
          }
        : {
            heading: "Chưa có liên kết khách hàng",
            items: [
              "Hồ sơ/tra cứu này chưa liên kết khách hàng đã lưu. Mở yêu cầu hoặc lô hàng có liên kết để đối chiếu danh tính; không suy ra tên từ dữ liệu dán thêm.",
            ],
          },
      limits,
    ];
  } else if (/tinh trang|hien tai|trang thai|hanh trinh|status|current|eta|du kien|khi nao|bao gio|when|arrival|den jeddah|chua.*xac nhan|con.*thieu|missing|unconfirmed|vay|con thong tin/.test(q)) {
    title = "Thông tin và giới hạn đã lưu";
    sections = [section("Tình hình hiện tại")!, finding,
      ...(section("Ảnh hưởng cần xem xét") ? [section("Ảnh hưởng cần xem xét")!] : []),
      ...(/nen|can (lam|kiem tra)|buoc tiep|next|recommend/.test(q) ? [next] : []), limits];
  } else if (
    /can (lam|kiem tra)|buoc tiep|hanh dong|xu ly|next (action|step|check)|what.*next/.test(
      q,
    )
  ) {
    title = "Các bước cần kiểm tra";
    sections = [
      next,
      { heading: "Căn cứ cho việc kiểm tra", items: finding.items.slice(0, 1) },
      limits,
    ];
  } else if (/\beta\b|cham|tre|delay|lich.*thay doi/.test(q)) {
    title = "Đối chiếu ETA trong hồ sơ";
    sections = [
      finding,
      ...(section("Ảnh hưởng cần xem xét")
        ? [section("Ảnh hưởng cần xem xét")!]
        : []),
      limits,
    ];
  } else if (/trang thai|hanh trinh|tuyen|cang|status|route/.test(q)) {
    title = "Thông tin hồ sơ đã lưu";
    sections = [section("Tình hình hiện tại")!, limits];
  } else if (
    /nguon|gioi han|hieu luc|han gia|source|evidence|validity|expiry/.test(q)
  ) {
    title = "Nguồn và giới hạn của hồ sơ";
    sections = [
      limits,
      {
        heading: "Cách đối chiếu",
        items: [
          "Mở hồ sơ nguồn để xem đúng bản ghi và phiên bản; dữ liệu nội bộ đã lưu không tự xác nhận thông tin LIVE mới từ hãng.",
        ],
      },
    ];
  } else if (
    /\bgia\b|bao gia|cong them|markup|quantity|so luong|\b(?:price|pricing|quotation|quote)\b/.test(
      q,
    )
  ) {
    title = "Thông tin giá và số lượng đã lưu";
    // These price facts are produced by the quotation projection above, not inferred from an alert.
    const prices = finding.items.filter((item) =>
      /^(Giá nguồn|Cộng thêm)/.test(item),
    );
    sections = [
      prices.length
        ? { ...finding, items: prices }
        : {
            heading: "Thông tin còn thiếu",
            items: [
              "Chưa có giá hoặc phép tính báo giá đủ căn cứ trong phần hồ sơ này. Cần đối chiếu phương án và hiệu lực giá trước khi báo khách.",
            ],
          },
      limits,
    ];
  } else if (/tom tat|summary|summari/.test(q)) {
    return {
      ...p,
      sections: p.sections.map((s) => ({ ...s, items: [...s.items] })),
    };
  } else {
    title = "Cần thêm bằng chứng cho câu hỏi này";
    sections = [
      {
        heading: "Thông tin còn thiếu",
        items: [
          "Hồ sơ đã chọn chưa đủ căn cứ để kết luận về yêu cầu này. Bạn có thể hỏi về ETA đã lưu, bước kiểm tra tiếp theo hoặc yêu cầu bản nháp tin nhắn.",
        ],
      },
      limits,
    ];
  }
  return { ...p, title, sections };
}
