import type {
  CarrierCapabilities,
  CarrierCode,
  CarrierConnectionState,
  CarrierDefinition,
  CarrierEndpointIntegrationStatus,
  CarrierIntegrationMode,
  ContainerEquipmentType,
  DemoFreightRateOffer,
  EndpointConnectionState,
  NormalizedQuotationResult,
  NormalizedQuotationPreview,
  NormalizedVesselSchedule,
  OfferDepartureAvailability,
  CargoValueSource,
  PlannerCargoField,
  PlannerSearchFilters,
  QuoteProductType,
  ScheduleOption,
  ServiceMode,
} from './types.ts';

/**
 * Hapag-Lloyd Prices API v2.1.4 Supported ISO Container Type Group Codes (4 chars max)
 * Technical Source of Truth: `Prices API-v2.1.4.yaml` lines 97-131 & 1327-1332
 */
export const HL_SUPPORTED_ISO_EQUIPMENT_CODES = new Set<string>([
  '22GP', // 20' General Purpose
  '42GP', // 40' General Purpose
  '45GP', // 40' General Purpose High Cube
  '22RT', // 20' Operating Reefer
  '45RT', // 40' Operating Reefer / Non Operating Reefer
  '22PC', // 20' Flatrack in-gauge
  '42PC', // 40' Flatrack in-gauge
  '45PC', // 40' High Cube Flatrack in-gauge
  '22UT', // 20' Open Top in-gauge
  '25UT', // 20' Open Top in-gauge
  '42UT', // 40' Open Top in-gauge
  '45UT', // 40' High Cube Open Top in-gauge
  '45UP', // 40' High Cube Hard Top in-gauge
  '22KL', // 20' Gas Tank Liquified
  '22TG', // 20' Gas Tank Non-Liquified
  '22TN', // 20' Tank Non-DG
  '22TD', // 20' Tank DG
]);

/**
 * Strict 1-to-1 ISO Equipment Mapping between UI Standard Dry Equipment Types and Carrier ISO Size Types.
 * Never silently converts specialized (Reefer, Tank, Open Top, Flatrack) or unknown equipment codes into 20GP/40GP/40HC.
 */
export const UI_TO_ISO_EQUIPMENT_MAP: Record<ContainerEquipmentType, string> = {
  '20GP': '22GP',
  '40GP': '42GP',
  '40HC': '45GP',
};

export const ISO_TO_UI_EQUIPMENT_MAP: Partial<Record<string, ContainerEquipmentType>> = {
  '22GP': '20GP',
  '42GP': '40GP',
  '45GP': '40HC',
};

export function mapServiceModeToReceiptDelivery(serviceMode: ServiceMode = 'CY/CY'): {
  receiptTypeAtOrigin: 'CY' | 'SD';
  deliveryTypeAtDestination: 'CY' | 'SD';
} {
  const [origin, dest] = serviceMode.split('/');
  return {
    receiptTypeAtOrigin: origin === 'SD' ? 'SD' : 'CY',
    deliveryTypeAtDestination: dest === 'SD' ? 'SD' : 'CY',
  };
}

export function mapReceiptDeliveryToServiceMode(
  receiptTypeAtOrigin?: 'CY' | 'SD' | 'CFS',
  deliveryTypeAtDestination?: 'CY' | 'SD' | 'CFS'
): ServiceMode {
  const r = receiptTypeAtOrigin === 'SD' ? 'SD' : 'CY';
  const d = deliveryTypeAtDestination === 'SD' ? 'SD' : 'CY';
  return `${r}/${d}` as ServiceMode;
}

/**
 * Shared Normalized Schedule Query
 */
export interface NormalizedScheduleQuery {
  placeOfReceipt: string; // 5-char UN/LOCODE e.g. VNHPH
  placeOfDelivery: string; // 5-char UN/LOCODE e.g. DEHAM
  departureStartDate?: string; // YYYY-MM-DD
  departureEndDate?: string; // YYYY-MM-DD
  arrivalStartDate?: string; // YYYY-MM-DD
  arrivalEndDate?: string; // YYYY-MM-DD
  maxTranshipment?: number; // 0, 1, 2, ...
  receiptTypeAtOrigin?: 'CY' | 'SD' | 'CFS';
  deliveryTypeAtDestination?: 'CY' | 'SD' | 'CFS';
  serviceMode?: ServiceMode;
  carrierFilter?: CarrierCode | 'ALL';
  limit?: number;
  cursor?: string;
}

/**
 * Shared Normalized Vessel Schedule Query (`GET /vessel-schedules`)
 */
export interface NormalizedVesselScheduleQuery {
  carrierServiceCode?: string;
  universalServiceReference?: string;
  vesselIMONumber?: string;
  vesselName?: string;
  carrierVoyageNumber?: string;
  universalVoyageReference?: string;
  UNLocationCode?: string;
  facilitySMDGCode?: string;
  vesselOperatorCarrierCode?: string;
  startDate?: string; // YYYY-MM-DD
  endDate?: string; // YYYY-MM-DD
  limit?: number;
  cursor?: string;
  carrierFilter?: CarrierCode | 'ALL';
}

/**
 * Shared Normalized Rate Search Request
 */
export interface NormalizedRateSearchRequest {
  placeOfReceipt: string; // 5-char UN/LOCODE e.g. VNHPH
  placeOfDelivery: string; // 5-char UN/LOCODE e.g. DEHAM
  portOfLoading?: string;
  portOfDischarge?: string;
  equipmentType: ContainerEquipmentType | string;
  isoEquipmentSizeType?: string; // e.g. '22GP' | '42GP' | '45GP'
  /** 1..20. Optional only so LIVE requests can surface a missing value instead of a DEMO default. */
  quantity?: number;
  isNonOperatingReefer?: boolean;
  shippersOwnedContainer?: boolean;
  commodityTypeGroup?: string; // Default 'FAK' in MOCK mode
  commodityTypeGroupNumber?: number; // Integer per Prices API v2.1.4
  cargoGrossWeight?: number; // Integer > 0
  cargoGrossWeightUnit?: 'KG' | 'LBS'; // Default 'KG'
  isHazardous?: boolean;
  imoClass?: string;
  unNumber?: string;
  receiptTypeAtOrigin: 'CY' | 'SD';
  deliveryTypeAtDestination: 'CY' | 'SD';
  earliestDepartureDate: string; // YYYY-MM-DD
  latestArrivalDate?: string; // YYYY-MM-DD
  productIdentifiers?: QuoteProductType[];
  customerIdentifier?: string;
  carrierFilter?: CarrierCode | 'ALL';
}

/**
 * Explicit user-confirmed Quotation creation request (`POST /quotations`)
 */
