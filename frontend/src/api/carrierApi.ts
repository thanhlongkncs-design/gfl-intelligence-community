import { businessText } from "@shared/operationalPresentation";
import { api, sessionFetch } from "./operationsApi";
import type { PreviousOfferComparison } from "@shared/offerPricePresentation";
/**
 * Browser-safe carrier API client.
 * Talks ONLY to the GFL backend (`/api/carriers/*`). It never imports carrier adapters,
 * HTTP clients or credentials — those live in `backend/` and stay on the server.
 */
import type {
  DemoFreightRateOffer,
  NormalizedQuotationPreview,
  NormalizedQuotationResult,
  NormalizedVesselSchedule,
  QuotationAttemptView,
  PlannerSearchFilters,
  ScheduleOption,
} from "../../../shared/types.ts";
import type {
  CarrierExecutionResult,
  LiveFetchPolicy,
  LiveQuotaStatus,
  NormalizedCarrierError,
  NormalizedVesselScheduleQuery,
} from "../../../shared/carrierCore.ts";

/**
 * ============================================================================
 * 4. AUTHORITATIVE BACKEND SEARCH CLIENT & STALE-SAFE STATE CONTROLLER
 * - Uses combined or schedule-only backend lookup as the authoritative source for
 *   displayed schedules, freight rate offers, and carrier diagnostics.
 * - Never executes duplicate carrier services in the browser when the backend responds.
 * - Never masks backend HTTP/API errors with misleading Live/Mock fallback.
 * - Database outages never activate local business fixtures.
 * - Replaces schedules and offers wholesale on each search to prevent stale
 *   results or stale offers from previous requests from contaminating new searches.
 * ============================================================================
 */
export interface AuthoritativeCarrierSearchResponse {
  schedules: ScheduleOption[];
  offers: DemoFreightRateOffer[];
  /** Δ vs the previous stored offer of the same route/equipment/product/mode, by offer id. */
  offerComparisons?: Record<string, PreviousOfferComparison>;
  scheduleDiagnostics: CarrierExecutionResult<ScheduleOption>[];
  rateDiagnostics: CarrierExecutionResult<DemoFreightRateOffer>[];
  hasPartialFailure: boolean;
  dataSourceMode: "MOCK_ONLY" | "LIVE_ONLY" | "SEPARATED";
  dataSourceSummaryVi: string;
  usedLocalDemoFallback: boolean;
  /** Effective LIVE limits and usage after this search (absent in DEMO-only setups). */
  liveQuota?: LiveQuotaStatus;
  /** Server id of this search's results; lets the AI verify facts against exactly this search. */
  provenanceId?: string;
  backendError?: NormalizedCarrierError;
}

export interface ExecuteAuthoritativeSearchOptions {
  fetchImpl?: typeof fetch;
  /** Automatic loads may use cached LIVE results; explicit searches retain quota policy. */
  livePolicy?: LiveFetchPolicy;
  rfqId?: string;
  rfqVersion?: number;
  signal?: AbortSignal;
}

