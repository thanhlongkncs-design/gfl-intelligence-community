import type { RouteWatchCriteria } from "./routeWatch.ts";
/**
 * GFL AI Agent proposals — pure rules shared by the server and the chat UI.
 *
 * An AI turn may PROPOSE one action; nothing runs until a staff member confirms it.
 *  - SEARCH_OPTIONS: run the same carrier search as the Planner with proposed conditions.
 *  - WATCH_OPTION: watch one option of a search card the user already saw in this chat.
 *  - WATCH_EDIT: pause/resume or change settings of a watch already open in this chat
 *    (bound server-side to the thread's own `monitorId`, never guessed from text).
 *  - RFQ_ASSIGN_CUSTOMER / RFQ_EDIT: assign a customer to, or edit, a request already open
 *    in this chat (bound to the thread's own `rfqId`).
 *  - ALERT_RESOLVE: mark an alert already open in this chat reviewed/resolved (bound to
 *    the thread's own `alertId`).
 *
 * Every value is validated here; staff edits replace AI values and are recorded as STAFF.
 * AI quotes count as verified evidence only when found verbatim in text the server holds
 * (staff message or pasted text). Uncertain suggestions need
 * staff review before they can be used for a search or record update.
 */
import type { ContainerEquipmentType, DemoFreightRateOffer, PlannerSearchFilters, ScheduleOption } from "./types.ts";
import { PRICES_ALLOWED_DG_IMO_CLASSES } from "./carrierCore.ts";
import { isWellFormedUnlocode, normalizeUnlocode } from "./ports.ts";
import { buildShipmentOptions } from "./shipmentOptions.ts";
import { computeRouteIntelligence, emptyEmailFields, filterPlannerOptions, suggestRfqSubject } from "./intelligence.ts";
import type { ExtractedEmailFields } from "./types.ts";
import { PORT_MAP, matchApplicableRateForSchedule } from "./oceanDomain.ts";
import { reviewedRfqConfirmations, rfqReviewErrors } from "./operations.ts";
import type { Confirmations } from "./operations.ts";
import { MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES, validateWatchSettings, type PriceAlertMode } from "./watchSettings.ts";

/** Metadata for staff-confirmed proposals. Validation and execution stay in the proposal engine. */
export const AI_PROPOSAL_CAPABILITIES = {
  SEARCH_OPTIONS: {
    description: "khi người dùng muốn tìm phương án/lịch/giá cho một lô hàng (kể cả khi gửi email/tài liệu yêu cầu): điền các trường đọc được, mỗi trường kèm quote nguyên văn ngắn từ nguồn; đánh dấu UNCERTAIN nếu diễn giải còn mơ hồ, không đoán trường không có; cảng dùng UN/LOCODE. Với lịch tàu chọn SCHEDULES_ONLY, chỉ cần tuyến và điều kiện ngày nếu có. Với yêu cầu giá rõ ràng chọn WITH_PRICES; hỏi đúng thông tin còn thiếu (loại cont, số lượng, kg và hàng nguy hiểm hay không), không tự điền mặc định. Nếu khách tiếp tục cùng mục tiêu thì dùng thông tin họ đã cung cấp; giữ một thẻ cho hành động hiện tại, chỉ gộp các tùy chọn thuộc thẻ đó.",
    targets: [],
  },
  WATCH_OPTION: {
    description: "khi người dùng muốn theo dõi một phương án trên thẻ kết quả tra cứu (“chuyến thứ hai” = position 2); chỉ khi có agent_cards và số thứ tự rõ ràng, nếu không thì hỏi lại. Nếu người dùng cũng nói rõ ngưỡng báo giá (\"báo khi giá tăng quá 5%\"/\"notify if price increases by more than 5%\"), điền priceThresholdPct (0,1–50) và/hoặc priceAlertMode trong cùng đề xuất này; không tự đặt khi người dùng không nói số cụ thể.",
    targets: [],
  },
  WATCH_EDIT: {
    description: "cho mục theo dõi chuyến, lô hàng hoặc tuyến cũ (LEGACY_ROUTE) khi người dùng muốn tạm dừng/tiếp tục, đổi chu kỳ kiểm tra, hoặc đổi ngưỡng/chế độ báo giá của MỤC THEO DÕI đã xác định trong cuộc trò chuyện này (monitorId trong screen_context hoặc targetRecordId đã xác minh).",
    targets: ["watch"],
  },
  WATCH_ROUTE: {
    description: "theo dõi tuyến kể cả khi chưa tra cứu. CREATE cần polCode/podCode UN/LOCODE; dùng FIND_LOCATION nếu cần. ALL_NEW báo mọi chuyến mới và không gửi điều kiện. MATCH_NEW chỉ báo chuyến mới khớp toàn bộ điều kiện được yêu cầu. Khoảng một phía là hợp lệ: etd/eta (YYYY-MM-DD), transit (ngày), buyingRate (đơn giá mua mỗi container); chỉ hỏi năm khi chưa rõ. maxTransshipments=0 là đi thẳng; carriers là danh sách mã hãng. Giá mua cần ít nhất một giới hạn và loại tiền, loại/số lượng container; chỉ hỏi thông tin thực sự thiếu. productType mặc định ALL. Chuyển tần suất yêu cầu thành intervalMinutes (15–10080). EDIT/PAUSE/RESUME dùng cho SMART_ROUTE, STOP dùng cho SMART_ROUTE hoặc LEGACY_ROUTE. Các thao tác này cần monitorId trong screen_context hoặc targetRecordId của mục theo dõi đã xác minh. EDIT chỉ trả phần thay đổi, kể cả từng đầu của khoảng; null bỏ điều kiện hoặc một đầu khoảng. Không suy đoán thông tin chưa được cung cấp. Mỗi thay đổi xác nhận một lần.",
    targets: ["watch"],
  },
  RFQ_ASSIGN_CUSTOMER: {
    description: "khi người dùng nói rõ khách hàng của YÊU CẦU đã xác định (rfqId trong screen_context hoặc targetRecordId đã xác minh); customerNameHint chỉ là tên AI đọc được, nhân viên luôn tự chọn khách trên thẻ.",
    targets: ["rfq"],
  },
  RFQ_EDIT: {
    description: "khi người dùng sửa/bổ sung thông tin cho yêu cầu đã xác định (rfqId trong screen_context hoặc targetRecordId đã xác minh): cùng quy tắc trích dẫn như SEARCH_OPTIONS.",
    targets: ["rfq"],
  },
  ALERT_RESOLVE: {
    description: "khi người dùng nói đã xử lý/đã xem CẢNH BÁO đã xác định (alertId trong screen_context hoặc targetRecordId đã xác minh): luôn kèm note ngắn mô tả đã làm gì.",
    targets: ["alert"],
  },
  CUSTOMER_CREATE: {
    description: "khi người dùng muốn tạo khách hàng mới (không cần screen_context, đây là bản ghi mới): điền name, notes nếu có.",
    targets: [],
  },
  CUSTOMER_EDIT: {
    description: "khi sửa thông tin KHÁCH HÀNG đã xác định (customerId trong screen_context hoặc targetRecordId đã xác minh).",
    targets: ["customer"],
  },
  CONTACT_CREATE: {
    description: "khi thêm người liên hệ mới cho KHÁCH HÀNG đã xác định (customerId trong screen_context hoặc targetRecordId đã xác minh): name bắt buộc, email chỉ điền khi người dùng nói rõ.",
    targets: ["customer"],
  },
  RECORD_VISIBILITY: {
    description: "khi người dùng muốn ẩn khỏi danh sách hoặc khôi phục YÊU CẦU/LÔ HÀNG/MỤC THEO DÕI đã xác định (rfqId/shipmentId/monitorId trong screen_context hoặc targetRecordId đã xác minh); hidden mặc định true (ẩn), đặt false khi người dùng muốn khôi phục.",
    targets: ["rfq", "shipment", "watch"],
  },
  TRACKING_REFRESH: {
    description: "khi người dùng muốn làm mới dữ liệu T&T cho LÔ HÀNG đã xác định (shipmentId trong screen_context hoặc targetRecordId đã xác minh).",
    targets: ["shipment"],
  },
  RFQ_REVIEW_CONFIRM: {
    description: "khi người dùng nói yêu cầu đã xác định đủ thông tin và muốn đánh dấu đã rà soát (rfqId trong screen_context hoặc targetRecordId đã xác minh).",
    targets: ["rfq"],
  },
  QUOTE_CUSTOMER: {
    description: "khi người dùng muốn lập và phát hành báo giá chính thức cho khách hàng từ một phương án trên thẻ kết quả tra cứu (giống WATCH_OPTION: cần agent_cards và số thứ tự rõ ràng); customerNameHint chỉ là tên AI đọc được, nhân viên luôn tự chọn khách trên thẻ trước khi xác nhận; markup chỉ điền khi người dùng nói rõ một số tiền phụ thu.",
    targets: [],
  },
  SHIPMENT_CREATE: {
    description: "khi người dùng muốn ghi nhận LÔ HÀNG MỚI cho khách hàng (không cần screen_context): điền reference, polCode/podCode (UN/LOCODE), cargo, expectedEquipmentCount nếu có; customerNameHint như trên.",
    targets: [],
  },
  SHIPMENT_UPDATE: {
    description: "khi người dùng muốn sửa hàng hoá/số lượng/trạng thái của LÔ HÀNG đã xác định (shipmentId trong screen_context hoặc targetRecordId đã xác minh): chỉ sửa cargo/expectedEquipmentCount/status, không sửa booking hay tuyến; note ngắn mô tả thay đổi là bắt buộc.",
    targets: ["shipment"],
  },
} as const;
export type AiProposalKind = keyof typeof AI_PROPOSAL_CAPABILITIES;
export const AI_PROPOSAL_KINDS = Object.keys(AI_PROPOSAL_CAPABILITIES) as AiProposalKind[];
export type AiProposalStatus = "PROPOSED" | "EXECUTING" | "CONFIRMED" | "FAILED" | "UNCERTAIN" | "EXPIRED" | "DISMISSED";
/** Proposals are short-lived: a suggestion older than this must be asked again. */
export const PROPOSAL_TTL_MS = 2 * 60 * 60 * 1000;
/** A search card can be referenced ("chuyến thứ hai") while its result is this fresh. */
export const SEARCH_CARD_TTL_MS = 6 * 60 * 60 * 1000;