export interface NormalizedQuotationCreateRequest {
  carrierCode?: CarrierCode;
  offerId: string; // UUID from Offer.carrierOfferRequestReference
  productType?: QuoteProductType;
  customerIdentifier?: string;
  receivingEmail?: string;
  selectedValueAddedServices?: Array<{
    requestedEquipmentSizeType: string;
    vasId: string;
  }>;
  /**
   * Set by the server only after the staff member's explicit, one-time confirmation
   * (see backend/quotationAttempts.ts). The carrier call is refused without it.
   */
  userConfirmed: boolean;
  /**
   * The exact review the staff member confirmed. The server sends it back to the adapter, which
   * re-derives the preview from the current server-verified offer and refuses to write unless
   * every reviewed fact is unchanged. Mandatory for LIVE writes.
   */
  reviewedPreview?: NormalizedQuotationPreview;
}

/**
 * Structured Carrier Error
 */
export type CarrierErrorCategory =
  | 'VALIDATION_ERROR'
  | 'AUTH_ERROR'
  | 'RATE_LIMIT'
  | 'API_ERROR'
  | 'BUSINESS_RESTRICTION'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'LIVE_NOT_ACTIVATED';

export interface NormalizedCarrierError {
  carrierCode: CarrierCode;
  carrierName: string;
  category: CarrierErrorCategory;
  code: string;
  messageVi: string;
  technicalDetail: string;
  httpStatus?: number;
  /** A dispatched external write may have succeeded; reconcile before retrying. */
  outcomeUnknown?: boolean;
  providerCorrelationReference?: string;
  globalTransactionId?: string;
  property?: string;
  jsonPath?: string;
}

/**
 * How a LIVE search may use the carrier API (ignored in MOCK):
 * - CACHE_ONLY: never spend quota (automatic loads, other screens reusing results)
 * - CACHE_FIRST: reuse a fresh cached result, otherwise call the API (explicit search)
 * - REFRESH: bypass the cache and call the API (explicit refresh)
 */
export type LiveFetchPolicy = 'CACHE_ONLY' | 'CACHE_FIRST' | 'REFRESH';

export interface CarrierCallOptions {
  livePolicy?: LiveFetchPolicy;
  /** Quota purpose (default MANUAL); monitoring uses its own allocation when configured. */
  purpose?: 'MANUAL' | 'MONITORING';
}

/** Where a LIVE result came from and how long it stays valid. */
export interface CarrierDataFreshness {
  origin: 'NETWORK' | 'CACHE' | 'NOT_REQUESTED';
  fetchedAt?: string;
  expiresAt?: string;
  /**
   * Set when a REFRESH request WAS sent to the carrier, failed (e.g. 409/5xx), and
   * still-valid cached data is shown instead. Distinguishes "attempted" from a
   * local gap/quota refusal (nothing sent).
   */
  refreshAttempt?: { sentAt: string; error: NormalizedCarrierError };
}

/** Effective LIVE quota for one API product, as reported by `/api/carriers/status`. */
export interface LiveQuotaUsage {
  /** null = no limit configured (only in tests / unconfigured adapters). */
  dailyLimit: number | null;
  minIntervalMs: number;
  cacheTtlMs: number;
  usedLast24h: number;
  remainingLast24h: number | null;
  nextAllowedAt?: string;
  /** Minimum-interval cooldown only (independent of the daily allowance); absent when elapsed. */
  cooldownUntil?: string;
  cachedResponses: number;
  /** Calls in the rolling 24h by purpose (manual search vs monitoring). */
  usedByPurpose?: { manual: number; monitoring: number };
  /** Optional configured split of dailyLimit (manual = limit − monitoring − reserve). */
  allocation?: { manual: number; monitoring: number; reserve: number };
  /**
   * Last `x-ratelimit-*` headers the carrier sent (network calls only). Absent when
   * the API does not send them (e.g. Track & Trace) — local counters apply alone.
   */
  carrierReported?: CarrierRateLimitObservation & {
    /** The widest window (largest limit) — the one the guard enforces. */
    binding: CarrierRateLimitWindow;
    /** binding.remaining minus calls sent since the observation (never below 0). */
    remainingNow: number;
  };
}

export type CarrierProductId = 'SCHEDULES' | 'PRICES' | 'TRACKING';
export type CarrierCredentialScope = 'SHARED' | CarrierProductId;
export type CarrierMode = 'MOCK' | 'LIVE';

/** Admin-managed runtime settings as shown on the Settings screen. Never contains a secret. */
export interface CarrierRuntimeSettings {
  /** Production keeps environment-only control. */
  locked: boolean;
  lockedReason?: string;
  version: number;
  updatedAt: string | null;
  /** False until the server has GFL_SETTINGS_ENCRYPTION_KEY: credential forms stay disabled. */
  encryptionAvailable: boolean;
  /** Stored credentials exist but cannot be decrypted with the current key (the environment is used instead). */
  credentialProblem: boolean;
  liveAllowed: boolean;
  liveBlocker?: string;
  modes: Array<{
    id: CarrierProductId;
    stored: CarrierMode | null;
    environment: CarrierMode;
    effective: CarrierMode;
    source: 'SETTINGS' | 'ENVIRONMENT';
  }>;
  account: { stored: string | null; effective: string | null; source: 'SETTINGS' | 'ENVIRONMENT' | 'NONE' };
  /** Background LIVE monitoring: admin choice (NULL = follow MONITOR_LIVE_ENABLED). */
  backgroundMonitoring: { stored: boolean | null; environment: boolean; effective: boolean; source: 'SETTINGS' | 'ENVIRONMENT' };
  credentials: Array<{
    scope: CarrierCredentialScope;
    configured: boolean;
    source: 'SETTINGS' | 'ENVIRONMENT' | 'NONE';
    version: number;
    updatedAt: string | null;
  }>;
}

/** Safe, authenticated settings view. Credentials and provider payloads never leave the server. */
export interface CarrierIntegrationSettings {
  carrierCode: string;
  carrierName: string;
  dataKind: 'TEST' | 'LIVE';
  observedAt: string;
  account: { configured: boolean; identifier: string | null };
  runtime: CarrierRuntimeSettings;
  products: Array<{
    id: 'SCHEDULES' | 'PRICES' | 'TRACKING';
    label: string;
    mode: 'MOCK' | 'LIVE';
    credentialsConfigured: boolean;
    state: 'MOCK' | 'UNCONFIGURED' | 'UNVERIFIED' | 'VERIFIED' | 'UNAVAILABLE';
    lastVerifiedAt?: string;
    quota: LiveQuotaUsage;
  }>;
  quotation: {
    storedEnabled: boolean;
    effectiveEnabled: boolean;
    version: number;
    canManage: boolean;
    environmentAuthorized: boolean;
    blockers: string[];
    entitlement: 'UNVERIFIED' | 'VERIFIED' | 'UNAVAILABLE';
    lastVerifiedAt?: string;
    updatedAt: string | null;
  };
}

