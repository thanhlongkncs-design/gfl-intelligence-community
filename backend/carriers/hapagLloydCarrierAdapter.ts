import { simulationFetch } from "../simulationTransport.ts";
/**
 * Hapag-Lloyd carrier adapter (HLCU).
 *
 * Orchestrates DCSA Commercial Schedules v1.0.2 and Prices API v2.1.4 with
 * independent DEMO (MOCK) / LIVE configuration per API product:
 *   - contracts, validation and HTTP clients live in hapagLloydScheduleAdapter.ts
 *     and hapagLloydPricesAdapter.ts;
 *   - this file owns runtime config, truthful verification state, and routes every
 *     LIVE call through one LiveRequestGuard per product (quota + cache + dedup).
 *
 * Quota grouping (verified against docs/openapi): each YAML is one API product.
 *   SCHEDULES: GET /point-to-point-routes, GET /vessel-schedules
 *   PRICES:    POST /prices, POST /quotations
 */
import { createHash } from 'node:crypto';
import type {
  CarrierCapabilities,
  CarrierCode,
  CarrierIntegrationMode,
  DemoFreightRateOffer,
  NormalizedQuotationPreview,
  NormalizedQuotationResult,
  NormalizedVesselSchedule,
  ScheduleOption,
} from '../../shared/types.ts';
import type { CarrierCatalogSource } from '../carrierCatalog.ts';
import { demoPlannerPrices, demoPlannerSchedules } from './demoPlannerData.ts';
import {
  type CarrierAdapter,
  type CarrierCallOptions,
  type CarrierExecutionResult,
  type CarrierRegistrationStatus,
  type NormalizedCarrierError,
  type NormalizedQuotationCreateRequest,
  type NormalizedRateSearchRequest,
  type NormalizedScheduleQuery,
  type NormalizedVesselScheduleQuery,
  type LiveQuotaStatus,
  UI_TO_ISO_EQUIPMENT_MAP,
  parseCarrierRateLimitHeaders,
  resolveCarrierConnectionStatus,
  resolveEndpointConnectionStatus,
} from '../../shared/carrierCore.ts';
import {
  HapagLloydSchedulesHttpClient,
  HL_DCSA_SCHEDULES_PRODUCTION_SERVER_URL,
  normalizeHapagPointToPointResponse,
  normalizeHapagVesselScheduleResponse,
  validateAndMapHapagScheduleQuery,
  validateAndMapHapagVesselScheduleQuery,
} from './hapagLloydScheduleAdapter.ts';
import {
  buildAndValidateHapagOfferRequest,
  buildAndValidateHapagQuotationRequest,
  HapagLloydPricesHttpClient,
  HL_PRICES_PRODUCTION_SERVER_URL,
  normalizeHapagOfferResponse,
  normalizeHapagQuotationResponse,
  validateSelectedValueAddedServices,
  type HlQuotationFromOfferRequest,
} from './hapagLloydPricesAdapter.ts';
import {
  describeLiveGuardRejectionVi,
  type LiveGuardOutcome,
  type LiveGuardSettings,
  LiveRequestGuard,
  type LiveUsageStore,
} from './liveRequestGuard.ts';

/** Key-order independent JSON, so equal content always serializes identically. */
function stableStringify(value: unknown): string {
  const stable = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(stable)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .filter(([, x]) => x !== undefined)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, x]) => [k, stable(x)]),
          )
        : v;
  return JSON.stringify(stable(value));
}
/** The offer without GFL display/link fields: everything else is a carrier term. */
function commercialOfferTerms(offer: DemoFreightRateOffer): Record<string, unknown> {
  const { id, scheduleId, sourceProvider, sourceLabelVi, ...terms } = offer;
  return terms;
}
const stableHash = (value: unknown): string =>
  createHash('sha256').update(stableStringify(value)).digest('hex');

export interface HapagLloydAdapterRuntimeConfig {
  mode?: CarrierIntegrationMode;
  schedulesMode?: CarrierIntegrationMode;
  pricesMode?: CarrierIntegrationMode;
  schedulesBaseUrl?: string;
  pricesBaseUrl?: string;
  clientId?: string;
  clientSecret?: string;
  schedulesClientId?: string;
  schedulesClientSecret?: string;
  pricesClientId?: string;
  pricesClientSecret?: string;
  defaultCustomerIdentifier?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  enableLiveQuotations?: boolean;
  /** Shared operator consent + runtime authorization; re-read before every LIVE write. */
  liveQuotationPolicy?: () => Promise<boolean>;
  /**
   * LIVE quota + cache settings per API product. `null` = unlimited, no cache
   * (default for adapters not configured by the server, e.g. unit tests).
   * `store` persists usage across restarts.
   */
  liveQuota?: {
    store?: LiveUsageStore;
    schedules?: LiveGuardSettings | null;
    prices?: LiveGuardSettings | null;
  };
}

type LiveApi = 'SCHEDULES' | 'PRICES';

interface EndpointState {
  authorized: boolean;
  liveVerified: boolean;
  lastVerifiedAt?: string;
  lastError?: string;
  fingerprint: string;
}

const LABELS = {
  schedules: {
    live: 'API Trực tiếp (Hapag-Lloyd DCSA v1.0.2)',
    mock: 'Dữ liệu mô phỏng (DEMO · Chuẩn DCSA v1.0.2)',
  },
  vessel: {
    live: 'API Lịch Tàu (Hapag-Lloyd DCSA v1.0.2)',
    mock: 'Dữ liệu lịch tàu mô phỏng (DEMO · DCSA v1.0.2)',
  },
  prices: {
    live: 'API Giá Trực tiếp (Hapag-Lloyd Prices v2.1.4)',
    mock: 'Báo giá mô phỏng (DEMO · Chuẩn Prices API v2.1.4)',
  },
  quotation: {
    live: 'API Tạo Báo Giá (Hapag-Lloyd POST /quotations)',
    liveLocked: 'API Tạo Báo Giá (Đang khóa an toàn ở chế độ LIVE)',
    mock: 'Báo giá chính thức mô phỏng (DEMO · POST /quotations)',
  },
} as const;

/** "API … (Hapag-Lloyd DCSA v1.0.2)" → "API … (Hapag-Lloyd DCSA v1.0.2 · Đã xác thực)" */
function withNote(label: string, note: string): string {
  return label.endsWith(')')
    ? `${label.slice(0, -1)} · ${note})`
    : `${label} · ${note}`;
}

const API_LABEL_VI: Record<LiveApi, string> = {
  SCHEDULES: 'Hapag-Lloyd Commercial Schedules API',
  PRICES: 'Hapag-Lloyd Prices API',
};

export class HapagLloydCarrierAdapter implements CarrierAdapter {
  readonly carrierCode: CarrierCode = 'HLCU';
  readonly carrierName = 'Hapag-Lloyd';
  readonly shortName = 'Hapag-Lloyd';
  readonly sourceProvider = 'HAPAG_LLOYD_DEMO';