export const EQUIPMENT_TYPES: readonly ContainerEquipmentType[] = ["20GP", "40GP", "40HC"];
export const SEARCH_MODES = ["SCHEDULES_ONLY", "WITH_PRICES"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];
const SCHEDULE_FIELDS = ["polCode", "podCode", "etdFrom", "latestEta"] as const;

export const SEARCH_FIELDS = [
  "polCode",
  "podCode",
  "equipmentType",
  "containerQuantity",
  "cargoGrossWeightKg",
  "etdFrom",
  "latestEta",
  "isHazardous",
  "imoClass",
  "unNumber",
] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];
export const SEARCH_FIELD_LABEL_VI: Record<SearchField, string> = {
  polCode: "Cảng đi",
  podCode: "Cảng đến",
  equipmentType: "Loại cont",
  containerQuantity: "Số lượng",
  cargoGrossWeightKg: "Trọng lượng (kg)",
  etdFrom: "Khởi hành từ",
  latestEta: "Đến muộn nhất",
  isHazardous: "Hàng nguy hiểm",
  imoClass: "IMO",
  unNumber: "UN",
};

export interface SearchParams {
  /** Missing only on proposals saved before scope selection was introduced. */
  searchMode?: SearchMode;
  polCode?: string;
  podCode?: string;
  equipmentType?: ContainerEquipmentType;
  containerQuantity?: number;
  cargoGrossWeightKg?: number;
  etdFrom?: string;
  latestEta?: string;
  isHazardous?: boolean;
  imoClass?: string;
  unNumber?: string;
  /** Staff ticked "Tôi đã kiểm tra thông tin hàng". */
  cargoChecked?: boolean;
  /** Opt-in (off by default): also save the source as a customer request, customer assigned later. */
  saveAsRfq?: boolean;
}
export type EvidenceSource = "VERIFIED_TEXT" | "AI_UNVERIFIED" | "STAFF";
export interface FieldEvidence {
  source: EvidenceSource;
  quote?: string;
}
export type EvidenceMap = Partial<Record<string, FieldEvidence>>;