export async function executeAuthoritativeCarrierSearch(
  filters: PlannerSearchFilters,
  options: ExecuteAuthoritativeSearchOptions = {},
): Promise<AuthoritativeCarrierSearchResponse> {
  const fetchFn = options.fetchImpl ?? sessionFetch;
  // Unknown cargo must not suppress route discovery or dispatch a pricing request.
  const scheduleOnly = filters.containerQuantity === undefined;
  const endpoint = scheduleOnly
    ? "/api/carriers/schedules/search"
    : "/api/carriers/search";

  try {
    if (typeof fetchFn !== "function") {
      throw new Error(
        "Fetch implementation is unavailable in this environment.",
      );
    }

    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filters,
        livePolicy: options.livePolicy,
        rfqId: options.rfqId,
        rfqVersion: options.rfqVersion,
      }),
      signal: options.signal,
    });

    if (!res.ok) {
      let errMessage = `Máy chủ trả về mã lỗi HTTP ${res.status}.`;
      try {
        const errBody = await res.json();
        if (
          errBody &&
          typeof errBody.error === "string" &&
          errBody.error.trim()
        ) {
          errMessage = errBody.error.trim();
        }
      } catch {
        // Ignore JSON parse failure on non-JSON error responses
      }

      const backendError: NormalizedCarrierError = {
        carrierCode: "HLCU",
        carrierName: "Dịch vụ tra cứu",
        category: "API_ERROR",
        code: `BACKEND_HTTP_${res.status}`,
        httpStatus: res.status,
        messageVi:
          res.status >= 500
            ? "Dịch vụ tra cứu tạm thời chưa sẵn sàng. Vui lòng thử lại sau; chưa thể kết luận có chuyến phù hợp hay không."
            : businessText(
                errMessage,
                "Không thể tra cứu. Vui lòng kiểm tra điều kiện và thử lại.",
              ),
        technicalDetail: `POST ${endpoint} failed with status ${res.status}: ${errMessage}`,
      };

      const errDiag: CarrierExecutionResult<ScheduleOption> = {
        carrierCode: "HLCU",
        carrierName: "Dịch vụ tra cứu",
        sourceProvider: "BACKEND_API",
        sourceMode: "MOCK",
        sourceLabelVi: "Tra cứu chưa hoàn tất",
        status: "ERROR",
        items: [],
        error: backendError,
        durationMs: 1,
      };

      return {
        schedules: [],
        offers: [],
        scheduleDiagnostics: [errDiag],
        rateDiagnostics: [],
        hasPartialFailure: true,
        dataSourceMode: "MOCK_ONLY",
        dataSourceSummaryVi: backendError.messageVi,
        usedLocalDemoFallback: false,
        backendError,
      };
    }

    const data = await res.json();
    const schedules: ScheduleOption[] = Array.isArray(data?.schedules)
      ? data.schedules
      : [];
    const offers: DemoFreightRateOffer[] =
      !scheduleOnly && Array.isArray(data?.offers) ? data.offers : [];
    const scheduleDiagnostics: CarrierExecutionResult<ScheduleOption>[] =
      scheduleOnly
        ? Array.isArray(data?.carrierDiagnostics)
          ? data.carrierDiagnostics
          : []
        : Array.isArray(data?.scheduleDiagnostics)
          ? data.scheduleDiagnostics
          : [];
    const rateDiagnostics: CarrierExecutionResult<DemoFreightRateOffer>[] =
      !scheduleOnly && Array.isArray(data?.rateDiagnostics)
        ? data.rateDiagnostics
        : [];

    return {
      schedules,
      offers,
      offerComparisons:
        !scheduleOnly && data?.offerComparisons && typeof data.offerComparisons === "object"
          ? data.offerComparisons
          : {},
      scheduleDiagnostics,
      rateDiagnostics,
      hasPartialFailure: Boolean(data?.hasPartialFailure),
      dataSourceMode:
        data?.dataSourceMode === "LIVE_ONLY" ||
        data?.dataSourceMode === "SEPARATED"
          ? data.dataSourceMode
          : "MOCK_ONLY",
      dataSourceSummaryVi:
        typeof data?.dataSourceSummaryVi === "string"
          ? data.dataSourceSummaryVi
          : "Dữ liệu từ dịch vụ tra cứu",
      usedLocalDemoFallback: false,
      liveQuota: data?.liveQuota,
      provenanceId:
        typeof data?.provenanceId === "string" ? data.provenanceId : undefined,
    };
  } catch (err: unknown) {
    // Propagate AbortError so cancelled stale requests are ignored cleanly
    if (
      err &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name?: string }).name === "AbortError"
    ) {
      throw err;
    }

    const detail =
      err instanceof Error ? err.message : String(err || "Network error");

    const backendError: NormalizedCarrierError = {
      carrierCode: "HLCU",
      carrierName: "Dịch vụ tra cứu",
      category: "API_ERROR",
      code: "BACKEND_NETWORK_ERROR",
      messageVi:
        "Chưa kết nối được dịch vụ tra cứu. Vui lòng kiểm tra kết nối và thử lại.",
      technicalDetail: `${endpoint}: ${detail}`,
    };

    const errDiag: CarrierExecutionResult<ScheduleOption> = {
      carrierCode: "HLCU",
      carrierName: "Dịch vụ tra cứu",
      sourceProvider: "BACKEND_API",
      sourceMode: "MOCK",
      sourceLabelVi: "Tra cứu chưa hoàn tất",
      status: "ERROR",
      items: [],
      error: backendError,
      durationMs: 1,
    };

    return {
      schedules: [],
      offers: [],
      scheduleDiagnostics: [errDiag],
      rateDiagnostics: [],
      hasPartialFailure: true,
      dataSourceMode: "MOCK_ONLY",
      dataSourceSummaryVi: backendError.messageVi,
      usedLocalDemoFallback: false,
      backendError,
    };
  }
}