/** One `name=<window>,<n>;` entry of Hapag-Lloyd `x-ratelimit-limit` / `x-ratelimit-remaining`. */
export interface CarrierRateLimitWindow {
  name: string;
  limit: number;
  remaining: number;
}

export interface CarrierRateLimitObservation {
  windows: CarrierRateLimitWindow[];
  observedAt: string;
}

/**
 * Parses the carrier's rate-limit headers, e.g. Prices
 * `name=rate-limit-1,1;name=rate-limit-2,10;name=rate-limit-3,40;` (1/s, 10/min,
 * 40/day). Window durations are not stated by the carrier, so only names, limits
 * and remaining counts are kept. Returns undefined when either header is missing
 * or unparsable (callers then rely on local counters only).
 */
export function parseCarrierRateLimitHeaders(
  limitHeader: string | null | undefined,
  remainingHeader: string | null | undefined,
): CarrierRateLimitWindow[] | undefined {
  const parse = (raw?: string | null) => {
    const out = new Map<string, number>();
    for (const m of String(raw || '').matchAll(/name=([^,;\s]+)\s*,\s*(\d+)/g)) {
      out.set(m[1], Number(m[2]));
    }
    return out;
  };
  const limits = parse(limitHeader);
  const remaining = parse(remainingHeader);
  const windows = [...limits]
    .filter(([name]) => remaining.has(name))
    .map(([name, limit]) => ({ name, limit, remaining: Math.min(limit, remaining.get(name)!) }));
  return windows.length ? windows : undefined;
}

/** The carrier window the local guard enforces: the one with the largest limit. */
export function bindingRateLimitWindow(
  windows: CarrierRateLimitWindow[],
): CarrierRateLimitWindow | undefined {
  return [...windows].sort((a, b) => b.limit - a.limit)[0];
}

export interface LiveQuotaStatus {
  schedules: LiveQuotaUsage;
  prices: LiveQuotaUsage;
}

/**
 * Per-Carrier Execution Result
 */
export interface CarrierExecutionResult<T> {
  carrierCode: CarrierCode;
  carrierName: string;
  sourceProvider: string;
  sourceMode: CarrierIntegrationMode;
  sourceLabelVi: string;
  /** NOT_REQUESTED: LIVE search not run yet (cache-only load) — not an error. */
  status: 'SUCCESS' | 'EMPTY' | 'ERROR' | 'UNAVAILABLE' | 'NOT_REQUESTED';
  items: T[];
  error?: NormalizedCarrierError;
  warnings?: string[];
  /**
   * LIVE only: whether the whole carrier response matched the OpenAPI contract
   * (`FULL`) or only some items were usable (`PARTIAL`, malformed items dropped).
   */
  contractVerification?: 'FULL' | 'PARTIAL';
  /** LIVE only: network vs cache, fetch time and expiry. */
  freshness?: CarrierDataFreshness;
  /**
   * Prices only: carrier answer per departure × product, including departures it
   * did not price (with reason). Informational — never a failure while usable
   * offers exist.
   */
  offerAvailability?: OfferDepartureAvailability[];
  durationMs: number;
  nextPageCursor?: string;
}

/**
 * Carrier Registration Status & Capability Descriptor
 * Never claims a carrier is live-connected simply because credentials are configured.
 */
export interface CarrierRegistrationStatus extends CarrierDefinition {
  mode: CarrierIntegrationMode;
  connectionState: CarrierConnectionState;
  credentialsConfigured: boolean;
  liveVerified: boolean;
  isLiveConnected: boolean;
  statusLabelVi: string;
  capabilities: CarrierCapabilities;
  schedulesIntegration?: CarrierEndpointIntegrationStatus;
  pricesIntegration?: CarrierEndpointIntegrationStatus;
}

/**
 * Carrier Adapter Interface
 */
export interface CarrierAdapter {
  readonly carrierCode: CarrierCode;
  readonly carrierName: string;
  readonly shortName: string;
  readonly sourceProvider: string;

  getCapabilities(): CarrierCapabilities;
  getIntegrationMode(): CarrierIntegrationMode;
  setIntegrationMode(mode: CarrierIntegrationMode): void;
  getStatus(credentialsConfigured?: boolean, liveVerified?: boolean): CarrierRegistrationStatus;

  searchSchedules(
    query: NormalizedScheduleQuery,
    options?: CarrierCallOptions
  ): Promise<CarrierExecutionResult<ScheduleOption>>;

  searchVesselSchedules?(
    query: NormalizedVesselScheduleQuery,
    options?: CarrierCallOptions
  ): Promise<CarrierExecutionResult<NormalizedVesselSchedule>>;

  searchRates(
    request: NormalizedRateSearchRequest,
    options?: CarrierCallOptions
  ): Promise<CarrierExecutionResult<DemoFreightRateOffer>>;

  /** Validates a quotation request and returns what would be sent. Never calls the carrier. */
  prepareQuotationFromOffer?(
    request: NormalizedQuotationCreateRequest
  ): Promise<CarrierExecutionResult<NormalizedQuotationPreview>>;

  createQuotationFromOffer?(
    request: NormalizedQuotationCreateRequest
  ): Promise<CarrierExecutionResult<NormalizedQuotationResult>>;
}

/**
 * Resolves a truthful, non-misleading EndpointConnectionState for an individual API integration
 * (Commercial Schedules vs Prices & Quotations).
 */