export interface WatchParams {
  /** The confirmed SEARCH_OPTIONS proposal whose card the user refers to. */
  searchProposalId: string;
  /** The stored search (gfl_searches) behind that card. */
  searchId: string;
  /** 1-based position on that card, as displayed; pinned to `scheduleId`. */
  position: number;
  scheduleId: string;
  /** The option as the card showed it (display only; the server re-reads the search). */
  option: OptionSummary;
  /** Watch the price too (only when the card had a price). */
  watchPrice: boolean;
  /** Price alert threshold (0.1–50%), only meaningful with watchPrice. Omitted keeps the account default. */
  priceThresholdPct?: number;
  /** Price alert mode, only meaningful with watchPrice. Omitted keeps the account default. */
  priceAlertMode?: PriceAlertMode;
}
/** A watch threshold/mode value validated through the same rule the manual settings form uses. */
export function normalizeWatchPriceSetting(
  field: "priceThresholdPct" | "priceAlertMode",
  raw: unknown,
): { value?: number | PriceAlertMode; error?: string } {
  if (raw === undefined || raw === null || raw === "") return {};
  const check = validateWatchSettings({ [field]: raw });
  if (!check.ok) return { error: check.error };
  return { value: check.value[field] };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (v: string) => {
  const date = new Date(`${v}T00:00:00Z`);
  return ISO_DATE.test(v) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === v;
};

/** Normalizes one search field; returns undefined for an empty value, or an error message. */
export function normalizeSearchField(field: SearchField, raw: unknown): { value?: unknown; error?: string } {
  if (raw === undefined || raw === null || raw === "") return {};
  switch (field) {
    case "polCode":
    case "podCode": {
      const code = normalizeUnlocode(raw);
      return isWellFormedUnlocode(code) ? { value: code } : { error: "Mã cảng phải là UN/LOCODE 5 ký tự." };
    }
    case "equipmentType": {
      const v = String(raw).trim().toUpperCase().replace(/\s+/g, "");
      const alias: Record<string, ContainerEquipmentType> = {
        "20GP": "20GP", "20DC": "20GP", "22GP": "20GP", "20'": "20GP",
        "40GP": "40GP", "40DC": "40GP", "42GP": "40GP",
        "40HC": "40HC", "40HQ": "40HC", "45GP": "40HC",
      };
      return alias[v] ? { value: alias[v] } : { error: "Loại cont chỉ gồm 20GP, 40GP, 40HC." };
    }
    case "containerQuantity": {
      const n = Number(raw);
      return Number.isInteger(n) && n >= 1 && n <= 20 ? { value: n } : { error: "Số lượng cont từ 1 đến 20." };
    }
    case "cargoGrossWeightKg": {
      const n = Number(raw);
      return Number.isInteger(n) && n > 0 && n <= 500_000 ? { value: n } : { error: "Trọng lượng phải là số kg dương." };
    }
    case "etdFrom":
    case "latestEta": {
      const v = String(raw).trim();
      return validDate(v) ? { value: v } : { error: "Ngày theo dạng YYYY-MM-DD." };
    }
    case "isHazardous":
      return typeof raw === "boolean" ? { value: raw } : { error: "Giá trị DG không hợp lệ." };
    case "imoClass": {
      const v = String(raw).trim();
      return (PRICES_ALLOWED_DG_IMO_CLASSES as readonly string[]).includes(v)
        ? { value: v }
        : { error: "Nhóm IMO không được Prices API chào giá tự động." };
    }
    case "unNumber": {
      const v = String(raw).trim();
      return /^\d{4}$/.test(v) ? { value: v } : { error: "Số UN gồm 4 chữ số." };
    }
  }
}

/** Normalizes a full parameter object (unknown keys dropped); collects field errors. */
export function normalizeSearchParams(raw: unknown): { params: SearchParams; errors: Partial<Record<SearchField, string>> } {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const params: SearchParams = {};
  const errors: Partial<Record<SearchField, string>> = {};
  for (const field of SEARCH_FIELDS) {
    const { value, error } = normalizeSearchField(field, input[field]);
    if (error) errors[field] = error;
    else if (value !== undefined) (params as Record<string, unknown>)[field] = value;
  }
  if (typeof input.cargoChecked === "boolean") params.cargoChecked = input.cargoChecked;
  if (!params.isHazardous) {
    delete params.imoClass;
    delete params.unNumber;
  }
  return { params, errors };
}

const squash = (t: string) => t.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

/** Shapes a quote must match to count as evidence; shared by SEARCH_FIELDS and RFQ_EDIT_FIELDS. */
export type FieldCategory = "PORT" | "EQUIPMENT" | "QUANTITY" | "WEIGHT" | "DATE" | "HAZARD" | "IMO" | "UN";
const SEARCH_FIELD_CATEGORY: Record<SearchField, FieldCategory> = {
  polCode: "PORT",
  podCode: "PORT",
  equipmentType: "EQUIPMENT",
  containerQuantity: "QUANTITY",
  cargoGrossWeightKg: "WEIGHT",
  etdFrom: "DATE",
  latestEta: "DATE",
  isHazardous: "HAZARD",
  imoClass: "IMO",
  unNumber: "UN",
};

/** Does the quote itself support the value (not just appear somewhere)? */
function quoteSupports(category: FieldCategory, value: unknown, quote: string): boolean {
  const q = squash(quote);
  const v = squash(String(value));
  if (!q) return false;
  switch (category) {
    case "PORT": {
      const port = PORT_MAP[String(value)];
      return q.includes(v) || Boolean(port && q.includes(squash(port.name)));
    }
    case "EQUIPMENT": {
      const forms: Record<string, string[]> = {
        "20GP": ["20gp", "20dc", "22gp", "20'", "20ft", "20 ft"],
        "40GP": ["40gp", "40dc", "42gp", "40'", "40ft", "40 ft"],
        "40HC": ["40hc", "40hq", "45gp", "40 hc", "40 hq", "high cube"],
      };
      return (forms[String(value)] || []).some((f) => q.replace(/\s+/g, "").includes(f.replace(/\s+/g, "")) || q.includes(f));
    }
    case "QUANTITY":
    case "WEIGHT": {
      const digits = q.replace(/[.,\s](?=\d{3}\b)/g, "");
      const n = Number(value);
      return new RegExp(`(^|\\D)${n}(\\D|$)`).test(digits) ||
        (category === "WEIGHT" && n % 1000 === 0 && new RegExp(`(^|\\D)${n / 1000}\\s*(t|tấn|ton|mt)`).test(q));
    }
    case "DATE":
      return q.includes(v);
    case "HAZARD": {
      const nonDg = /\b(non[- ]?dg|general cargo|non[- ]hazardous|not dangerous)\b|không (phải )?(hàng )?nguy hiểm|hàng thường/.test(q);
      return value === true || value === "YES"
        ? !nonDg && /(\b(dg|dangerous|hazardous|imo|un\s?\d{4})\b|nguy hiểm)/.test(q)
        : nonDg;
    }
    case "IMO":
      return q.includes(`imo ${v}`) || q.includes(`class ${v}`) || q.includes(`imo${v}`) || q.includes(`lớp ${v}`);
    case "UN":
      return q.includes(v);
  }
}

/**
 * Evidence of one AI-proposed value. `verifiableTexts` = staff-supplied text the server holds verbatim;
 * `unverifiableSources` = true when the AI also read files whose reading still needs staff review.
 * Retains a valid value as a suggestion when its source cannot support verification.
 */
export function evidenceForCategory(
  category: FieldCategory,
  value: unknown,
  quote: unknown,
  verifiableTexts: string[],
  unverifiableSources: boolean,
  uncertain = false,
): FieldEvidence {
  const q = typeof quote === "string" ? quote.trim().slice(0, 300) : "";
  const found = Boolean(q) && verifiableTexts.some((t) => squash(t).includes(squash(q)));
  if (!uncertain && found && quoteSupports(category, value, q)) return { source: "VERIFIED_TEXT", quote: q };
  return { source: "AI_UNVERIFIED", ...(q && (found || unverifiableSources) ? { quote: q } : {}) };
}
export function evidenceFor(
  field: SearchField,
  value: unknown,
  quote: unknown,
  verifiableTexts: string[],
  unverifiableSources: boolean,
  uncertain = false,
): FieldEvidence {
  return evidenceForCategory(SEARCH_FIELD_CATEGORY[field], value, quote, verifiableTexts, unverifiableSources, uncertain);
}

/** Fields that must be checked by staff before the search may run. */
export function uncheckedMaterialFields(params: SearchParams, evidence: EvidenceMap): SearchField[] {
  if (params.cargoChecked) return [];
  const fields = params.searchMode === "SCHEDULES_ONLY" && !params.saveAsRfq ? SCHEDULE_FIELDS : SEARCH_FIELDS;
  return fields.filter((f) =>
    params[f] !== undefined && evidence[f]?.source === "AI_UNVERIFIED" &&
    (params.isHazardous !== false || (f !== "imoClass" && f !== "unNumber")),
  );
}

/** What still blocks a search proposal (empty = ready to confirm). */
export function searchBlockers(params: SearchParams, evidence: EvidenceMap, dataKind: "TEST" | "LIVE", now = Date.now()): string[] {
  const out: string[] = [];
  if (!params.polCode || !params.podCode) out.push("Cần cảng đi và cảng đến.");
  else if (params.polCode === params.podCode) out.push("Cảng đi và cảng đến không được trùng nhau.");
  // An old email often carries a past date: ask for a new one instead of searching the past.
  if (params.etdFrom && params.etdFrom < new Date(now).toISOString().slice(0, 10))
    out.push("Ngày khởi hành đã qua — sửa ngày hoặc xoá để tìm từ hôm nay.");
  if (params.etdFrom && params.latestEta && params.latestEta < params.etdFrom) out.push("Ngày đến muộn nhất phải sau ngày khởi hành.");
  // Legacy proposals without a mode have always executed the combined search.
  if (params.searchMode !== "SCHEDULES_ONLY") {
    const cargoFields = ["equipmentType", "containerQuantity", "cargoGrossWeightKg"] as const;
    if (cargoFields.some(field => {
      const { value } = normalizeSearchField(field, params[field]);
      return value === undefined || value !== params[field];
    })) out.push("Tra giá cần loại cont, số lượng và trọng lượng (kg) hợp lệ.");
    if (typeof params.isHazardous !== "boolean") out.push("Cho biết đây có phải hàng nguy hiểm (DG) không.");
    if (params.isHazardous && !params.imoClass && !params.unNumber && dataKind === "LIVE")
      out.push("Hàng nguy hiểm: nên có nhóm IMO hoặc số UN để hãng tính đúng phụ phí.");
  }
  const unchecked = uncheckedMaterialFields(params, evidence);
  if (unchecked.length)
    out.push(`Kiểm tra lại: ${unchecked.map((f) => SEARCH_FIELD_LABEL_VI[f]).join(", ")} (gợi ý AI, chưa xác minh).`);
  if (dataKind === "LIVE" && !params.cargoChecked)
    out.push(params.searchMode === "SCHEDULES_ONLY" ? "Tra cứu LIVE: xác nhận đã kiểm tra tuyến và ngày." : "Tra cứu LIVE: xác nhận đã kiểm tra thông tin hàng.");
  return out;
}

/** Applies a staff edit (allowlisted fields only). Changed fields become STAFF evidence. */
export function applySearchEdit(
  params: SearchParams,
  evidence: EvidenceMap,
  patch: unknown,
): { params: SearchParams; evidence: EvidenceMap; errors: Partial<Record<SearchField, string>>; changed: string[] } {
  const input = (patch && typeof patch === "object" ? patch : {}) as Record<string, unknown>;
  const next: SearchParams = { ...params };
  const nextEvidence: EvidenceMap = { ...evidence };
  const errors: Partial<Record<SearchField, string>> = {};
  const changed: string[] = [];
  for (const field of SEARCH_FIELDS) {
    if (!(field in input)) continue;
    const { value, error } = normalizeSearchField(field, input[field]);
    if (error) {
      errors[field] = error;
      continue;
    }
    if ((next as Record<string, unknown>)[field] === value) continue;
    if (value === undefined) delete (next as Record<string, unknown>)[field];
    else (next as Record<string, unknown>)[field] = value;
    nextEvidence[field] = { source: "STAFF" };
    changed.push(field);
  }
  if (SEARCH_MODES.some(mode => mode === input.searchMode) && input.searchMode !== next.searchMode) {
    next.searchMode = input.searchMode as SearchMode;
    changed.push("searchMode");
  }
  if ((changed.length || (input.saveAsRfq === true && !next.saveAsRfq)) && next.cargoChecked && input.cargoChecked !== true) {
    next.cargoChecked = false;
    changed.push("cargoChecked");
  }
  for (const flag of ["cargoChecked", "saveAsRfq"] as const)
    if (typeof input[flag] === "boolean" && Boolean(next[flag]) !== input[flag]) {
      next[flag] = input[flag] as boolean;
      changed.push(flag);
    }
  if (next.isHazardous === false) {
    delete next.imoClass;
    delete next.unNumber;
  }
  return { params: next, evidence: nextEvidence, errors, changed };
}

/** Planner filters for a search proposal (the same request shape the Planner sends). */
export function searchFiltersFor(base: PlannerSearchFilters, params: SearchParams): PlannerSearchFilters {
  const schedulesOnly = params.searchMode === "SCHEDULES_ONLY";
  return {
    ...base,
    polCode: params.polCode || base.polCode,
    podCode: params.podCode || base.podCode,
    equipmentType: schedulesOnly ? undefined : params.equipmentType || base.equipmentType,
    containerQuantity: schedulesOnly ? undefined : params.containerQuantity ?? base.containerQuantity,
    cargoGrossWeightKg: schedulesOnly ? undefined : params.cargoGrossWeightKg ?? base.cargoGrossWeightKg,
    ...(params.etdFrom ? { etdFrom: params.etdFrom, relativeDeparture: undefined } : {}),
    ...(params.latestEta ? { latestEta: params.latestEta } : {}),
    isHazardous: !schedulesOnly && Boolean(params.isHazardous),
    imoClass: !schedulesOnly && params.isHazardous ? params.imoClass || "" : "",
    unNumber: !schedulesOnly && params.isHazardous ? params.unNumber || "" : "",
    // The values are confirmed by the proposal flow itself.
    unconfirmedCargoFields: [],
  };
}

export interface OptionSummary {
  position: number;
  scheduleId: string;
  carrierName: string;
  vessel: string;
  voyage: string;
  etd: string;
  eta: string;
  transitDays: number;
  transshipments: number;
  source: "MATCHED" | "PRICES_ONLY" | "SCHEDULES_ONLY";
  /** Main price (Quick Quotes first) as stored; null = carrier gave no usable price. */
  price: { product: string; amount: number; currency: string; equipment: string; validTo?: string } | null;
}

/**
 * The option card of a stored search: options in the Planner's own order (filters,
 * ranking) and summaries of the first `limit`. `order` pins card positions to schedule ids.
 */
export function summarizeSearch(
  search: { schedules: ScheduleOption[]; offers: DemoFreightRateOffer[]; filters: PlannerSearchFilters },
  now = Date.now(),
  limit = 3,
): { order: string[]; options: OptionSummary[]; total: number } {
  const unified = buildShipmentOptions(search.schedules || [], search.offers || []);
  const visible = filterPlannerOptions(unified.options, search.filters, unified.offers, now, unified.options);
  const ordered = computeRouteIntelligence(visible, search.filters, unified.offers, now, unified.options).orderedOptions || visible;
  const criteria = {
    equipmentType: search.filters.equipmentType,
    containerQuantity: search.filters.containerQuantity,
    quoteProductFilter: search.filters.quoteProductFilter || "ALL",
  };
  const options = ordered.slice(0, limit).map((s, i): OptionSummary => {
    const rate = matchApplicableRateForSchedule(s, criteria, unified.offers, unified.options, now);
    return {
      position: i + 1,
      scheduleId: s.id,
      carrierName: s.carrierName,
      vessel: s.motherVessel || s.vesselName || "",
      voyage: s.motherVoyage || s.voyageNumber || "",
      etd: s.etd,
      eta: s.eta,
      transitDays: s.transitDays ?? 0,
      transshipments: s.transshipmentCount ?? 0,
      source: s.routeSource === "PRICES" ? "PRICES_ONLY" : rate ? "MATCHED" : "SCHEDULES_ONLY",
      price: rate
        ? {
            product: rate.offer.productType,
            amount: rate.unitPrice,
            currency: rate.currency,
            equipment: rate.equipmentType,
            validTo: rate.offer.offerValidTo,
          }
        : null,
    };
  });
  return { order: ordered.map((s) => s.id), options, total: ordered.length };
}

/** "Chuyến thứ N" → the schedule id pinned on the card; fails closed. */
export function resolveCardPosition(order: string[], position: unknown): { scheduleId?: string; error?: string } {
  const n = Number(position);
  if (!Number.isInteger(n) || n < 1) return { error: "Chưa rõ bạn muốn theo dõi phương án thứ mấy trên thẻ kết quả." };
  if (n > order.length) return { error: `Thẻ kết quả chỉ có ${order.length} phương án.` };
  return { scheduleId: order[n - 1] };
}

/** Status line of a watch the way staff should read it (saved ≠ checked ≠ notified). */
export function watchDeliveryVi(input: { dataKind: "TEST" | "LIVE"; liveEnabled: boolean; schedulerEnabled: boolean; pushEnabled: boolean }) {
  const background =
    !input.schedulerEnabled
      ? { on: false, textVi: "Kiểm tra nền đang tắt trên máy chủ; chỉ kiểm tra khi bạn bấm." }
      : input.dataKind === "TEST"
        ? { on: true, textVi: "Kiểm tra nền bằng dữ liệu MOCK (TEST)." }
        : input.liveEnabled
          ? { on: true, textVi: "Kiểm tra nền LIVE đang bật (admin)." }
          : { on: false, textVi: "Kiểm tra nền LIVE đang tắt (admin) — chỉ kiểm tra khi bạn bấm." };
  return {
    saved: "Đã lưu theo dõi",
    background,
    notification: input.pushEnabled ? "Thông báo trong ứng dụng + push trên thiết bị đã đăng ký." : "Thông báo trong ứng dụng.",
  };
}

export interface SearchResultSummary {
  searchId: string;
  searchedAt: string;
  order: string[];
  options: OptionSummary[];
  total: number;
  filters: PlannerSearchFilters;
  dataSourceMode?: string;
  noticeVi?: string;
  /** Request saved from this card (customer not assigned yet). */
  rfqId?: string;
  rfqNoticeVi?: string;
}
export interface WatchResultSummary {
  monitorId: string;
  created: boolean;
  priceWatched: boolean;
  priceNoticeVi?: string;
  priceThresholdPct?: number;
  priceAlertMode?: PriceAlertMode;
  delivery: ReturnType<typeof watchDeliveryVi>;
}
/** A proposal as the chat shows it. `blockers` empty = it can be confirmed. */
export interface AiProposal {
  id: string;
  kind: AiProposalKind;
  revision: number;
  status: AiProposalStatus;
  dataKind: "TEST" | "LIVE";
  params:
    | SearchParams
    | WatchParams
    | WatchEditParams
    | RouteWatchProposalParams
    | RfqAssignCustomerParams
    | RfqEditParams
    | AlertResolveParams
    | CustomerCreateParams
    | CustomerEditParams
    | ContactCreateParams
    | RecordVisibilityParams
    | TrackingRefreshParams
    | RfqReviewConfirmParams
    | QuoteCustomerParams
    | ShipmentCreateParams
    | ShipmentUpdateParams;
  target?: { id: string; label: string };
  evidence: EvidenceMap;
  blockers: string[];
  /** Fields staff changed since the AI proposal. */
  edited: string[];
  result?:
    | SearchResultSummary
    | WatchResultSummary
    | WatchEditResultSummary
    | RouteWatchResult
    | RfqWriteResultSummary
    | AlertResolveResultSummary
    | CustomerResultSummary
    | ContactResultSummary
    | RecordVisibilityResultSummary
    | TrackingRefreshResultSummary
    | RfqReviewResultSummary
    | QuoteResultSummary
    | ShipmentResultSummary
    | ShipmentUpdateResultSummary;
  error?: string;
  expiresAt: string;
  updatedAt: string;
}

/** Price baseline of an option is usable only while the carrier offer is valid. */
export function priceBaselineExpired(option: Pick<OptionSummary, "price">, now = Date.now()): boolean {
  const until = option.price?.validTo ? Date.parse(option.price.validTo) : NaN;
  return Number.isFinite(until) && until <= now;
}

/** Blockers of a watch proposal (the server re-checks the same rules when it runs). */
export function watchBlockers(searchedAt: string | undefined, now = Date.now()): string[] {
  const at = searchedAt ? Date.parse(searchedAt) : NaN;
  if (!Number.isFinite(at)) return ["Không tìm thấy kết quả tra cứu của thẻ này."];
  return now - at >= SEARCH_CARD_TTL_MS ? ["Kết quả tra cứu đã quá 6 giờ — tra lại trước khi theo dõi."] : [];
}

/**
 * The request (RFQ) a confirmed search saves when staff opt in: the source text as sent and
 * the conditions that ran. Nothing is marked confirmed; staff review it in "Yêu cầu khách hàng".
 */
export function requestDraftFrom(params: SearchParams, sourceText: string): { subject: string; extracted: ExtractedEmailFields } {
  const extracted: ExtractedEmailFields = {
    ...emptyEmailFields(),
    customerName: "",
    ...(params.polCode ? { originRaw: params.polCode, originLocode: params.polCode } : {}),
    ...(params.podCode ? { destinationRaw: params.podCode, destinationLocode: params.podCode } : {}),
    ...(params.equipmentType ? { equipment: params.equipmentType } : {}),
    ...(params.containerQuantity ? { quantity: String(params.containerQuantity) } : {}),
    ...(params.cargoGrossWeightKg ? { cargoWeightKg: String(params.cargoGrossWeightKg) } : {}),
    ...(params.etdFrom ? { etdFrom: params.etdFrom } : {}),
    ...(params.latestEta ? { latestEta: params.latestEta } : {}),
    isHazardous: params.isHazardous === undefined ? "" : params.isHazardous ? "YES" : "NO",
    ...(params.isHazardous && params.imoClass ? { imoClass: params.imoClass } : {}),
    ...(params.isHazardous && params.unNumber ? { unNumber: params.unNumber } : {}),
  };
  return { subject: suggestRfqSubject(sourceText, extracted).slice(0, 500), extracted };
}

// ---------------------------------------------------------------------------
// WATCH_EDIT — pause/resume or re-tune a watch already open in this chat.
// ---------------------------------------------------------------------------
export const WATCH_EDIT_FIELDS = ["pause", "intervalMinutes", "priceThresholdPct", "priceAlertMode"] as const;
export type WatchEditField = (typeof WATCH_EDIT_FIELDS)[number];
export type RouteWatchAction = "CREATE" | "EDIT" | "PAUSE" | "RESUME" | "STOP";
export interface RouteWatchProposalParams {
  action: RouteWatchAction;
  criteria?: RouteWatchCriteria;
  targetRoute?: Pick<RouteWatchCriteria, "polCode" | "podCode">;
  monitorId?: string;
  version?: number;
  intervalMinutes?: number;
  currentIntervalMinutes?: number;
}
export interface RouteWatchResult {
  monitorId: string;
  action: RouteWatchAction;
}
export interface WatchEditParams {
  /** Bound server-side to the thread's own context; never AI free text. */
  monitorId: string;
  /** true = pause, false = resume; absent = no change to the pause state. */
  pause?: boolean;
  intervalMinutes?: number;
  /** Price alert threshold (0.1–50%), e.g. "báo khi giá tăng quá 5%". */
  priceThresholdPct?: number;
  priceAlertMode?: PriceAlertMode;
}
export function normalizeWatchEdit(raw: unknown): {
  params: Pick<WatchEditParams, WatchEditField>;
  errors: Partial<Record<WatchEditField, string>>;
} {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const params: Pick<WatchEditParams, WatchEditField> = {};
  const errors: Partial<Record<WatchEditField, string>> = {};
  if (input.pause !== undefined && input.pause !== null) {
    if (typeof input.pause === "boolean") params.pause = input.pause;
    else errors.pause = "Giá trị tạm dừng không hợp lệ.";
  }
  if (input.intervalMinutes !== undefined && input.intervalMinutes !== null) {
    const n = Number(input.intervalMinutes);
    if (Number.isInteger(n) && n >= MIN_INTERVAL_MINUTES && n <= MAX_INTERVAL_MINUTES) params.intervalMinutes = n;
    else errors.intervalMinutes = `Chu kỳ kiểm tra từ ${MIN_INTERVAL_MINUTES} đến ${MAX_INTERVAL_MINUTES} phút.`;
  }
  for (const field of ["priceThresholdPct", "priceAlertMode"] as const) {
    if (input[field] === undefined || input[field] === null) continue;
    const { value, error } = normalizeWatchPriceSetting(field, input[field]);
    if (error) errors[field] = error;
    else if (value !== undefined) (params as Record<string, unknown>)[field] = value;
  }
  return { params, errors };
}
/** Nothing proposed yet is still a valid card; staff can fill it in before confirming. */
export function watchEditBlockers(params: Pick<WatchEditParams, WatchEditField>): string[] {
  return WATCH_EDIT_FIELDS.every((f) => params[f] === undefined)
    ? ["Chưa rõ bạn muốn đổi gì ở mục theo dõi này — chọn tạm dừng/tiếp tục, đổi chu kỳ hoặc đổi ngưỡng báo giá."]
    : [];
}

// ---------------------------------------------------------------------------
// RFQ_ASSIGN_CUSTOMER — assign a customer to a request already open in this chat.
// ---------------------------------------------------------------------------
export interface RfqAssignCustomerParams {
  rfqId: string;
  /** Set only once staff picked a real customer (AI text cannot reliably resolve one). */
  customerId?: string;
  /** AI's best-guess company name, display only — never authoritative. */
  customerNameHint?: string;
  /** The request's own `version` when this proposal was made; confirm must use THIS value (never
   * a version re-read at confirm time) so a change made elsewhere since then is a real conflict,
   * not silently re-based onto the newer row. */
  baseVersion: number;
}
export function rfqAssignBlockers(params: Pick<RfqAssignCustomerParams, "customerId">): string[] {
  return params.customerId ? [] : ["Chọn khách hàng cho yêu cầu này."];
}
/** An exact (case/diacritics-insensitive) name match only — never a fuzzy guess. */
export function matchCustomerByName(name: string, customers: { id: string; name: string }[]): string | undefined {
  const norm = (s: string) => s.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
  const target = norm(name);
  if (!target) return undefined;
  const matches = customers.filter((c) => norm(c.name) === target);
  return matches.length === 1 ? matches[0].id : undefined;
}

// ---------------------------------------------------------------------------
// RFQ_EDIT — edit fields of a request already open in this chat.
// ---------------------------------------------------------------------------
export const RFQ_EDIT_FIELDS = ["originLocode", "destinationLocode", "equipment", "quantity", "cargoWeightKg", "cargoReadyDate"] as const;
export type RfqEditField = (typeof RFQ_EDIT_FIELDS)[number];
const RFQ_FIELD_CATEGORY: Record<RfqEditField, FieldCategory> = {
  originLocode: "PORT",
  destinationLocode: "PORT",
  equipment: "EQUIPMENT",
  quantity: "QUANTITY",
  cargoWeightKg: "WEIGHT",
  cargoReadyDate: "DATE",
};
export const RFQ_EDIT_FIELD_LABEL_VI: Record<RfqEditField, string> = {
  originLocode: "Cảng đi",
  destinationLocode: "Cảng đến",
  equipment: "Loại cont",
  quantity: "Số lượng",
  cargoWeightKg: "Trọng lượng (kg)",
  cargoReadyDate: "Ngày hàng sẵn sàng",
};
export interface RfqEditParams {
  rfqId: string;
  fields: Partial<Record<RfqEditField, string>>;
  fieldsChecked?: boolean;
  /** The request's own `version` when this proposal was made (see RfqAssignCustomerParams). */
  baseVersion: number;
}
export function normalizeRfqEditField(field: RfqEditField, raw: unknown): { value?: string; error?: string } {
  if (raw === undefined || raw === null || raw === "") return {};
  switch (field) {
    case "originLocode":
    case "destinationLocode": {
      const code = normalizeUnlocode(raw);
      return isWellFormedUnlocode(code) ? { value: code } : { error: "Mã cảng phải là UN/LOCODE 5 ký tự." };
    }
    case "equipment": {
      const v = String(raw).trim().toUpperCase().replace(/\s+/g, "");
      const alias: Record<string, string> = {
        "20GP": "20GP", "20DC": "20GP", "22GP": "20GP",
        "40GP": "40GP", "40DC": "40GP", "42GP": "40GP",
        "40HC": "40HC", "40HQ": "40HC", "45GP": "40HC",
      };
      return alias[v] ? { value: alias[v] } : { error: "Loại cont chỉ gồm 20GP, 40GP, 40HC." };
    }
    case "quantity": {
      const n = Number(raw);
      return Number.isInteger(n) && n >= 1 && n <= 20 ? { value: String(n) } : { error: "Số lượng cont từ 1 đến 20." };
    }
    case "cargoWeightKg": {
      const n = Number(raw);
      return Number.isInteger(n) && n > 0 && n <= 500_000 ? { value: String(n) } : { error: "Trọng lượng phải là số kg dương." };
    }
    case "cargoReadyDate": {
      const v = String(raw).trim();
      return validDate(v) ? { value: v } : { error: "Ngày theo dạng YYYY-MM-DD." };
    }
  }
}
/** Validated field patch; evidence decides VERIFIED_TEXT vs AI_UNVERIFIED, same rule as SEARCH_OPTIONS. */
export function normalizeRfqEditFields(
  raw: unknown,
  quotes: Partial<Record<RfqEditField, unknown>>,
  verifiableTexts: string[],
  unverifiableSources: boolean,
  uncertainFields: ReadonlySet<string> = new Set(),
): { fields: Partial<Record<RfqEditField, string>>; evidence: EvidenceMap; errors: Partial<Record<RfqEditField, string>> } {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const fields: Partial<Record<RfqEditField, string>> = {};
  const evidence: EvidenceMap = {};
  const errors: Partial<Record<RfqEditField, string>> = {};
  for (const field of RFQ_EDIT_FIELDS) {
    if (!(field in input)) continue;
    const { value, error } = normalizeRfqEditField(field, input[field]);
    if (error) {
      errors[field] = error;
      continue;
    }
    if (value === undefined) continue;
    fields[field] = value;
    evidence[field] = evidenceForCategory(RFQ_FIELD_CATEGORY[field], value, quotes[field], verifiableTexts, unverifiableSources, uncertainFields.has(field));
  }
  return { fields, evidence, errors };
}
/** Staff edit of an RFQ_EDIT card (allowlisted fields only); changed fields become STAFF evidence. */
export function applyRfqEditPatch(
  fields: Partial<Record<RfqEditField, string>>,
  evidence: EvidenceMap,
  patch: unknown,
): { fields: Partial<Record<RfqEditField, string>>; evidence: EvidenceMap; errors: Partial<Record<RfqEditField, string>>; changed: string[] } {
  const input = (patch && typeof patch === "object" ? patch : {}) as Record<string, unknown>;
  const nextFields = { ...fields };
  const nextEvidence: EvidenceMap = { ...evidence };
  const errors: Partial<Record<RfqEditField, string>> = {};
  const changed: string[] = [];
  for (const field of RFQ_EDIT_FIELDS) {
    if (!(field in input)) continue;
    const { value, error } = normalizeRfqEditField(field, input[field]);
    if (error) {
      errors[field] = error;
      continue;
    }
    if (nextFields[field] === value) continue;
    if (value === undefined) delete nextFields[field];
    else nextFields[field] = value;
    nextEvidence[field] = { source: "STAFF" };
    changed.push(field);
  }
  return { fields: nextFields, evidence: nextEvidence, errors, changed };
}
export function rfqEditBlockers(fields: Partial<Record<RfqEditField, string>>): string[] {
  if (fields.originLocode && fields.destinationLocode && fields.originLocode === fields.destinationLocode)
    return ["Cảng đi và cảng đến không được trùng nhau."];
  return Object.keys(fields).length ? [] : ["Chưa có trường nào để sửa trên yêu cầu này."];
}

// ---------------------------------------------------------------------------
// ALERT_RESOLVE — resolve/mark reviewed an alert already open in this chat.
// ---------------------------------------------------------------------------
export interface AlertResolveParams {
  alertId: string;
  state: "REVIEWED" | "RESOLVED";
  note: string;
  /** The alert's own `version` when this proposal was made (see RfqAssignCustomerParams). */
  baseVersion: number;
}
export function alertResolveBlockers(params: Pick<AlertResolveParams, "note">): string[] {
  return params.note?.trim() ? [] : ["Cần ghi chú ngắn khi xử lý cảnh báo."];
}

export interface WatchEditResultSummary {
  monitorId: string;
  state: "ACTIVE" | "PAUSED" | "CLOSED";
  intervalMinutes?: number;
  priceThresholdPct?: number;
  priceAlertMode?: PriceAlertMode;
}
export interface RfqWriteResultSummary {
  rfqId: string;
  companyName: string;
}
export interface AlertResolveResultSummary {
  alertId: string;
  state: "OPEN" | "REVIEWED" | "RESOLVED";
}

// ---------------------------------------------------------------------------
// CUSTOMER_CREATE / CUSTOMER_EDIT / CONTACT_CREATE
// ---------------------------------------------------------------------------
export interface CustomerCreateParams {
  name: string;
  notes?: string;
}
export interface CustomerEditParams {
  customerId: string;
  name?: string;
  notes?: string;
  /** The customer's own `version` when this proposal was made (see RfqAssignCustomerParams). */
  baseVersion: number;
}
export interface ContactCreateParams {
  customerId: string;
  name: string;
  email?: string;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function normalizeCustomerName(raw: unknown): { value?: string; error?: string } {
  const v = String(raw ?? "").trim();
  if (!v) return {};
  return v.length <= 200 ? { value: v } : { error: "Tên khách hàng tối đa 200 ký tự." };
}
export function normalizeContactEmail(raw: unknown): { value?: string; error?: string } {
  const v = String(raw ?? "").trim();
  if (!v) return { value: "" };
  return EMAIL_RE.test(v) && v.length <= 254 ? { value: v } : { error: "Email không hợp lệ." };
}
export function customerCreateBlockers(params: Partial<CustomerCreateParams>): string[] {
  return params.name?.trim() ? [] : ["Cần tên khách hàng."];
}
export function customerEditBlockers(params: Partial<CustomerEditParams>): string[] {
  return params.name !== undefined && !params.name.trim() ? ["Tên khách hàng không được để trống."] : [];
}
export function contactCreateBlockers(params: Partial<ContactCreateParams>): string[] {
  return params.name?.trim() ? [] : ["Cần tên người liên hệ."];
}

// ---------------------------------------------------------------------------
// RECORD_VISIBILITY — hide/restore a record already open in this chat.
// ---------------------------------------------------------------------------
/** AI proposals only cover the record kinds a chat can already be scoped to. */
export const AI_VISIBILITY_ENTITY_TYPES = ["REQUEST", "SHIPMENT", "WATCH"] as const;
export type AiVisibilityEntityType = (typeof AI_VISIBILITY_ENTITY_TYPES)[number];
export interface RecordVisibilityParams {
  entityType: AiVisibilityEntityType;
  entityId: string;
  hidden: boolean;
}
export const VISIBILITY_ENTITY_LABEL_VI: Record<AiVisibilityEntityType, string> = {
  REQUEST: "yêu cầu khách hàng",
  SHIPMENT: "lô hàng",
  WATCH: "mục theo dõi",
};

// ---------------------------------------------------------------------------
// TRACKING_REFRESH — refresh stored T&T for a shipment already open in this chat.
// ---------------------------------------------------------------------------
export interface TrackingRefreshParams {
  shipmentId: string;
}

// ---------------------------------------------------------------------------
// RFQ_REVIEW_CONFIRM — mark a request already open in this chat as reviewed.
// ---------------------------------------------------------------------------
export interface RfqReviewConfirmParams {
  rfqId: string;
  /** Computed once when proposed (preview only); confirm re-checks the live request. */
  blockedReasonVi?: string;
  /** The request's own `version` when this proposal was made (see RfqAssignCustomerParams). */
  baseVersion: number;
}
export function rfqReviewConfirmBlockers(params: Pick<RfqReviewConfirmParams, "blockedReasonVi">): string[] {
  return params.blockedReasonVi ? [params.blockedReasonVi] : [];
}
/** Vietnamese reason a request is not ready to mark reviewed, or undefined when it is. */
export function rfqReviewBlockReason(extracted: ExtractedEmailFields): string | undefined {
  return Object.keys(rfqReviewErrors(extracted)).length
    ? "Yêu cầu còn thiếu hoặc sai thông tin bắt buộc — rà soát thủ công trước khi đánh dấu đã rà soát."
    : undefined;
}
/** The confirmations a full review attests, same rule as the manual "Rà soát & Lưu" button. */
export function reviewedConfirmationsFor(extracted: ExtractedEmailFields, previous: Confirmations): Confirmations {
  return reviewedRfqConfirmations(extracted, previous);
}

// ---------------------------------------------------------------------------
// QUOTE_CUSTOMER — create and issue a customer quote from an option on a search card
// already open in this chat. Reuses the same create/issue logic as the manual quote screen.
// ---------------------------------------------------------------------------
export interface QuoteCustomerParams {
  searchProposalId: string;
  searchId: string;
  position: number;
  scheduleId: string;
  option: OptionSummary;
  /** Set only once staff picked a real customer (AI text cannot reliably resolve one). */
  customerId?: string;
  /** AI's best-guess company name, display only — never authoritative. */
  customerNameHint?: string;
  /** Absolute amount added to the unit price (not a percentage), as the manual draft form takes it. "0" = no markup. */
  markup?: string;
}
const MARKUP_RE = /^\d{1,12}(\.\d{1,2})?$/;
export function normalizeQuoteMarkup(raw: unknown): { value?: string; error?: string } {
  if (raw === undefined || raw === null || raw === "") return {};
  const v = String(raw).trim();
  return MARKUP_RE.test(v) ? { value: v } : { error: "Phụ phí không hợp lệ." };
}
export function quoteCustomerBlockers(params: Pick<QuoteCustomerParams, "option" | "customerId">): string[] {
  const out: string[] = [];
  if (!params.option?.price) out.push("Phương án này chưa có giá để lập báo giá.");
  if (!params.customerId) out.push("Chọn khách hàng cho báo giá này.");
  return out;
}

// ---------------------------------------------------------------------------
// SHIPMENT_CREATE — record a new shipment for a customer (no existing record to bind to).
// ---------------------------------------------------------------------------
export interface ShipmentCreateParams {
  customerId?: string;
  customerNameHint?: string;
  reference?: string;
  polCode?: string;
  podCode?: string;
  cargo?: string;
  expectedEquipmentCount?: number;
}
export function shipmentCreateBlockers(
  params: Pick<ShipmentCreateParams, "customerId" | "reference" | "polCode" | "podCode">,
): string[] {
  const out: string[] = [];
  if (!params.customerId) out.push("Chọn khách hàng cho lô hàng này.");
  if (!params.reference?.trim()) out.push("Cần mã tham chiếu lô hàng.");
  if (!params.polCode || !params.podCode) out.push("Cần cảng đi và cảng đến.");
  else if (params.polCode === params.podCode) out.push("Cảng đi và cảng đến không được trùng nhau.");
  return out;
}

// ---------------------------------------------------------------------------
// SHIPMENT_UPDATE — change cargo/quantity/status of a shipment already open in this chat.
// Booking reference and route correction stay out of the AI-proposable surface for now:
// both are rarer manual-correction scenarios better left to the shipment screen.
// ---------------------------------------------------------------------------
/** Same lifecycle values as `shippingStatuses` (backend/shipping.ts); kept in sync by hand, not imported (shared/ cannot import backend/). */
export const SHIPMENT_UPDATE_STATUSES = ["BOOKED", "IN_TRANSIT", "ARRIVED", "DELIVERED", "COMPLETED", "CANCELLED"] as const;
export type ShipmentUpdateStatus = (typeof SHIPMENT_UPDATE_STATUSES)[number];
export interface ShipmentUpdateParams {
  /** Bound server-side to the thread's own context; never AI free text. */
  shipmentId: string;
  cargo?: string;
  expectedEquipmentCount?: number;
  status?: ShipmentUpdateStatus;
  note: string;
  /** The shipment's own `version` when this proposal was made (see RfqAssignCustomerParams). */
  baseVersion: number;
}
export function shipmentUpdateBlockers(params: Pick<ShipmentUpdateParams, "cargo" | "expectedEquipmentCount" | "status" | "note">): string[] {
  const out: string[] = [];
  if (params.cargo === undefined && params.expectedEquipmentCount === undefined && params.status === undefined)
    out.push("Chưa rõ bạn muốn sửa gì ở lô hàng này.");
  if (!params.note?.trim()) out.push("Cần ghi chú ngắn khi sửa lô hàng.");
  return out;
}

export interface CustomerResultSummary {
  customerId: string;
  name: string;
}
export interface ContactResultSummary {
  contactId: string;
  name: string;
}
export interface RecordVisibilityResultSummary {
  entityType: AiVisibilityEntityType;
  entityId: string;
  hidden: boolean;
}
export interface TrackingRefreshResultSummary {
  shipmentId: string;
  outcome: string;
  messageVi?: string;
}
export interface RfqReviewResultSummary {
  rfqId: string;
  companyName: string;
}
export interface QuoteResultSummary {
  quoteId: string;
  sellUnit: string;
  total: string;
  currency: string;
}
export interface ShipmentResultSummary {
  shipmentId: string;
  reference: string;
}
export interface ShipmentUpdateResultSummary {
  shipmentId: string;
  status: ShipmentUpdateStatus;
}