  private mode: CarrierIntegrationMode = 'MOCK';
  private schedulesMode: CarrierIntegrationMode = 'MOCK';
  private pricesMode: CarrierIntegrationMode = 'MOCK';
  private schedulesBaseUrl: string = HL_DCSA_SCHEDULES_PRODUCTION_SERVER_URL;
  private pricesBaseUrl: string = HL_PRICES_PRODUCTION_SERVER_URL;
  private schedulesClientId = '';
  private schedulesClientSecret = '';
  private pricesClientId = '';
  private pricesClientSecret = '';
  private defaultCustomerIdentifier = '';
  private timeoutMs = 20000;
  private fetchImpl?: typeof fetch;
  private enableLiveQuotations = false;
  private liveQuotationPolicy?: () => Promise<boolean>;
  private quotationVerification: { state: 'UNVERIFIED' | 'VERIFIED' | 'UNAVAILABLE'; lastVerifiedAt?: string } = { state: 'UNVERIFIED' };

  /** Server-side registry of verified offers (offerId / carrierOfferRequestReference). */
  private verifiedOffers = new Map<string, DemoFreightRateOffer>();

  /** Truthful runtime verification per API product. */
  private readonly state: Record<LiveApi, EndpointState> = {
    SCHEDULES: { authorized: false, liveVerified: false, fingerprint: '' },
    PRICES: { authorized: false, liveVerified: false, fingerprint: '' },
  };

  /** One guard per API product: quota, cache, dedup, persistence. */
  private readonly guards: Record<LiveApi, LiveRequestGuard> = {
    SCHEDULES: new LiveRequestGuard('SCHEDULES'),
    PRICES: new LiveRequestGuard('PRICES'),
  };

  private capabilities: CarrierCapabilities = {
    supportsPointToPointSchedule: true,
    supportsVesselSchedule: true,
    supportsQuickQuotes: true,
    supportsQuickQuotesSpot: true,
    supportsTrackAndTrace: false,
  };

  catalog?: CarrierCatalogSource;

  constructor(
    initialConfig:
      CarrierIntegrationMode | HapagLloydAdapterRuntimeConfig = 'MOCK',
  ) {
    this.configureRuntime(
      typeof initialConfig === 'string'
        ? { mode: initialConfig }
        : initialConfig,
    );
  }

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  configureRuntime(config: HapagLloydAdapterRuntimeConfig): void {
    this.schedulesMode =
      config.schedulesMode ?? config.mode ?? this.schedulesMode;
    this.pricesMode = config.pricesMode ?? config.mode ?? this.pricesMode;
    this.mode =
      this.schedulesMode === 'LIVE' || this.pricesMode === 'LIVE'
        ? 'LIVE'
        : 'MOCK';

    if (config.schedulesBaseUrl)
      this.schedulesBaseUrl = config.schedulesBaseUrl.trim();
    if (config.pricesBaseUrl) this.pricesBaseUrl = config.pricesBaseUrl.trim();
    const pick = (specific?: string, shared?: string, current = '') =>
      specific !== undefined || shared !== undefined
        ? (specific ?? shared ?? '').trim()
        : current;
    this.schedulesClientId = pick(
      config.schedulesClientId,
      config.clientId,
      this.schedulesClientId,
    );
    this.schedulesClientSecret = pick(
      config.schedulesClientSecret,
      config.clientSecret,
      this.schedulesClientSecret,
    );
    this.pricesClientId = pick(
      config.pricesClientId,
      config.clientId,
      this.pricesClientId,
    );
    this.pricesClientSecret = pick(
      config.pricesClientSecret,
      config.clientSecret,
      this.pricesClientSecret,
    );
    if (config.defaultCustomerIdentifier !== undefined) {
      this.defaultCustomerIdentifier = config.defaultCustomerIdentifier.trim();
    }
    if (typeof config.timeoutMs === 'number' && config.timeoutMs > 0) {
      this.timeoutMs = config.timeoutMs;
    }
    if (config.fetchImpl && config.fetchImpl !== this.fetchImpl) {
      this.fetchImpl = config.fetchImpl;
      // A different transport must never be answered from the old one's cache.
      this.guards.SCHEDULES.invalidate();
      this.guards.PRICES.invalidate();
    }
    if (config.enableLiveQuotations !== undefined) {
      this.enableLiveQuotations = Boolean(config.enableLiveQuotations);
    }
    if (config.liveQuotationPolicy) this.liveQuotationPolicy = config.liveQuotationPolicy;
    if (config.liveQuota) {
      const { store, schedules, prices } = config.liveQuota;
      this.guards.SCHEDULES.useStore(store);
      this.guards.PRICES.useStore(store);
      // configure() keeps usage counters: raising a limit never resets consumed requests.
      if (schedules !== undefined) this.guards.SCHEDULES.configure(schedules);
      if (prices !== undefined) this.guards.PRICES.configure(prices);
    }
    this.syncFingerprints();
  }

  /**
   * Resets verification AND drops cached / in-flight LIVE responses for each API
   * whose effective mode, base URL or credentials changed. Quota usage is kept.
   */
  private syncFingerprints(): void {
    const next: Record<LiveApi, string> = {
      SCHEDULES: [
        this.schedulesMode,
        this.schedulesBaseUrl,
        this.schedulesClientId,
        this.schedulesClientSecret,
      ].join('\u0000'),
      PRICES: [
        this.pricesMode,
        this.pricesBaseUrl,
        this.pricesClientId,
        this.pricesClientSecret,
        this.defaultCustomerIdentifier,
      ].join('\u0000'),
    };
    for (const api of ['SCHEDULES', 'PRICES'] as const) {
      if (next[api] === this.state[api].fingerprint) continue;
      this.state[api] = {
        authorized: false,
        liveVerified: false,
        fingerprint: next[api],
      };
      this.guards[api].invalidate();
      if (api === 'PRICES') {
        this.verifiedOffers.clear();
        this.quotationVerification = { state: 'UNVERIFIED' };
      }
    }
  }

  /**
   * Hash of the effective Schedules + Prices configuration (mode, base URL,
   * credentials, customer). Changes whenever LIVE verification is reset; used to
   * bind AI provenance records to the configuration that produced them.
   */
  getConfigFingerprint(): string {
    return createHash('sha256')
      .update(
        `${this.state.SCHEDULES.fingerprint}\u0001${this.state.PRICES.fingerprint}`,
      )
      .digest('hex')
      .slice(0, 24);
  }

  async isLiveQuotationCreationEnabled(): Promise<boolean> {
    if (this.liveQuotationPolicy) {
      try {
        return await this.liveQuotationPolicy();
      } catch {
        return false;
      }
    }
    return this.enableLiveQuotations;
  }

  getQuotationVerification() {
    return { ...this.quotationVerification };
  }

  private quotationDisabledError() {
    return this.error(
      'LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT', 'AUTH_ERROR',
      'Quotation LIVE đang tắt hoặc runtime chưa được cho phép. Kiểm tra Cài đặt → Tích hợp hãng tàu; chưa gửi gì tới hãng.',
      'LIVE quotation requires current persisted operator consent and independent runtime authorization.',
    );
  }

  getCapabilities(): CarrierCapabilities {
    return { ...this.capabilities };
  }

  getIntegrationMode(): CarrierIntegrationMode {
    return this.mode;
  }

  getSchedulesMode(): CarrierIntegrationMode {
    return this.schedulesMode;
  }

  getPricesMode(): CarrierIntegrationMode {
    return this.pricesMode;
  }