export function resolveEndpointConnectionStatus(params: {
  endpointId: 'COMMERCIAL_SCHEDULES' | 'PRICES_AND_QUOTATIONS';
  labelVi: string;
  mode: CarrierIntegrationMode;
  baseUrl: string;
  credentialsConfigured: boolean;
  authorizedRuntime: boolean;
  liveVerifiedRuntime: boolean;
  lastVerifiedAt?: string;
  lastHttpStatus?: number;
  lastErrorMessageVi?: string;
}): CarrierEndpointIntegrationStatus {
  const {
    endpointId,
    labelVi,
    mode,
    baseUrl,
    credentialsConfigured,
    authorizedRuntime,
    liveVerifiedRuntime,
    lastVerifiedAt,
    lastHttpStatus,
    lastErrorMessageVi,
  } = params;

  let connectionState: EndpointConnectionState = 'NOT_CONFIGURED';
  let statusLabelVi = 'Chế độ DEMO / Mock (Không yêu cầu khóa API)';

  if (!credentialsConfigured) {
    connectionState = 'NOT_CONFIGURED';
    statusLabelVi =
      mode === 'LIVE'
        ? 'Chế độ LIVE — Chưa cấu hình khóa API (NOT_CONFIGURED)'
        : 'Đang dùng dữ liệu mô phỏng (DEMO · NOT_CONFIGURED)';
  } else if (liveVerifiedRuntime && mode === 'LIVE') {
    connectionState = 'LIVE_VERIFIED';
    statusLabelVi = 'Đã xác thực & kết nối LIVE thành công (LIVE_VERIFIED)';
  } else if (authorizedRuntime) {
    connectionState = 'AUTHORIZED';
    statusLabelVi =
      mode === 'LIVE'
        ? 'Đã xác thực thông tin cổng API (AUTHORIZED)'
        : 'Đã xác thực thông tin · Đang chạy DEMO (AUTHORIZED)';
  } else {
    connectionState = 'CONFIGURED_UNVERIFIED';
    statusLabelVi =
      mode === 'LIVE'
        ? 'Chế độ LIVE · Đã cấu hình khóa nhưng chưa xác minh phản hồi (CONFIGURED_UNVERIFIED)'
        : 'Đang chạy DEMO · Đã cấu hình khóa nhưng chưa xác minh (CONFIGURED_UNVERIFIED)';
  }

  return {
    endpointId,
    labelVi,
    mode,
    connectionState,
    credentialsConfigured,
    liveVerifiedRuntime: Boolean(
      credentialsConfigured && liveVerifiedRuntime && mode === 'LIVE'
    ),
    statusLabelVi,
    baseUrl,
    lastVerifiedAt,
    lastHttpStatus,
    lastErrorMessageVi,
  };
}

/**
 * Helper to derive honest connection status without falsely claiming LIVE connection
 * when credentials are merely present in environment variables.
 */
export function resolveCarrierConnectionStatus(params: {
  code: CarrierCode;
  name: string;
  shortName: string;
  sourceProvider: string;
  mode: CarrierIntegrationMode;
  capabilities: CarrierCapabilities;
  credentialsConfigured?: boolean;
  liveVerified?: boolean;
  isMockAdapterSupported?: boolean;
  schedulesIntegration?: CarrierEndpointIntegrationStatus;
  pricesIntegration?: CarrierEndpointIntegrationStatus;
}): CarrierRegistrationStatus {
  const {
    code,
    name,
    shortName,
    sourceProvider,
    mode,
    capabilities,
    credentialsConfigured = false,
    liveVerified = false,
    isMockAdapterSupported = true,
    schedulesIntegration,
    pricesIntegration,
  } = params;

  const hasAnyCapability =
    capabilities.supportsPointToPointSchedule ||
    capabilities.supportsVesselSchedule ||
    capabilities.supportsQuickQuotes ||
    capabilities.supportsQuickQuotesSpot;

  if (!hasAnyCapability && !isMockAdapterSupported) {
    return {
      code,
      name,
      shortName,
      sourceProvider,
      mode,
      connectionState: 'UNAVAILABLE',
      credentialsConfigured,
      liveVerified: false,
      isLiveConnected: false,
      statusLabelVi: 'Chưa tích hợp adapter (Dự kiến mở rộng)',
      capabilities,
      schedulesIntegration,
      pricesIntegration,
    };
  }

  if (mode === 'LIVE') {
    if (credentialsConfigured && liveVerified) {
      return {
        code,
        name,
        shortName,
        sourceProvider: `${code}_LIVE_API`,
        mode: 'LIVE',
        connectionState: 'LIVE_VERIFIED',
        credentialsConfigured: true,
        liveVerified: true,
        isLiveConnected: true,
        statusLabelVi: 'Đã kết nối API thực tế (LIVE_VERIFIED)',
        capabilities,
        schedulesIntegration,
        pricesIntegration,
      };
    }
    return {
      code,
      name,
      shortName,
      sourceProvider,
      mode: 'LIVE',
      connectionState: credentialsConfigured
        ? 'LIVE_ENABLED_UNVERIFIED'
        : 'UNAVAILABLE',
      credentialsConfigured,
      liveVerified: false,
      isLiveConnected: false,
      statusLabelVi: credentialsConfigured
        ? 'Chế độ LIVE (Đã cấu hình khóa nhưng chưa xác minh phản hồi thực tế)'
        : 'Chế độ LIVE (Thiếu Client ID / Secret — chưa kết nối)',
      capabilities,
      schedulesIntegration,
      pricesIntegration,
    };
  }

  // mode === 'MOCK'
  return {
    code,
    name,
    shortName,
    sourceProvider,
    mode: 'MOCK',
    connectionState: credentialsConfigured
      ? 'CREDENTIALS_CONFIGURED_UNVERIFIED'
      : 'DEMO_MOCK_ACTIVE',
    credentialsConfigured,
    liveVerified: false,
    isLiveConnected: false,
    statusLabelVi: credentialsConfigured
      ? 'Đang chạy DEMO / Mock (Đã cấu hình khóa API nhưng chưa bật kết nối thực tế)'
      : 'Đang chạy dữ liệu mô phỏng (DEMO / Mock)',
    capabilities,
    schedulesIntegration,
    pricesIntegration,
  };
}

/**
 * Redacts credentials, tokens, client secrets, and sensitive headers from logs or error details.
 */
export function redactSensitiveCarrierText(
  rawText: string | undefined,
  secretsToMask: Array<string | undefined> = []
): string {
  if (!rawText) return '';
  let result = rawText;
  for (const secret of secretsToMask) {
    if (secret && secret.trim().length >= 3) {
      result = result.split(secret.trim()).join('[REDACTED_SECRET]');
    }
  }
  result = result.replace(
    /(x-ibm-client-secret|x-ibm-client-id|client_secret|client_id|authorization)\s*[:=]\s*["']?([^"'\s,&]+)["']?/gi,
    '$1=[REDACTED]'
  );
  return result;
}

/**
 * ============================================================================
 * PLANNER FILTER CONTRACT (shared by frontend and backend)
 * One place that turns UI `PlannerSearchFilters` into carrier requests, so every
 * screen (Planner, Copilot, Smart Requests, Monitoring) reuses the same rules.
 * ============================================================================
 */

/**
 * Prices API v2.1.4 date rules (docs/openapi/Prices_API-v2.1.4.yaml):
 *  - earliestDepartureDate must be at least 4 calendar days ahead (otherwise the
 *    carrier silently substitutes request time + 4 days);
 *  - latestArrivalDate cannot be more than 42 days after earliestDepartureDate.
 */
export const PRICES_MIN_DEPARTURE_LEAD_DAYS = 4;
export const PRICES_MAX_CONTAINER_QUANTITY = 20;
export const PRICES_MAX_ARRIVAL_WINDOW_DAYS = 42;