/**
 * Backend-authoritative Vessel Schedule lookup client (`POST /api/carriers/schedules/vessel`).
 */
export async function executeAuthoritativeVesselScheduleSearch(
  query: NormalizedVesselScheduleQuery,
  options: {
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    livePolicy?: LiveFetchPolicy;
  } = {},
): Promise<{
  vesselSchedules: NormalizedVesselSchedule[];
  carrierDiagnostics: CarrierExecutionResult<NormalizedVesselSchedule>[];
  hasPartialFailure: boolean;
}> {
  const fetchFn = options.fetchImpl ?? sessionFetch;
  const res = await fetchFn("/api/carriers/schedules/vessel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, livePolicy: options.livePolicy }),
    signal: options.signal,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg =
      data && typeof data.error === "string"
        ? data.error
        : `HTTP ${res.status}`;
    const errDiag: CarrierExecutionResult<NormalizedVesselSchedule> = {
      carrierCode: "HLCU",
      carrierName: "Hapag-Lloyd",
      sourceProvider: "BACKEND_API",
      sourceMode: "MOCK",
      sourceLabelVi: "Tra cứu lịch tàu chưa hoàn tất",
      status: "ERROR",
      items: [],
      error: {
        carrierCode: "HLCU",
        carrierName: "Hapag-Lloyd",
        category: "API_ERROR",
        code: `BACKEND_HTTP_${res.status}`,
        httpStatus: res.status,
        messageVi:
          "Chưa thể tra cứu lịch tàu theo tàu/dịch vụ. Vui lòng thử lại sau.",
        technicalDetail: errMsg,
      },
      durationMs: 1,
    };
    return {
      vesselSchedules: [],
      carrierDiagnostics: [errDiag],
      hasPartialFailure: true,
    };
  }

  return {
    vesselSchedules: Array.isArray(data?.vesselSchedules)
      ? data.vesselSchedules
      : [],
    carrierDiagnostics: Array.isArray(data?.carrierDiagnostics)
      ? data.carrierDiagnostics
      : [],
    hasPartialFailure: Boolean(data?.hasPartialFailure),
  };
}

/** Step 1 input: only what the staff member chooses. Account, product and offer facts stay on the server. */
export interface QuotationPrepareRequest {
  offerId: string;
  receivingEmail?: string;
  selectedValueAddedServices?: Array<{
    vasId: string;
    requestedEquipmentSizeType: string;
  }>;
}
/** Single-use review handle issued by the server; the browser cannot send without it. */
export interface QuotationConfirmation {
  id: string;
  expiresAt: string;
}
export type QuotationPrepareResponse =
  CarrierExecutionResult<Omit<NormalizedQuotationPreview, "customerIdentifier">> & {
    confirmation?: QuotationConfirmation;
    /** Earlier attempts for this offer: a warning for the reviewer, never a block. */
    previousAttempts?: QuotationAttemptView[];
  };
export type QuotationConfirmResponse =
  CarrierExecutionResult<NormalizedQuotationResult> & {
    attempt?: Pick<QuotationAttemptView, "status" | "requestedAt">;
  };