  setIntegrationMode(mode: CarrierIntegrationMode): void {
    this.configureRuntime({ schedulesMode: mode, pricesMode: mode });
  }

  setSchedulesMode(mode: CarrierIntegrationMode): void {
    this.configureRuntime({ schedulesMode: mode, pricesMode: this.pricesMode });
  }

  setPricesMode(mode: CarrierIntegrationMode): void {
    this.configureRuntime({
      schedulesMode: this.schedulesMode,
      pricesMode: mode,
    });
  }

  hasSchedulesCredentials(): boolean {
    return Boolean(this.schedulesClientId && this.schedulesClientSecret);
  }

  hasPricesCredentials(): boolean {
    return Boolean(this.pricesClientId && this.pricesClientSecret);
  }

  getLiveQuotaUsage(): LiveQuotaStatus {
    return {
      schedules: this.guards.SCHEDULES.getUsage(),
      prices: this.guards.PRICES.getUsage(),
    };
  }

  // ---------------------------------------------------------------------------
  // Verified offers (server-side source of truth for quotation creation)
  // ---------------------------------------------------------------------------

  registerVerifiedOffer(offer: DemoFreightRateOffer): void {
    if (offer.id) this.verifiedOffers.set(offer.id, offer);
    if (offer.carrierOfferRequestReference) {
      this.verifiedOffers.set(offer.carrierOfferRequestReference, offer);
    }
  }