/**
 * Prices API v2.1.4 FAQ "How do I handle Dangerous Goods in my quotation?":
 * IMO classes 1 (all divisions), 6.2 and 7 are excluded from web quotations.
 * The IMO class must be sent "as an enumerated type rather than a freeform
 * string", so the Planner offers a fixed list of the IMDG classes/divisions
 * that remain quotable.
 */
export const PRICES_PROHIBITED_DG_IMO_CLASSES: ReadonlySet<string> = new Set(['1', '6.2', '7']);
export const PRICES_ALLOWED_DG_IMO_CLASSES = [
  '2.1', '2.2', '2.3', '3', '4.1', '4.2', '4.3', '5.1', '5.2', '6.1', '8', '9',
] as const;

export function isProhibitedPricesImoClass(imo: string): boolean {
  const v = imo.trim();
  return PRICES_PROHIBITED_DG_IMO_CLASSES.has(v) || v.startsWith('1.') || v.startsWith('7.');
}

/**
 * The three DGP estimation modes from the same FAQ. The mode follows from what
 * the user declared; the final DGP is only set at booking.
 *  - FLAG_ONLY: `isHazardous` only → carrier default amount;
 *  - IMO_CLASS: + `imoClass` → most restrictive DGP for that class;
 *  - UN_NUMBER: + `unNumber` → DGP for that UN number (an IMO class may accompany it).
 */
export type PricesDgRequestMode = 'NONE' | 'FLAG_ONLY' | 'IMO_CLASS' | 'UN_NUMBER';

export function resolvePricesDgRequestMode(input: {
  isHazardous?: boolean;
  imoClass?: string;
  unNumber?: string;
}): PricesDgRequestMode {
  if (!input.isHazardous) return 'NONE';
  if ((input.unNumber || '').trim()) return 'UN_NUMBER';
  if ((input.imoClass || '').trim()) return 'IMO_CLASS';
  return 'FLAG_ONLY';
}

export function describePricesDgRequestMode(input: {
  isHazardous?: boolean;
  imoClass?: string;
  unNumber?: string;
}): { mode: PricesDgRequestMode; labelVi: string } {
  const mode = resolvePricesDgRequestMode(input);
  const labelVi =
    mode === 'UN_NUMBER'
      ? `DGP theo UN ${(input.unNumber || '').trim()}`
      : mode === 'IMO_CLASS'
        ? `DGP cao nhất của IMO ${(input.imoClass || '').trim()}`
        : mode === 'FLAG_ONLY'
          ? 'DGP mặc định (chỉ khai báo DG)'
          : 'Không khai báo DG';
  return { mode, labelVi };
}

/**
 * One dictionary for DCSA Commercial Schedules v1.0.2 `CutOffTime.cutOffDateTimeCode`
 * (docs/openapi/DCSA_Commercial_Schedules_API-v1.0.2.yaml). Every entry is a
 * carrier-provided deadline in port-local time with offset — never an opening
 * time or a guarantee of bookability. STA/SPA are booking *acceptance cut-offs*.
 * `uiCode` keeps the historical short codes used by stored snapshots.
 */
export const SCHEDULE_CUTOFF_DICTIONARY: Record<
  string,
  { uiCode: string; specName: string; labelVi: string; definitionVi: string }
> = {
  DCO: { uiCode: 'DOC', specName: 'Documentation cut-off', labelVi: 'Hạn nộp chứng từ / SI', definitionVi: 'Thời hạn gửi chi tiết làm vận đơn (Shipping Instruction).' },
  VCO: { uiCode: 'VGM', specName: 'VGM cut-off', labelVi: 'Hạn khai VGM', definitionVi: 'Thời hạn gửi phiếu cân VGM theo SOLAS.' },
  FCO: { uiCode: 'FCL', specName: 'FCL delivery cut-off', labelVi: 'Cut-off hạ container (CY)', definitionVi: 'Thời hạn cuối hạ container hàng (FCL) vào cảng xuất.' },
  LCO: { uiCode: 'LCO', specName: 'LCL delivery cut-off', labelVi: 'Cut-off hàng lẻ (CFS)', definitionVi: 'Chỉ áp dụng khi nhận hàng tại CFS.' },
  PCO: { uiCode: 'PCO', specName: 'Port cut-off', labelVi: 'Cut-off cảng', definitionVi: 'Thời hạn đóng bãi của cảng.' },
  ECP: { uiCode: 'ECP', specName: 'Empty container pick-up date and time', labelVi: 'Lấy container rỗng', definitionVi: 'Mốc lấy container rỗng do hãng cung cấp.' },
  EFC: { uiCode: 'EFC', specName: 'Earliest full-container delivery date', labelVi: 'Sớm nhất hạ container hàng', definitionVi: 'Mốc sớm nhất cảng nhận container hàng.' },
  RCO: { uiCode: 'RCO', specName: 'Reefer cut-off', labelVi: 'Cut-off container lạnh', definitionVi: 'Thời hạn hạ container lạnh.' },
  DGC: { uiCode: 'DGD', specName: 'Dangerous Goods cut-off', labelVi: 'Hạn khai hàng nguy hiểm', definitionVi: 'Thời hạn nộp hồ sơ hàng nguy hiểm.' },
  OBC: { uiCode: 'OBC', specName: 'OOG/BB cut-off', labelVi: 'Cut-off hàng quá khổ / rời', definitionVi: 'Thời hạn cho hàng quá khổ (OOG) / hàng rời (BB).' },
  TCO: { uiCode: 'TCO', specName: 'Transhipment cut-off', labelVi: 'Cut-off chuyển tải', definitionVi: 'Thời hạn cho hàng chuyển tải.' },
  STA: { uiCode: 'STA', specName: 'Standard booking acceptance', labelVi: 'Hạn nhận booking thường', definitionVi: 'Hạn chót hãng nhận booking hàng thường. Không phải giờ mở booking, không bảo đảm còn chỗ.' },
  SPA: { uiCode: 'SPA', specName: 'Special booking acceptance', labelVi: 'Hạn nhận booking hàng đặc biệt', definitionVi: 'Hạn chót hãng nhận booking hàng đặc biệt (DG, lạnh, quá khổ). Không phải giờ mở booking, không bảo đảm còn chỗ.' },
  CUA: { uiCode: 'CUA', specName: 'Customs Acceptance', labelVi: 'Hạn hải quan chấp nhận', definitionVi: 'Thời hạn hoàn tất thủ tục hải quan xuất khẩu.' },
  AFC: { uiCode: 'AFC', specName: 'Advanced filling cut-off', labelVi: 'Hạn khai báo trước (AFC)', definitionVi: 'Thời hạn khai báo trước theo yêu cầu hải quan nơi đến.' },
};

/**
 * Non-DCSA codes Hapag-Lloyd sends next to the spec codes (real vessel-schedules,
 * 2026-11-11: DGD, DOC, OOG, REF, SHI). These four usually mirror a DCSA code;
 * a pair is shown as one row only when both carry the same instant.
 */