function quotationClientFailure<T>(
  status: number | undefined,
  code: string,
  messageVi: string,
  outcomeUnknown = false,
): CarrierExecutionResult<T> {
  return {
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    sourceProvider: "BACKEND_API",
    sourceMode: "MOCK",
    sourceLabelVi: "Yêu cầu báo giá hãng chưa hoàn tất",
    status: "ERROR",
    items: [],
    error: {
      carrierCode: "HLCU",
      carrierName: "Hapag-Lloyd",
      category: "API_ERROR",
      code,
      httpStatus: status,
      outcomeUnknown: outcomeUnknown || undefined,
      messageVi,
      technicalDetail: status ? `HTTP ${status}` : "Network failure",
    },
    durationMs: 1,
  };
}

/**
 * Step 1 — `POST /api/carriers/quotations/prepare`: the server validates the offer and
 * returns exactly what would be created (plus earlier attempts as a warning). Never contacts the carrier.
 */
export async function prepareCarrierQuotation(
  request: QuotationPrepareRequest,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<QuotationPrepareResponse> {
  const fetchFn = options.fetchImpl ?? sessionFetch;
  try {
    const res = await fetchFn("/api/carriers/quotations/prepare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: options.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (data && typeof data.status === "string")
      return data as QuotationPrepareResponse;
    return quotationClientFailure(
      res.status,
      `BACKEND_HTTP_${res.status}`,
      typeof data?.error === "string"
        ? data.error
        : "Chưa thể chuẩn bị yêu cầu báo giá hãng. Vui lòng thử lại.",
    );
  } catch {
    return quotationClientFailure(
      undefined,
      "BACKEND_UNREACHABLE",
      "Chưa thể kết nối máy chủ. Chưa có yêu cầu nào được gửi tới hãng.",
    );
  }
}

/**
 * Step 2 — `POST /api/carriers/quotations/confirm`: consumes the review exactly once and
 * sends the carrier request. Call ONLY from the explicit confirmation button. A lost or
 * unparseable answer (network drop, 5xx) is reported as an uncertain outcome, never retried.
 */
export async function confirmCarrierQuotation(
  confirmationId: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<QuotationConfirmResponse> {
  const fetchFn = options.fetchImpl ?? sessionFetch;
  const uncertain = (status?: number) =>
    quotationClientFailure<NormalizedQuotationResult>(
      status,
      "QUOTATION_OUTCOME_UNKNOWN",
      "Chưa xác định kết quả tạo Quotation. Đối soát với Hapag-Lloyd trước; không gửi lại.",
      true,
    );
  try {
    const res = await fetchFn("/api/carriers/quotations/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmationId }),
      signal: options.signal,
    });
    const data = await res.json().catch(() => undefined);
    if (data && typeof data.status === "string")
      return data as QuotationConfirmResponse;
    // 4xx without a carrier body (CSRF, session, validation) never reached the carrier.
    if ([400, 401, 403, 404, 409, 422].includes(res.status))
      return quotationClientFailure(
        res.status,
        `BACKEND_HTTP_${res.status}`,
        typeof data?.error === "string"
          ? data.error
          : "Phiên làm việc không hợp lệ hoặc yêu cầu bị từ chối. Chưa có yêu cầu nào được gửi tới hãng.",
      );
    return uncertain(res.status);
  } catch {
    return uncertain();
  }
}

/**
 * Stale-safe search state coordinator used by the UI and integration tests
 * to guarantee that:
 * 1. Starting a new search clears or supersedes previous schedules and rate offers.
 * 2. Out-of-order responses from older searches never overwrite a newer search.
 * 3. Stale schedules and stale offers from previous requests never contaminate a new search.
 */
export class AuthoritativeSearchCoordinator {
  private activeRequestId = 0;
  private schedules: ScheduleOption[] = [];
  private offers: DemoFreightRateOffer[] = [];
  private scheduleDiagnostics: CarrierExecutionResult<ScheduleOption>[] = [];
  private rateDiagnostics: CarrierExecutionResult<DemoFreightRateOffer>[] = [];
  private isSearching = false;

  getState(): {
    schedules: ScheduleOption[];
    offers: DemoFreightRateOffer[];
    scheduleDiagnostics: CarrierExecutionResult<ScheduleOption>[];
    rateDiagnostics: CarrierExecutionResult<DemoFreightRateOffer>[];
    isSearching: boolean;
  } {
    return {
      schedules: [...this.schedules],
      offers: [...this.offers],
      scheduleDiagnostics: [...this.scheduleDiagnostics],
      rateDiagnostics: [...this.rateDiagnostics],
      isSearching: this.isSearching,
    };
  }

  async runSearch(
    filters: PlannerSearchFilters,
    options: ExecuteAuthoritativeSearchOptions = {},
  ): Promise<AuthoritativeCarrierSearchResponse | null> {
    const requestId = ++this.activeRequestId;
    this.isSearching = true;
    // Clear stale results and stale offers immediately when starting a new search
    this.schedules = [];
    this.offers = [];
    this.scheduleDiagnostics = [];
    this.rateDiagnostics = [];

    const result = await executeAuthoritativeCarrierSearch(filters, options);

    // Ignore stale out-of-order response if a newer search was started
    if (requestId !== this.activeRequestId) {
      return null;
    }

    // Wholesale replacement — never merge into previous schedules or previous offers
    this.schedules = result.schedules;
    this.offers = result.offers;
    this.scheduleDiagnostics = result.scheduleDiagnostics;
    this.rateDiagnostics = result.rateDiagnostics;
    this.isSearching = false;

    return result;
  }
}

/** Backend data-source modes and LIVE quota, read dynamically (no limits in the bundle). */
export interface CarrierRuntimeStatus {
  schedulesMode: "MOCK" | "LIVE";
  pricesMode: "MOCK" | "LIVE";
  liveQuota?: LiveQuotaStatus;
  liveQuotationsEnabled: boolean;
  settings?: import("@shared/carrierCore").CarrierIntegrationSettings;
}

export async function fetchCarrierStatus(
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<CarrierRuntimeStatus | null> {
  const fetchFn = options.fetchImpl ?? sessionFetch;
  try {
    const res = await fetchFn("/api/carriers/status", {
      signal: options.signal,
    });
    if (!res.ok) return null;
    const hl = (await res.json())?.hapagLloyd;
    if (!hl) return null;
    return {
      schedulesMode: hl.schedulesMode === "LIVE" ? "LIVE" : "MOCK",
      pricesMode: hl.pricesMode === "LIVE" ? "LIVE" : "MOCK",
      liveQuota: hl.liveQuota,
      liveQuotationsEnabled: Boolean(hl.liveQuotationsEnabled),
      settings: hl.settings,
    };
  } catch {
    return null;
  }
}

export interface CarrierProbePlan {
  api: "SCHEDULES" | "PRICES";
  mode: "MOCK" | "LIVE";
  costCalls: number;
  quota?: import("@shared/carrierCore").LiveQuotaUsage;
}
export interface CarrierProbeResponse {
  plan: CarrierProbePlan;
  classification?: import("@shared/carrierCore").ProbeClassification;
  labelVi?: string;
  errorCode?: string;
  httpStatus?: number;
  checkedAt?: string;
}

/** "Kiểm tra kết nối": confirm=false only returns the cost; confirm=true spends one call. */
export async function probeCarrierConnection(
  api: "SCHEDULES" | "PRICES",
  confirm: boolean,
): Promise<CarrierProbeResponse> {
  const res = await sessionFetch("/api/carriers/probe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api, confirm }),
  });
  if (!res.ok) throw new Error("Không kiểm tra được kết nối.");
  return res.json();
}

/** Reads durable attempts/acknowledgements only; never replays POST /quotations. */
export function fetchSavedCarrierQuotations(input: { offerId?: string; quoteId?: string; mode?: "MOCK" | "LIVE"; id?: string; before?: string; visibility?: "visible" | "hidden" } = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) if (value) query.set(key, value);
  return api<{ items: import("@shared/types").SavedCarrierQuotation[]; next: string | null }>(`carriers/quotations?${query}`);
}