  getVerifiedOffer(
    offerId: string,
    mode: CarrierIntegrationMode,
  ): DemoFreightRateOffer | undefined {
    const key = (offerId || '').trim();
    if (!key) return undefined;
    const direct = this.verifiedOffers.get(key);
    if (direct && direct.sourceMode === mode) return direct;
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------------

  getStatus(
    credentialsConfigured?: boolean,
    liveVerified?: boolean,
  ): CarrierRegistrationStatus {
    const hasAnyAdapterCreds =
      this.hasSchedulesCredentials() || this.hasPricesCredentials();
    const schedCreds = hasAnyAdapterCreds
      ? this.hasSchedulesCredentials()
      : Boolean(credentialsConfigured);
    const pricesCreds = hasAnyAdapterCreds
      ? this.hasPricesCredentials()
      : Boolean(credentialsConfigured);

    const endpoint = (
      api: LiveApi,
      creds: boolean,
      mode: CarrierIntegrationMode,
    ) => {
      const st = this.state[api];
      const verified =
        creds && mode === 'LIVE' && (liveVerified ?? st.liveVerified);
      return {
        verified,
        status: resolveEndpointConnectionStatus({
          endpointId:
            api === 'SCHEDULES'
              ? 'COMMERCIAL_SCHEDULES'
              : 'PRICES_AND_QUOTATIONS',
          labelVi:
            api === 'SCHEDULES'
              ? 'DCSA Commercial Schedules v1.0.2'
              : 'Hapag-Lloyd Prices API v2.1.4',
          mode,
          baseUrl:
            api === 'SCHEDULES' ? this.schedulesBaseUrl : this.pricesBaseUrl,
          credentialsConfigured: creds,
          authorizedRuntime: st.authorized || verified,
          liveVerifiedRuntime: verified,
          lastVerifiedAt: st.lastVerifiedAt,
          lastErrorMessageVi: st.lastError,
        }),
      };
    };
    const sched = endpoint('SCHEDULES', schedCreds, this.schedulesMode);
    const prices = endpoint('PRICES', pricesCreds, this.pricesMode);

    return {
      ...resolveCarrierConnectionStatus({
        code: this.carrierCode,
        name: this.carrierName,
        shortName: this.shortName,
        sourceProvider:
          this.mode === 'LIVE' ? 'HAPAG_LLOYD_LIVE' : this.sourceProvider,
        mode: this.mode,
        capabilities: this.capabilities,
        credentialsConfigured: schedCreds || pricesCreds,
        liveVerified: sched.verified || prices.verified,
        isMockAdapterSupported: true,
      }),
      schedulesIntegration: sched.status,
      pricesIntegration: prices.status,
    };
  }

  // ---------------------------------------------------------------------------
  // Shared LIVE helpers
  // ---------------------------------------------------------------------------

  private result<T>(
    mode: CarrierIntegrationMode,
    sourceProvider: string,
    sourceLabelVi: string,
    status: CarrierExecutionResult<T>['status'],
    startMs: number,
    extra: Partial<CarrierExecutionResult<T>> = {},
  ): CarrierExecutionResult<T> {
    return {
      carrierCode: this.carrierCode,
      carrierName: this.carrierName,
      sourceProvider,
      sourceMode: mode,
      sourceLabelVi,
      status,
      items: [],
      durationMs: Date.now() - startMs,
      ...extra,
    };
  }

  private error(
    code: string,
    category: NormalizedCarrierError['category'],
    messageVi: string,
    technicalDetail: string,
  ): NormalizedCarrierError {
    return {
      carrierCode: this.carrierCode,
      carrierName: this.carrierName,
      category,
      code,
      messageVi,
      technicalDetail,
    };
  }

  private recordFailure(api: LiveApi, err: NormalizedCarrierError): void {
    const st = this.state[api];
    if (err.category === 'AUTH_ERROR') st.authorized = false;
    st.liveVerified = false;
    st.lastError = err.messageVi;
  }

  private recordContract(
    api: LiveApi,
    verified: boolean,
    lastError?: string,
  ): void {
    const st = this.state[api];
    st.authorized = true;
    st.liveVerified = verified;
    if (verified) st.lastVerifiedAt = new Date().toISOString();
    st.lastError = lastError;
  }

  private missingCredentials(api: LiveApi, startMs: number, purpose = '') {
    const err = this.error(
      `${api}_CREDENTIALS_MISSING`,
      'AUTH_ERROR',
      `Chế độ LIVE của ${API_LABEL_VI[api]} đã bật nhưng chưa cấu hình X-IBM-Client-Id / X-IBM-Client-Secret trên máy chủ${purpose}.`,
      `HAPAG_LLOYD_CLIENT_ID and HAPAG_LLOYD_CLIENT_SECRET are required when HAPAG_LLOYD_${api}_MODE=LIVE.`,
    );
    this.state[api].authorized = false;
    this.state[api].liveVerified = false;
    this.state[api].lastError = err.messageVi;
    return this.result<never>(
      'LIVE',
      this.liveProvider(api),
      'Chế độ LIVE (Chưa cấu hình khóa xác thực)',
      'UNAVAILABLE',
      startMs,
      { error: err },
    );
  }

  private liveProvider(api: LiveApi): string {
    return api === 'SCHEDULES'
      ? 'HAPAG_LLOYD_DCSA_LIVE'
      : 'HAPAG_LLOYD_PRICES_LIVE';
  }

  private cacheKey(api: LiveApi, endpoint: string, params: unknown): string {
    const configHash = createHash('sha256')
      .update(this.state[api].fingerprint)
      .digest('hex')
      .slice(0, 16);
    return `${configHash}|${endpoint}|${JSON.stringify(params)}`;
  }

  /**
   * Runs one LIVE HTTP call through the product's guard and turns refusals into
   * results. Returns `{ done }` when the caller must return immediately, otherwise
   * the HTTP outcome plus freshness metadata. `trusted` is false for cached data
   * or calls that finished after a configuration change — those never update
   * verification state.
   */
  private async callLive<R extends { ok: boolean }>(
    api: LiveApi,
    endpoint: string,
    params: unknown,
    call: () => Promise<R>,
    ctx: {
      label: string;
      startMs: number;
      options?: CarrierCallOptions;
      cacheUntil?: (value: R, fetchedAt: number) => number | undefined;
    },
  ): Promise<
    | { done: CarrierExecutionResult<never> }
    | {
        res: R;
        trusted: boolean;
        freshness: CarrierExecutionResult<never>['freshness'];
        /** Vietnamese note when a refresh was refused and cached data is shown instead. */
        note?: string;
      }
  > {
    const outcome: LiveGuardOutcome<R> = await this.guards[api].run(
      this.cacheKey(api, endpoint, params),
      call,
      {
        policy: ctx.options?.livePolicy,
        cacheUntil: ctx.cacheUntil,
        purpose: ctx.options?.purpose,
      },
    );
    if (!outcome.ok) {
      const notRequested = outcome.reason === 'NOT_CACHED';
      const err = this.error(
        notRequested
          ? `${api}_LIVE_NOT_REQUESTED`
          : `${api}_LOCAL_${
              outcome.reason === 'DAILY_LIMIT'
                ? 'DAILY_QUOTA'
                : outcome.reason === 'CARRIER_LIMIT'
                  ? 'CARRIER_QUOTA'
                  : outcome.reason === 'ALLOCATION'
                  ? 'ALLOCATION'
                  : 'MIN_INTERVAL'
            }_GUARD`,
        notRequested ? 'LIVE_NOT_ACTIVATED' : 'RATE_LIMIT',
        describeLiveGuardRejectionVi(API_LABEL_VI[api], outcome),
        `Local LIVE guard: ${outcome.reason}; retry after ${outcome.retryAfterMs} ms. No request was sent to the carrier.`,
      );
      return {
        done: this.result(
          'LIVE',
          this.liveProvider(api),
          ctx.label,
          notRequested ? 'NOT_REQUESTED' : 'ERROR',
          ctx.startMs,
          {
            error: err,
            freshness: notRequested ? { origin: 'NOT_REQUESTED' } : undefined,
          },
        ),
      };
    }
    if (!outcome.currentConfig) {
      return {
        done: this.result(
          'LIVE',
          this.liveProvider(api),
          ctx.label,
          'ERROR',
          ctx.startMs,
          {
            error: this.error(
              `${api}_CONFIG_CHANGED_DURING_REQUEST`,
              'API_ERROR',
              'Cấu hình API vừa thay đổi trong lúc tra cứu. Kết quả cũ đã bị loại bỏ — vui lòng tra cứu lại.',
              'Response belongs to a previous credential/base URL/mode configuration and was discarded.',
            ),
          },
        ),
      };
    }
    // A refresh the carrier refuses (e.g. 409 business error, 5xx) never wipes
    // still-valid cached results: keep showing them and say why.
    const failed = outcome.value as R & { error?: { messageVi?: string } };
    const kept =
      !failed.ok && ctx.options?.livePolicy === 'REFRESH'
        ? this.guards[api].peek<R>(this.cacheKey(api, endpoint, params))
        : undefined;
    if (kept) {
      return {
        res: kept.value,
        trusted: false,
        note: `Làm mới chưa thành công (${failed.error?.messageVi || 'lỗi từ hãng'}). Đang hiển thị kết quả đã lưu còn hạn.`,
        freshness: {
          origin: 'CACHE',
          fetchedAt: new Date(kept.fetchedAt).toISOString(),
          expiresAt: new Date(kept.expiresAt).toISOString(),
          // The request was really sent (and used quota); keep its answer for the probe.
          ...(outcome.origin === 'NETWORK' && failed.error
            ? { refreshAttempt: { sentAt: new Date(outcome.fetchedAt).toISOString(), error: failed.error as NormalizedCarrierError } }
            : {}),
        },
      };
    }
    return {
      res: outcome.value,
      trusted: outcome.origin === 'NETWORK',
      note: outcome.refreshRefused
        ? `Chưa làm mới được: ${describeLiveGuardRejectionVi(
            API_LABEL_VI[api],
            {
              ok: false,
              reason: outcome.refreshRefused,
              retryAfterMs: this.guards[api].msUntilAllowed(
                ctx.options?.purpose,
              ),
            },
          )} Đang hiển thị kết quả đã lưu.`
        : undefined,
      freshness: {
        origin: outcome.origin,
        fetchedAt: new Date(outcome.fetchedAt).toISOString(),
        expiresAt: outcome.expiresAt
          ? new Date(outcome.expiresAt).toISOString()
          : undefined,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Schedules: GET /point-to-point-routes
  // ---------------------------------------------------------------------------

  async searchSchedules(
    query: NormalizedScheduleQuery,
    options?: CarrierCallOptions,
  ): Promise<CarrierExecutionResult<ScheduleOption>> {
    const startMs = Date.now();
    const mode = this.schedulesMode;
    const label =
      mode === 'LIVE' ? LABELS.schedules.live : LABELS.schedules.mock;
    const provider =
      mode === 'LIVE' ? this.liveProvider('SCHEDULES') : this.sourceProvider;
    const validation = validateAndMapHapagScheduleQuery(query, {
      strictLiveMode: mode === 'LIVE',
    });
    if (!validation.valid) {
      return this.result(mode, provider, label, 'ERROR', startMs, {
        error: validation.error,
      });
    }

    if (mode === 'LIVE') {
      const client = this.createSchedulesHttpClient();
      if (!client.isConfigured())
        return this.missingCredentials('SCHEDULES', startMs);
      const live = await this.callLive(
        'SCHEDULES',
        'point-to-point-routes',
        validation.params,
        () => client.fetchPointToPointRoutes(validation.params),
        {
          label,
          startMs,
          options,
          cacheUntil: (r, at) =>
            r.ok &&
            normalizeHapagPointToPointResponse(r.data, 'LIVE').errors.length ===
              0
              ? this.guards.SCHEDULES.defaultExpiry(at)
              : undefined,
        },
      );
      if ('done' in live) return live.done;
      const { res: httpRes, trusted, freshness, note } = live;
      // CRITICAL: never fall back to MOCK when a LIVE request fails.
      if (!httpRes.ok) {
        if (trusted) this.recordFailure('SCHEDULES', httpRes.error);
        return this.result('LIVE', provider, label, 'ERROR', startMs, {
          error: httpRes.error,
        });
      }
      const { schedules, errors, warnings } =
        normalizeHapagPointToPointResponse(httpRes.data, 'LIVE');
      if (errors.length > 0) {
        if (trusted)
          this.recordContract('SCHEDULES', false, errors[0].messageVi);
        return this.result('LIVE', provider, label, 'ERROR', startMs, {
          error: errors[0],
          warnings: warnings.length ? warnings : undefined,
        });
      }
      if (trusted) this.recordContract('SCHEDULES', true);
      return this.result(
        'LIVE',
        provider,
        withNote(label, 'Đã xác thực'),
        schedules.length ? 'SUCCESS' : 'EMPTY',
        startMs,
        {
          items: schedules,
          warnings:
            note || warnings.length
              ? [...(note ? [note] : []), ...warnings]
              : undefined,
          contractVerification: 'FULL',
          freshness,
          nextPageCursor: httpRes.nextPageCursor,
        },
      );
    }

    const params = validation.params;
    // Seeded demo routes follow today's timeline (backend/carriers/demoPlannerData.ts).
    const schedules = demoPlannerSchedules((await this.catalog?.schedules()) || []).filter(
      (s) =>
        s.carrierCode === 'HLCU' &&
        s.pol.unlocode === params.placeOfReceipt &&
        s.pod.unlocode === params.placeOfDelivery,
    );
    const warnings: string[] = [];
    const filtered = schedules.filter((opt) => {
      if (
        params.maxTranshipment !== undefined &&
        opt.transshipmentCount !== undefined &&
        opt.transshipmentCount > params.maxTranshipment
      )
        return false;
      const etdDate = opt.etd.split(' ')[0];
      if (params.departureStartDate && etdDate < params.departureStartDate)
        return false;
      if (params.departureEndDate && etdDate > params.departureEndDate)
        return false;
      return true;
    });
    return this.result(
      'MOCK',
      this.sourceProvider,
      label,
      filtered.length ? 'SUCCESS' : 'EMPTY',
      startMs,
      {
        items: filtered,
        warnings: warnings.length ? warnings : undefined,
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Schedules: GET /vessel-schedules
  // ---------------------------------------------------------------------------

  async searchVesselSchedules(
    query: NormalizedVesselScheduleQuery,
    options?: CarrierCallOptions,
  ): Promise<CarrierExecutionResult<NormalizedVesselSchedule>> {
    const startMs = Date.now();
    const mode = this.schedulesMode;
    const label = mode === 'LIVE' ? LABELS.vessel.live : LABELS.vessel.mock;
    const provider =
      mode === 'LIVE' ? this.liveProvider('SCHEDULES') : this.sourceProvider;
    const validation = validateAndMapHapagVesselScheduleQuery(query);
    if (!validation.valid) {
      return this.result(mode, provider, label, 'ERROR', startMs, {
        error: validation.error,
      });
    }

    if (mode === 'LIVE') {
      const client = this.createSchedulesHttpClient();
      if (!client.isConfigured())
        return this.missingCredentials('SCHEDULES', startMs);
      const live = await this.callLive(
        'SCHEDULES',
        'vessel-schedules',
        validation.params,
        () => client.fetchVesselSchedules(validation.params),
        {
          label,
          startMs,
          options,
          cacheUntil: (r, at) =>
            r.ok &&
            normalizeHapagVesselScheduleResponse(r.data, 'LIVE').errors
              .length === 0
              ? this.guards.SCHEDULES.defaultExpiry(at)
              : undefined,
        },
      );
      if ('done' in live) return live.done;
      const { res: httpRes, trusted, freshness, note } = live;
      if (!httpRes.ok) {
        if (trusted) this.recordFailure('SCHEDULES', httpRes.error);
        return this.result('LIVE', provider, label, 'ERROR', startMs, {
          error: httpRes.error,
        });
      }
      const { vesselSchedules, errors, warnings } =
        normalizeHapagVesselScheduleResponse(httpRes.data, 'LIVE');
      if (errors.length > 0) {
        if (trusted)
          this.recordContract('SCHEDULES', false, errors[0].messageVi);
        return this.result('LIVE', provider, label, 'ERROR', startMs, {
          error: errors[0],
          warnings: warnings.length ? warnings : undefined,
        });
      }
      if (trusted) this.recordContract('SCHEDULES', true);
      return this.result(
        'LIVE',
        provider,
        withNote(label, 'Đã xác thực'),
        vesselSchedules.length ? 'SUCCESS' : 'EMPTY',
        startMs,
        {
          items: vesselSchedules,
          warnings:
            note || warnings.length
              ? [...(note ? [note] : []), ...warnings]
              : undefined,
          contractVerification: 'FULL',
          freshness,
          nextPageCursor: httpRes.nextPageCursor,
        },
      );
    }

    const params = validation.params;
    const vesselSchedules = (await this.catalog?.vessels()) || [];
    const warnings: string[] = [];
    const eq = (a?: string, b?: string) =>
      (a || '').toUpperCase() === (b || '').toUpperCase();
    const filtered = vesselSchedules.filter((vs) => {
      if (
        params.vesselIMONumber &&
        vs.vesselIMONumber !== params.vesselIMONumber
      )
        return false;
      if (
        params.vesselName &&
        !vs.vesselName.toUpperCase().includes(params.vesselName.toUpperCase())
      )
        return false;
      if (
        params.carrierServiceCode &&
        !eq(vs.carrierServiceCode, params.carrierServiceCode)
      )
        return false;
      if (
        params.UNLocationCode &&
        !vs.transportCalls.some((tc) => tc.unlocode === params.UNLocationCode)
      )
        return false;
      if (
        params.carrierVoyageNumber &&
        !vs.transportCalls.some(
          (tc) =>
            eq(tc.carrierExportVoyageNumber, params.carrierVoyageNumber) ||
            eq(tc.carrierImportVoyageNumber, params.carrierVoyageNumber),
        )
      ) {
        return false;
      }
      return true;
    });
    return this.result(
      'MOCK',
      this.sourceProvider,
      label,
      filtered.length ? 'SUCCESS' : 'EMPTY',
      startMs,
      {
        items: filtered,
        warnings: warnings.length ? warnings : undefined,
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Prices: POST /prices
  // ---------------------------------------------------------------------------

  async searchRates(
    request: NormalizedRateSearchRequest,
    options?: CarrierCallOptions,
  ): Promise<CarrierExecutionResult<DemoFreightRateOffer>> {
    const startMs = Date.now();
    const mode = this.pricesMode;
    const label = mode === 'LIVE' ? LABELS.prices.live : LABELS.prices.mock;
    const provider =
      mode === 'LIVE' ? this.liveProvider('PRICES') : this.sourceProvider;
    const validation = buildAndValidateHapagOfferRequest(
      {
        ...request,
        // Carrier account is server-owned in LIVE; never trust a caller-supplied identity.
        customerIdentifier:
          mode === 'LIVE' ? this.defaultCustomerIdentifier : request.customerIdentifier,
      },
      { strictLiveMode: mode === 'LIVE' },
    );
    if (!validation.valid) {
      return this.result(mode, provider, label, 'ERROR', startMs, {
        error: validation.error,
      });
    }
    const requested = new Set(validation.payload.productIdentifiers);

    if (mode === 'LIVE') {
      // A Prices response can contain unasked equipment even if it omits the request echo.
      const requestedEquipmentIso = validation.payload.requestedEquipment.requestedEquipmentSizeType;
      const client = this.createPricesHttpClient();
      if (!client.isConfigured())
        return this.missingCredentials('PRICES', startMs);
      const live = await this.callLive(
        'PRICES',
        'prices',
        validation.payload,
        () => client.postPrices(validation.payload),
        {
          label,
          startMs,
          options,
          // Fully valid responses only; never beyond the earliest offerValidTo.
          cacheUntil: (r, at) => {
            // Carrier business reasons (ErrorReason) are a valid answer; only
            // structural/contract errors make a response uncacheable.
            if (
              !r.ok ||
              normalizeHapagOfferResponse(r.data, 'LIVE', requestedEquipmentIso).errors.some(
                (e) => e.category !== 'BUSINESS_RESTRICTION',
              )
            )
              return undefined;
            const fallback = this.guards.PRICES.defaultExpiry(at);
            if (fallback === undefined) return undefined;
            const validTos = (
              Array.isArray(r.data?.offers) ? r.data.offers : []
            )
              .map((o) => Date.parse(String(o?.offerValidTo ?? '')))
              .filter((t) => Number.isFinite(t));
            return validTos.length ? Math.min(...validTos) : fallback;
          },
        },
      );
      if ('done' in live) return live.done;
      const { res: httpRes, trusted, freshness, note } = live;
      if (!httpRes.ok) {
        if (trusted) this.recordFailure('PRICES', httpRes.error);
        return this.result('LIVE', provider, label, 'ERROR', startMs, {
          error: httpRes.error,
        });
      }

      const normalized = normalizeHapagOfferResponse(httpRes.data, 'LIVE', requestedEquipmentIso);
      const { offers, warnings } = normalized;
      // ErrorReason (offer / equipment / overarching) is the carrier's business
      // answer, not a broken response: e.g. CAN_NOT_BE_OFFERED arrives together
      // with valid priced offers. Only structural errors affect contract state.
      const restrictions = normalized.errors.filter(
        (e) => e.category === 'BUSINESS_RESTRICTION',
      );
      const errors = normalized.errors.filter(
        (e) => e.category !== 'BUSINESS_RESTRICTION',
      );
      const now = Date.now();
      const requestedOffers = offers.filter((o) =>
        requested.has(o.productType),
      );
      // Never present an expired Offer as valid LIVE pricing.
      const validOffers = requestedOffers.filter((o) => {
        const t = Date.parse(o.offerValidTo || '');
        return !Number.isFinite(t) || t > now;
      });
      const validIds = new Set(validOffers.map((o) => o.id));
      const offerAvailability = normalized.availability
        .filter((a) => requested.has(a.productType))
        .map((a) =>
          a.offered && a.offerId && !validIds.has(a.offerId)
            ? { ...a, offered: false, status: 'NOT_OFFERED' as const, offerId: undefined, reasonCode: 'OFFER_EXPIRED', reasonShortVi: 'giá đã hết hạn', reasonVi: 'Offer đã quá hạn offerValidTo — cần tra cứu lại.' }
            : a,
        );
      const expiredCount = requestedOffers.length - validOffers.length;
      const allWarnings = [
        ...(note ? [note] : []),
        ...(expiredCount > 0
          ? [
              `${expiredCount} Offer đã quá hạn offerValidTo và đã bị loại khỏi kết quả.`,
            ]
          : []),
        ...warnings,
      ];

      // Nothing priced, but the carrier answered per routing (e.g. a Spot-only search
      // where every routing is CAPACITY / RESTRICTIONS): a valid, informative result.
      if (validOffers.length === 0 && errors.length === 0 && expiredCount === 0 && offerAvailability.length > 0) {
        if (trusted) this.recordContract('PRICES', true);
        return this.result('LIVE', provider, withNote(label, 'Đã xác thực'), 'EMPTY', startMs, {
          warnings: allWarnings.length ? allWarnings : undefined,
          offerAvailability,
          contractVerification: 'FULL',
          freshness,
        });
      }

      // Nothing usable: the carrier's reason (or the structural error) is the failure.
      // Priced offers that are all past offerValidTo are reported as expired.
      if (validOffers.length === 0 && (errors.length > 0 || restrictions.length > 0 || expiredCount > 0)) {
        if (trusted) this.recordContract('PRICES', errors.length === 0, errors[0]?.messageVi);
        return this.result('LIVE', provider, label, 'ERROR', startMs, {
          error:
            errors[0] ||
            (expiredCount > 0
              ? this.error(
                  'PRICES_OFFERS_EXPIRED',
                  'BUSINESS_RESTRICTION',
                  'Các Offer hãng trả về đã quá hạn offerValidTo — cần tra cứu lại để có giá dùng được.',
                  `${expiredCount} offer(s) past offerValidTo at receipt.`,
                )
              : restrictions[0]),
          warnings: allWarnings.length ? allWarnings : undefined,
          offerAvailability,
          freshness,
        });
      }

      validOffers.forEach((o) => this.registerVerifiedOffer(o));

      // Mixed response: valid Offers shown, but the contract is NOT claimed verified.
      if (errors.length > 0) {
        const partialNoteVi = `Phản hồi Prices API chỉ hợp lệ một phần: ${validOffers.length} Offer hợp lệ được hiển thị, ${errors.length} lỗi cấu trúc đã bị loại bỏ (${errors[0].code}). Chưa xác nhận LIVE_VERIFIED.`;
        if (trusted) this.recordContract('PRICES', false, partialNoteVi);
        return this.result(
          'LIVE',
          provider,
          withNote(label, 'Phản hồi hợp lệ một phần'),
          'SUCCESS',
          startMs,
          {
            items: validOffers,
            warnings: [partialNoteVi, ...allWarnings],
            contractVerification: 'PARTIAL',
            offerAvailability,
            freshness,
          },
        );
      }

      if (trusted) this.recordContract('PRICES', true);
      return this.result(
        'LIVE',
        provider,
        withNote(label, 'Đã xác thực'),
        validOffers.length ? 'SUCCESS' : 'EMPTY',
        startMs,
        {
          items: validOffers,
          // Informational only: some departures / sizes were not offered.
          warnings: allWarnings.length ? allWarnings : undefined,
          offerAvailability: offerAvailability.length ? offerAvailability : undefined,
          contractVerification: 'FULL',
          freshness,
        },
      );
    }

    const routeOffers = ((await this.catalog?.offers()) || []).filter(
      (o) =>
        o.carrierCode === 'HLCU' &&
        o.polCode === request.placeOfReceipt &&
        o.podCode === request.placeOfDelivery,
    );
    // Seeded demo offers: real-looking routing on today's timeline + carrier answers.
    const demo = demoPlannerPrices(
      routeOffers,
      (await this.catalog?.schedules()) || [],
      request,
      requested,
    );
    const filteredOffers = demo.offers;
    const warnings: string[] = [];
    filteredOffers.forEach((o) => this.registerVerifiedOffer(o));
    return this.result(
      'MOCK',
      this.sourceProvider,
      label,
      filteredOffers.length ? 'SUCCESS' : 'EMPTY',
      startMs,
      {
        items: filteredOffers,
        warnings: warnings.length ? warnings : undefined,
        offerAvailability: demo.availability.length ? demo.availability : undefined,
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Prices: POST /quotations — explicit, never cached, never shared, LIVE only when explicitly enabled
  // ---------------------------------------------------------------------------

  /**
   * Resolves everything a quotation request needs on the server — feature switch, server-verified
   * offer, product eligibility, expiry, account identity, emails and VAS — and builds the exact
   * Prices payload. Pure with respect to the carrier: it never sends anything.
   */
  private async planQuotation(
    request: NormalizedQuotationCreateRequest,
    previewOnly: boolean,
  ): Promise<
    | {
        ok: true;
        offer: DemoFreightRateOffer;
        payload: HlQuotationFromOfferRequest;
        selectedVas: NonNullable<NormalizedQuotationCreateRequest['selectedValueAddedServices']>;
      }
    | { ok: false; status: 'ERROR' | 'UNAVAILABLE'; labelVi: string; error: NormalizedCarrierError }
  > {
    const mode = this.pricesMode;
    const label =
      mode === 'LIVE' ? LABELS.quotation.live : LABELS.quotation.mock;
    const refuse = (
      error: NormalizedCarrierError,
      status: 'ERROR' | 'UNAVAILABLE' = 'ERROR',
      labelVi: string = label,
    ) => ({ ok: false as const, status, labelVi, error });

    // The staff session authorizes the action; this switch only says whether LIVE writes are allowed at all.
    if (mode === 'LIVE' && !(await this.isLiveQuotationCreationEnabled())) {
      return refuse(
        this.quotationDisabledError(),
        'UNAVAILABLE',
        LABELS.quotation.liveLocked,
      );
    }

    // Verify Offer identity and product on the server (never trust browser productType)
    const catalogOffers =
      mode === 'MOCK' ? (await this.catalog?.offers()) || [] : [];
    const candidates = catalogOffers.filter(
      (o) => o.carrierOfferRequestReference === request.offerId,
    );
    const verifiedOffer =
      mode === 'MOCK'
        ? catalogOffers.find((o) => o.id === request.offerId) ||
          (candidates.length === 1 ? candidates[0] : undefined)
        : this.getVerifiedOffer(request.offerId, mode);
    if (!verifiedOffer) {
      return refuse({
        ...this.error(
          'QUOTATION_UNVERIFIED_OFFER_ID',
          'VALIDATION_ERROR',
          'Máy chủ không còn xác thực được Offer này (đã tra cứu lại hoặc máy chủ đã khởi động lại). Tra cứu lại giá rồi chọn Offer Quick Quotes mới.',
          `Offer ID "${request.offerId || ''}" was not found in server-verified ${mode} offers.`,
        ),
        property: 'offer.id',
      });
    }
    if (mode === 'LIVE') {
      // A LIVE write needs the carrier-issued reference (never a GFL display id) and a provably
      // unexpired offer: a missing or malformed offerValidTo authorizes nothing.
      if (!(verifiedOffer.carrierOfferRequestReference || '').trim()) {
        return refuse(
          this.error(
            'QUOTATION_MISSING_CARRIER_OFFER_REFERENCE',
            'VALIDATION_ERROR',
            'Offer này không có mã tham chiếu do Hapag-Lloyd cấp (carrierOfferRequestReference) nên không thể tạo Quotation. Tra cứu lại giá.',
            `Verified offer ${verifiedOffer.id} has no carrierOfferRequestReference; a GFL-generated id is never sent as the carrier offerId.`,
          ),
        );
      }
      const offerExpiry = Date.parse(verifiedOffer.offerValidTo || '');
      if (!Number.isFinite(offerExpiry)) {
        return refuse(
          this.error(
            'QUOTATION_OFFER_EXPIRY_UNKNOWN',
            'VALIDATION_ERROR',
            'Offer thiếu hoặc sai định dạng hạn hiệu lực (offerValidTo) nên không thể xác nhận còn hạn. Tra cứu lại giá.',
            `Offer ${verifiedOffer.id} has a missing or malformed offerValidTo; LIVE quotation creation fails closed.`,
          ),
        );
      }
      if (offerExpiry <= Date.now()) {
        return refuse(
          this.error(
            'QUOTATION_OFFER_EXPIRED',
            'VALIDATION_ERROR',
            'Offer đã hết hạn (offerValidTo). Vui lòng tra cứu lại giá trước khi tạo Quotation.',
            `Offer ${verifiedOffer.id} expired at ${verifiedOffer.offerValidTo}.`,
          ),
        );
      }
    }

    const vas = validateSelectedValueAddedServices(
      verifiedOffer,
      request.selectedValueAddedServices,
      mode === 'LIVE',
    );
    if (!vas.valid) return refuse(vas.error);

    const validation = buildAndValidateHapagQuotationRequest(
      {
        ...request,
        // LIVE always uses the carrier reference (checked above); only MOCK may fall back to its demo id.
        offerId:
          (verifiedOffer.carrierOfferRequestReference || '').trim() ||
          (mode === 'LIVE' ? '' : verifiedOffer.id),
        productType: verifiedOffer.productType, // always the server-verified product
        selectedValueAddedServices: vas.selected,
        // The LIVE quotation must use the same server account as the offer lookup.
        customerIdentifier:
          (mode === 'LIVE'
            ? this.defaultCustomerIdentifier
            : request.customerIdentifier || this.defaultCustomerIdentifier) || '',
      },
      { strictLiveMode: mode === 'LIVE', previewOnly },
    );
    if (!validation.valid) return refuse(validation.error);
    return { ok: true, offer: verifiedOffer, payload: validation.payload, selectedVas: vas.selected };
  }

  /** What a quotation would create, including a fingerprint of the offer content it was priced from. */
  private buildQuotationPreview(
    plan: {
      offer: DemoFreightRateOffer;
      payload: HlQuotationFromOfferRequest;
      selectedVas: NonNullable<NormalizedQuotationCreateRequest['selectedValueAddedServices']>;
    },
    mode: CarrierIntegrationMode,
  ): NormalizedQuotationPreview {
    const { offer, payload, selectedVas } = plan;
    const vasById = new Map(
      Object.values(offer.equipmentRates || {}).flatMap((rate) =>
        (rate?.valueAddedServices || []).map((v) => [`${v.vasId}|${rate?.isoEquipmentSizeType || UI_TO_ISO_EQUIPMENT_MAP[rate!.equipmentType]}`, v] as const),
      ),
    );
    return {
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      sourceMode: mode,
      offerId: payload.offerId,
      productType: offer.productType,
      productLabel: offer.productLabel,
      polCode: offer.polCode,
      podCode: offer.podCode,
      offerValidTo: offer.offerValidTo,
      customerIdentifier: payload.customerIdentifier,
      receivingEmail: payload.receivingEmail,
      selectedValueAddedServices: selectedVas.map((v) => ({
        ...v,
        name: vasById.get(`${v.vasId}|${v.requestedEquipmentSizeType}`)?.name,
        vasCode: vasById.get(`${v.vasId}|${v.requestedEquipmentSizeType}`)?.vasCode,
      })),
      // The whole offer (rates, conditions, cargo/DG, routing, validity ...) minus display labels
      // and GFL-side linkage, so any change to the carrier's terms invalidates an older review.
      offerFingerprint: stableHash(commercialOfferTerms(offer)),
      commercial: structuredClone({
        equipmentRates: offer.equipmentRates,
        conditionsAndExclusions: offer.conditionsAndExclusions,
        portOfLoading: offer.portOfLoading,
        portOfDischarge: offer.portOfDischarge,
        requestedEquipmentType: offer.requestedEquipmentType,
      }),
    };
  }

  /**
   * Validates a quotation request and returns exactly what would be created, for the staff
   * member to review before the one-time confirmation. Never calls the carrier.
   */
  async prepareQuotationFromOffer(
    request: NormalizedQuotationCreateRequest,
  ): Promise<CarrierExecutionResult<NormalizedQuotationPreview>> {
    const startMs = Date.now();
    const mode = this.pricesMode;
    const provider =
      mode === 'LIVE' ? this.liveProvider('PRICES') : this.sourceProvider;
    const plan = await this.planQuotation(request, true);
    if (!plan.ok)
      return this.result<NormalizedQuotationPreview>(
        mode, provider, plan.labelVi, plan.status, startMs, { error: plan.error },
      );
    const preview = this.buildQuotationPreview(plan, mode);
    return this.result(
      mode,
      provider,
      mode === 'LIVE' ? LABELS.quotation.live : LABELS.quotation.mock,
      'SUCCESS',
      startMs,
      { items: [preview] },
    );
  }

  /** Sends `POST /quotations`. Reached only after the server recorded the staff member's confirmation. */
  async createQuotationFromOffer(
    request: NormalizedQuotationCreateRequest,
  ): Promise<CarrierExecutionResult<NormalizedQuotationResult>> {
    const startMs = Date.now();
    const mode = this.pricesMode;
    const label =
      mode === 'LIVE' ? LABELS.quotation.live : LABELS.quotation.mock;
    const provider =
      mode === 'LIVE' ? this.liveProvider('PRICES') : this.sourceProvider;
    const plan = await this.planQuotation(request, false);
    if (!plan.ok)
      return this.result<NormalizedQuotationResult>(
        mode, provider, plan.labelVi, plan.status, startMs, { error: plan.error },
      );
    const { offer: verifiedOffer, payload } = plan;
    const validation = { payload };
    // What would be sent now must equal what the staff member reviewed, fact for fact.
    if (mode === 'LIVE' && !request.reviewedPreview) {
      return this.result<NormalizedQuotationResult>(mode, provider, label, 'ERROR', startMs, {
        error: this.error(
          'QUOTATION_REVIEW_REQUIRED',
          'VALIDATION_ERROR',
          'Thiếu bước xem lại thông tin đã xác nhận; không gửi Quotation LIVE.',
          'LIVE POST /quotations requires the reviewed preview the staff member confirmed.',
        ),
      });
    }
    if (
      request.reviewedPreview &&
      stableStringify(request.reviewedPreview) !==
        stableStringify(this.buildQuotationPreview(plan, mode))
    ) {
      return this.result<NormalizedQuotationResult>(mode, provider, label, 'ERROR', startMs, {
        error: this.error(
          'QUOTATION_REVIEW_STALE',
          'VALIDATION_ERROR',
          'Thông tin Offer, tài khoản hoặc lựa chọn đã thay đổi kể từ lúc bạn xem lại. Chưa gửi gì tới Hapag-Lloyd; hãy xem lại và xác nhận lại.',
          'The server-side offer/account/selection differs from the reviewed preview; no carrier request was sent.',
        ),
      });
    }
    const fail = (
      status: 'ERROR' | 'UNAVAILABLE',
      labelVi: string,
      err: NormalizedCarrierError,
    ) =>
      this.result<NormalizedQuotationResult>(
        mode,
        provider,
        labelVi,
        status,
        startMs,
        { error: err },
      );

    if (mode === 'LIVE') {
      const client = this.createPricesHttpClient();
      if (!client.isConfigured()) {
        return this.missingCredentials(
          'PRICES',
          startMs,
          ' để tạo Quotation',
        ) as CarrierExecutionResult<NormalizedQuotationResult>;
      }
      // Counted against the Prices quota, but never cached or shared.
      const live = await this.callLive(
        'PRICES',
        'quotations',
        validation.payload,
        async () => {
          // A disable in another process/tab while quota was being reserved must also win.
          if (!(await this.isLiveQuotationCreationEnabled()))
            return { ok: false as const, error: this.quotationDisabledError() };
          return client.postQuotations(validation.payload);
        },
        {
          label,
          startMs,
          options: { livePolicy: 'REFRESH' },
        },
      );
      if ('done' in live)
        return live.done as CarrierExecutionResult<NormalizedQuotationResult>;
      const httpRes = live.res;
      if (!httpRes.ok) {
        if (httpRes.error.code !== 'LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT') {
          this.quotationVerification = {
            state: httpRes.error.category === 'AUTH_ERROR' ? 'UNAVAILABLE' : 'UNVERIFIED',
            lastVerifiedAt: this.quotationVerification.lastVerifiedAt,
          };
        }
        return fail('ERROR', label, httpRes.error);
      }
      const { quotation, errors } = normalizeHapagQuotationResponse(
        httpRes.data,
        validation.payload,
        'LIVE',
      );
      if (!quotation || errors.length > 0) {
        this.quotationVerification = { state: 'UNVERIFIED', lastVerifiedAt: this.quotationVerification.lastVerifiedAt };
        return this.result(mode, provider, label, 'ERROR', startMs, {
          error: errors[0],
        });
      }
      this.quotationVerification = { state: 'VERIFIED', lastVerifiedAt: new Date().toISOString() };
      return this.result(
        'LIVE',
        provider,
        'Báo giá chính thức (Hapag-Lloyd Quotation · LIVE)',
        'SUCCESS',
        startMs,
        {
          items: [quotation],
        },
      );
    }

    const { quotation, errors } = normalizeHapagQuotationResponse(
      (await this.catalog?.quotation(verifiedOffer.id)) || {},
      validation.payload,
      'MOCK',
    );
    if (!quotation || errors.length > 0) {
      return this.result(
        'MOCK',
        this.sourceProvider,
        'Báo giá chính thức mô phỏng (DEMO)',
        'ERROR',
        startMs,
        {
          error: errors[0],
        },
      );
    }
    return this.result('MOCK', this.sourceProvider, label, 'SUCCESS', startMs, {
      items: [quotation],
    });
  }

  /**
   * Transport that reports the carrier's `x-ratelimit-*` headers (any status,
   * including 429) to the API's guard. APIs that send none (Track & Trace) leave
   * the local counters as the only limit.
   */
  private observingFetch(api: LiveApi): typeof fetch {
    const base = this.fetchImpl ?? simulationFetch;
    return (async (input, init) => {
      const response = await base(input, init);
      this.guards[api].observeCarrierRateLimit(
        parseCarrierRateLimitHeaders(
          response.headers?.get('x-ratelimit-limit'),
          response.headers?.get('x-ratelimit-remaining'),
        ),
      );
      return response;
    }) as typeof fetch;
  }

  private createSchedulesHttpClient(): HapagLloydSchedulesHttpClient {
    return new HapagLloydSchedulesHttpClient({
      baseUrl: this.schedulesBaseUrl,
      clientId: this.schedulesClientId,
      clientSecret: this.schedulesClientSecret,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.observingFetch('SCHEDULES'),
    });
  }

  private createPricesHttpClient(): HapagLloydPricesHttpClient {
    return new HapagLloydPricesHttpClient({
      baseUrl: this.pricesBaseUrl,
      clientId: this.pricesClientId,
      clientSecret: this.pricesClientSecret,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.observingFetch('PRICES'),
    });
  }
}