export const CARRIER_CUTOFF_ALIASES: Record<string, string> = {
  DOC: 'DCO',
  DGD: 'DGC',
  OOG: 'OBC',
  REF: 'RCO',
};

const cutoffGroups: Record<string, import('./watchSettings').CutoffCategory> = {
  DCO: 'SI', SI: 'SI', DOCUMENTATION: 'SI', VCO: 'VGM', VGM: 'VGM',
  FCO: 'CY', FCL: 'CY', CY: 'CY', DGC: 'DG', DG: 'DG',
};
/** Shared by delivery and the server's SQL visibility predicate; aliases have one source of truth. */
export const CUTOFF_CATEGORY_BY_CODE: Readonly<Record<string, import('./watchSettings').CutoffCategory>> = {
  ...cutoffGroups,
  ...Object.fromEntries(Object.entries(CARRIER_CUTOFF_ALIASES).map(([alias, canonical]) =>
    [alias, cutoffGroups[canonical] ?? 'OTHER'])),
};

/** Exact published/legacy codes only; an unknown carrier code never acquires a guessed meaning. */
export function cutoffCategory(raw: string): import('./watchSettings').CutoffCategory {
  return CUTOFF_CATEGORY_BY_CODE[raw.trim().toUpperCase()] ?? 'OTHER';
}

export interface ResolvedCutOffCode {
  /** Raw code as sent by the carrier. */
  code: string;
  /** Spec (DCSA v1.0.2) code, or undefined for an unknown carrier code. */
  dcsaCode?: string;
  kind: 'DCSA' | 'CARRIER_ALIAS' | 'CARRIER_UNKNOWN';
  /** Key used to collapse rows with the same meaning (historical short code). */
  uiCode: string;
  name: string;
  labelVi: string;
  definitionVi: string;
}

/** Never drops a code: unknown carrier codes are shown raw, labelled "mã của hãng". */
export function resolveCutOffCode(raw: string): ResolvedCutOffCode {
  const code = (raw || '').trim().toUpperCase();
  const entry = SCHEDULE_CUTOFF_DICTIONARY[code];
  if (entry)
    return { code, dcsaCode: code, kind: 'DCSA', uiCode: entry.uiCode, name: `${entry.specName} (${code})`, labelVi: entry.labelVi, definitionVi: entry.definitionVi };
  const canonical = CARRIER_CUTOFF_ALIASES[code];
  const target = canonical ? SCHEDULE_CUTOFF_DICTIONARY[canonical] : undefined;
  if (canonical && target)
    return {
      code,
      dcsaCode: canonical,
      kind: 'CARRIER_ALIAS',
      uiCode: target.uiCode,
      name: `${code} (mã của hãng ~ ${canonical})`,
      labelVi: `${target.labelVi} · ${code} (mã của hãng)`,
      definitionVi: `Mã riêng của hãng, không thuộc DCSA v1.0.2; thường tương ứng ${canonical} (${target.specName}).`,
    };
  return {
    code,
    kind: 'CARRIER_UNKNOWN',
    uiCode: code,
    name: `${code} (mã của hãng)`,
    labelVi: `${code} (mã của hãng)`,
    definitionVi: 'Mã cut-off riêng của hãng, không thuộc danh mục DCSA v1.0.2 — hiển thị nguyên mã; hỏi hãng nếu cần.',
  };
}

/** Labels keyed by the stored short `CutOffMilestone.code` (uiCode). */
export function cutOffLabelVi(code: string, dcsaCode?: string): string | undefined {
  if (dcsaCode) {
    const resolved = resolveCutOffCode(dcsaCode);
    if (resolved.kind !== 'CARRIER_UNKNOWN') return resolved.labelVi;
  }
  return (
    Object.values(SCHEDULE_CUTOFF_DICTIONARY).find((e) => e.uiCode === code)?.labelVi ??
    (dcsaCode ? resolveCutOffCode(dcsaCode).labelVi : undefined)
  );
}

function addDaysYmd(ymd: string, days: number): string | undefined {
  const t = Date.parse(`${ymd.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(t)) return undefined;
  return new Date(t + days * 86_400_000).toISOString().slice(0, 10);
}

/** Earliest departure Prices accepts: today + 4 (UTC calendar day, same as the server check). */
export function pricesMinDepartureDate(referenceNow: Date = new Date()): string {
  return addDaysYmd(referenceNow.toISOString().slice(0, 10), PRICES_MIN_DEPARTURE_LEAD_DAYS)!;
}

/**
 * Per-API departure rule. Schedules search from the user's date (may be today);
 * Prices needs today + 4. The Prices date only differs from the user's date when
 * the user explicitly chose it ("Dùng dd/mm cho giá") — never silently.
 */
export function resolvePricesDeparture(
  filters: Pick<PlannerSearchFilters, 'etdFrom' | 'pricesEarliestDeparture'>,
  referenceNow: Date = new Date(),
): {
  pricesFrom: string;
  minPricesDate: string;
  /** User date is earlier than Prices accepts and no Prices-only date was chosen. */
  tooEarlyForPrices: boolean;
  /** A Prices-only date is in use (differs from the Schedules date). */
  usesPricesOnlyDate: boolean;
} {
  const minPricesDate = pricesMinDepartureDate(referenceNow);
  const chosen = filters.pricesEarliestDeparture || '';
  const usesPricesOnlyDate = Boolean(
    chosen && filters.etdFrom && chosen > filters.etdFrom.slice(0, 10),
  );
  const pricesFrom = usesPricesOnlyDate ? chosen : filters.etdFrom || '';
  return {
    pricesFrom,
    minPricesDate,
    tooEarlyForPrices: Boolean(pricesFrom) && pricesFrom.slice(0, 10) < minPricesDate,
    usesPricesOnlyDate,
  };
}

/** DEMO benchmark preset values. Only valid for MOCK; never silently sent to LIVE. */


/**
 * Computes valid current/future ISO dates (`YYYY-MM-DD`) for LIVE search initialization
 * so that historical demo snapshot dates never silently enter a LIVE request.
 */
export function computeValidLiveSearchDates(referenceNow: Date = new Date()): {
  etdFrom: string;
  etdTo: string;
  latestEta: string;
} {
  const addDays = (base: Date, days: number): string => {
    const d = new Date(base.getTime());
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  // Only the earliest departure is pre-filled (at the Prices lead so both APIs
  // work by default). ETD-end / ETA-end stay empty in LIVE: Prices caps
  // latestArrivalDate at 42 days itself and Schedules searches open-ended.
  return {
    etdFrom: addDays(referenceNow, PRICES_MIN_DEPARTURE_LEAD_DAYS),
    etdTo: '',
    latestEta: '',
  };
}

/**
 * Builds initial `PlannerSearchFilters` explicitly distinguished by mode:
 * - `'MOCK'`: DEMO benchmark preset (dates, 18000 kg, 2 containers), flagged via
 *   `isUsingDemoSnapshotDefaults` and `unconfirmedCargoFields`.
 * - `'LIVE'`: current/future dates and NO cargo weight / container quantity —
 *   the user must enter real values before Prices can be queried.
 */
export function buildInitialPlannerSearchFilters(
  mode: CarrierIntegrationMode = 'MOCK',
  referenceNow: Date = new Date()
): PlannerSearchFilters {
  const common: PlannerSearchFilters = {
    polCode: 'VNHPH',
    podCode: 'DEHAM',
    etdFrom: '',
    etdTo: '',
    latestEta: '',
    maxTransshipments: 99, // default: Tất cả (0, 1, 2 or 99 = any)
    serviceMode: 'CY/CY',
    priority: 'SHORTEST_TRANSIT',
    equipmentType: '40HC',
    quoteProductFilter: 'ALL',
    carrierFilter: 'ALL',
    maxBudgetPerContainerUsd: null,
    cargoGrossWeightUnit: 'KG',
    commodityTypeGroup: 'FAK',
    isHazardous: false,
    imoClass: '',
    unNumber: '',
    customerIdentifier: '',
    shippersOwnedContainer: false,
  };

  if (mode === 'LIVE') {
    return {
      ...common,
      ...computeValidLiveSearchDates(referenceNow),
      containerQuantity: undefined,
      cargoGrossWeightKg: undefined,
      isUsingDemoSnapshotDefaults: false,
      unconfirmedCargoFields: [],
    };
  }

  return {...common,polCode:'',podCode:'',containerQuantity:undefined,cargoGrossWeightKg:undefined,isUsingDemoSnapshotDefaults:false,unconfirmedCargoFields:[]};
}

/** Returns filters with a cargo field set (or confirmed) by the user. */
export function confirmPlannerCargoField<K extends PlannerCargoField>(
  filters: PlannerSearchFilters,
  field: K,
  value: PlannerSearchFilters[K]
): PlannerSearchFilters {
  const sources = { ...(filters.cargoFieldSources || {}) };
  delete sources[field];
  return {
    ...filters,
    [field]: value,
    unconfirmedCargoFields: (filters.unconfirmedCargoFields || []).filter((f) => f !== field),
    cargoFieldSources: sources,
  };
}

/** Marks cargo values as unconfirmed with their source (DEMO preset or AI email extraction). */
export function markUnconfirmedCargo(
  filters: PlannerSearchFilters,
  fields: PlannerCargoField[],
  source: CargoValueSource
): PlannerSearchFilters {
  const set = new Set([...(filters.unconfirmedCargoFields || []), ...fields]);
  const sources = { ...(filters.cargoFieldSources || {}) };
  for (const f of fields) sources[f] = source;
  return { ...filters, unconfirmedCargoFields: [...set], cargoFieldSources: sources };
}

/**
 * Removes unconfirmed DEMO preset cargo values (used when the backend reports LIVE
 * Prices). AI-extracted values are kept visible for the user to confirm — they are
 * still never sent to LIVE until confirmed.
 */
export function stripUnconfirmedDemoCargo(
  filters: PlannerSearchFilters
): PlannerSearchFilters {
  const pending = filters.unconfirmedCargoFields || [];
  const demo = pending.filter((f) => filters.cargoFieldSources?.[f] !== 'AI_EMAIL');
  if (demo.length === 0) return filters;
  const next: PlannerSearchFilters = {
    ...filters,
    unconfirmedCargoFields: pending.filter((f) => !demo.includes(f)),
  };
  for (const field of demo) next[field] = undefined;
  return next;
}

/**
 * Converts UI `PlannerSearchFilters` into `NormalizedScheduleQuery` and `NormalizedRateSearchRequest`.
 * With `strictLivePrices`, never injects DEMO defaults and drops any cargo value
 * still flagged as an unconfirmed DEMO preset, so the Prices validator rejects
 * the request instead of quoting with invented cargo data.
 */
export function mapPlannerFiltersToCarrierRequests(
  filters: PlannerSearchFilters,
  options?: { strictLivePrices?: boolean; strictLiveSchedules?: boolean }
): {
  scheduleQuery: NormalizedScheduleQuery;
  rateRequest: NormalizedRateSearchRequest;
} {
  const strictLivePrices = Boolean(options?.strictLivePrices);
  const strictLiveSchedules = Boolean(options?.strictLiveSchedules);
  const { receiptTypeAtOrigin, deliveryTypeAtDestination } =
    mapServiceModeToReceiptDelivery(filters.serviceMode);
  const latestEta =
    filters.latestEta && filters.latestEta !== 'Not provided'
      ? filters.latestEta
      : undefined;
  // In strict LIVE mode the DEMO snapshot date is passed through on purpose so the
  // carrier validators reject it explicitly (code *_HISTORICAL_OR_DEMO_DATE_IN_LIVE).

  const scheduleQuery: NormalizedScheduleQuery = {
    placeOfReceipt: filters.polCode,
    placeOfDelivery: filters.podCode,
    departureStartDate:
      filters.etdFrom || undefined,
    departureEndDate: filters.etdTo || undefined,
    arrivalEndDate: latestEta,
    maxTranshipment: filters.maxTransshipments,
    receiptTypeAtOrigin,
    deliveryTypeAtDestination,
    serviceMode: filters.serviceMode,
    carrierFilter: filters.carrierFilter || 'ALL',
  };

  const productIdentifiers = quoteProductIdentifiers(filters.quoteProductFilter);

  const unconfirmed = new Set(filters.unconfirmedCargoFields || []);
  const liveSafe = <T>(field: PlannerCargoField, value: T | undefined): T | undefined =>
    strictLivePrices && unconfirmed.has(field) ? undefined : value;

  const weight = liveSafe('cargoGrossWeightKg', filters.cargoGrossWeightKg);
  // Prices may use an explicitly chosen later date than Schedules (per-API rule).
  const earliestDepartureDate = resolvePricesDeparture(filters).pricesFrom;
  // The UI "Hạn ETA" filters schedules; for Prices it is capped at the API's 42-day
  // maximum (the widest valid request) instead of failing the whole price search.
  const maxArrival = earliestDepartureDate
    ? addDaysYmd(earliestDepartureDate, PRICES_MAX_ARRIVAL_WINDOW_DAYS)
    : undefined;
  const latestArrivalDate =
    latestEta && maxArrival && latestEta.slice(0, 10) > maxArrival ? maxArrival : latestEta;
  const quantity = liveSafe('containerQuantity', filters.containerQuantity);

  const rateRequest: NormalizedRateSearchRequest = {
    placeOfReceipt: filters.polCode,
    placeOfDelivery: filters.podCode,
    equipmentType: filters.equipmentType || '40HC',
    quantity,
    // No invented default: the Prices adapter owns the "both or neither" contract.
    ...(filters.commodityTypeGroup?.trim()
      ? { commodityTypeGroup: filters.commodityTypeGroup.trim().toUpperCase() }
      : {}),
    ...(filters.commodityTypeGroupNumber !== undefined
      ? { commodityTypeGroupNumber: filters.commodityTypeGroupNumber }
      : {}),
    cargoGrossWeight: weight,
    cargoGrossWeightUnit: filters.cargoGrossWeightUnit || 'KG',
    ...(filters.isHazardous !== undefined ? { isHazardous: filters.isHazardous } : {}),
    ...(filters.imoClass ? { imoClass: filters.imoClass } : {}),
    ...(filters.unNumber ? { unNumber: filters.unNumber } : {}),
    ...(filters.shippersOwnedContainer !== undefined
      ? { shippersOwnedContainer: filters.shippersOwnedContainer }
      : {}),
    ...(filters.isNonOperatingReefer !== undefined
      ? { isNonOperatingReefer: filters.isNonOperatingReefer }
      : {}),
    receiptTypeAtOrigin,
    deliveryTypeAtDestination,
    earliestDepartureDate,
    latestArrivalDate,
    productIdentifiers,
    ...(filters.customerIdentifier
      ? { customerIdentifier: filters.customerIdentifier }
      : {}),
    carrierFilter: filters.carrierFilter || 'ALL',
  };

  return { scheduleQuery, rateRequest };
}

/**
 * Separates schedule-service diagnostics and rate-service diagnostics so that
 * a successful schedule search with a failed price search never appears silently successful.
 */
export function extractActiveSearchDiagnostics(input: {
  scheduleDiagnostics?: CarrierExecutionResult<ScheduleOption>[];
  rateDiagnostics?: CarrierExecutionResult<DemoFreightRateOffer>[];
}): {
  scheduleErrors: CarrierExecutionResult<ScheduleOption>[];
  rateErrors: CarrierExecutionResult<DemoFreightRateOffer>[];
  hasScheduleError: boolean;
  hasRateError: boolean;
} {
  const scheduleDiagnostics = Array.isArray(input.scheduleDiagnostics)
    ? input.scheduleDiagnostics
    : [];
  const rateDiagnostics = Array.isArray(input.rateDiagnostics)
    ? input.rateDiagnostics
    : [];

  const scheduleErrors = scheduleDiagnostics.filter(
    (d) => d.status === 'ERROR' || d.status === 'UNAVAILABLE'
  );
  const rateErrors = rateDiagnostics.filter(
    (d) => d.status === 'ERROR' || d.status === 'UNAVAILABLE'
  );

  return {
    scheduleErrors,
    rateErrors,
    hasScheduleError: scheduleErrors.length > 0,
    hasRateError: rateErrors.length > 0,
  };
}

/**
 * Explicit "Kiểm tra kết nối" outcome for one API product. A probe is one
 * quota-counted call sent only after the user confirms its cost; it never runs
 * automatically.
 *  - CONNECTED: carrier answered with data (or an empty but valid answer);
 *  - BUSINESS: carrier answered with a business refusal → entitlement works;
 *  - ENTITLEMENT: HTTP 401/403 — credentials/subscription not accepted;
 *  - NETWORK: timeout, 5xx, network or malformed response;
 *  - NOT_SENT: blocked locally (MOCK, quota/gap guard, missing configuration).
 */
export type ProbeClassification = 'CONNECTED' | 'BUSINESS' | 'ENTITLEMENT' | 'NETWORK' | 'NOT_SENT';

export function classifyProbeResult(result: Pick<CarrierExecutionResult<unknown>, 'status' | 'sourceMode' | 'error' | 'freshness'>): {
  classification: ProbeClassification;
  labelVi: string;
} {
  if (result.sourceMode !== 'LIVE')
    return { classification: 'NOT_SENT', labelVi: 'Đang ở chế độ MOCK — không gọi hãng.' };
  // A REFRESH that reached the carrier and failed is classified by that real
  // answer, even though cached data is shown; only a local refusal is "not sent".
  const attempt = result.freshness?.origin === 'CACHE' ? result.freshness.refreshAttempt : undefined;
  if (result.freshness?.origin === 'CACHE' && !attempt)
    return {
      classification: 'NOT_SENT',
      labelVi: 'Chưa gửi: đang trong khoảng chờ giữa hai lượt gọi hoặc hết hạn mức — thử lại sau.',
    };
  const e = attempt?.error ?? result.error;
  if (!attempt && (result.status === 'SUCCESS' || result.status === 'EMPTY'))
    return {
      classification: 'CONNECTED',
      labelVi:
        result.status === 'EMPTY'
          ? 'Kết nối được: hãng trả lời hợp lệ nhưng không có kết quả cho tuyến mẫu.'
          : 'Kết nối được: hãng trả dữ liệu hợp lệ.',
    };
  if (!e || result.status === 'NOT_REQUESTED')
    return { classification: 'NOT_SENT', labelVi: 'Chưa gửi yêu cầu tới hãng.' };
  if (e.category === 'RATE_LIMIT' && /_LOCAL_/.test(e.code))
    return { classification: 'NOT_SENT', labelVi: `Chưa gửi: ${e.messageVi}` };
  if (/_CREDENTIALS_MISSING$|MISSING_LIVE_CUSTOMER_IDENTIFIER$/.test(e.code) || e.category === 'VALIDATION_ERROR')
    return { classification: 'NOT_SENT', labelVi: `Chưa gửi (cấu hình máy chủ): ${e.messageVi}` };
  if (e.category === 'AUTH_ERROR' || e.httpStatus === 401 || e.httpStatus === 403)
    return {
      classification: 'ENTITLEMENT',
      labelVi: 'Hãng từ chối quyền truy cập (401/403): kiểm tra khóa và gói đăng ký cho API này.',
    };
  if (e.category === 'BUSINESS_RESTRICTION')
    return {
      classification: 'BUSINESS',
      labelVi: `Kết nối được: hãng trả lỗi nghiệp vụ (${e.code}) cho tuyến mẫu — quyền truy cập hoạt động.`,
    };
  return { classification: 'NETWORK', labelVi: `Lỗi mạng/hãng: ${e.messageVi}` };
}

/** The supported carrier products behind the Planner's product filter. */
export function quoteProductIdentifiers(filter?: import("./types.ts").QuoteProductFilter): QuoteProductType[] {
  return filter && filter !== "ALL" ? [filter] : ["QUICK_QUOTES", "QUICK_QUOTES_SPOT"];
}
