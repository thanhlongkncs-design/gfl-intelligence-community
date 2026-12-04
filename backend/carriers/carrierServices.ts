import { demoPlannerSchedules, demoShiftDaysFor, isSeededDemoRecord, rebaseDemoRecord } from './demoPlannerData.ts';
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

import {
  type CarrierAdapter,
  type CarrierCallOptions,
  type CarrierExecutionResult,
  type CarrierRegistrationStatus,
  mapServiceModeToReceiptDelivery,
  type NormalizedCarrierError,
  type NormalizedQuotationCreateRequest,
  type NormalizedRateSearchRequest,
  type NormalizedScheduleQuery,
  type NormalizedVesselScheduleQuery,
  resolveCarrierConnectionStatus,
} from '../../shared/carrierCore.ts';
import { HapagLloydCarrierAdapter } from './hapagLloydCarrierAdapter.ts';

export {
  HapagLloydCarrierAdapter,
  type HapagLloydAdapterRuntimeConfig,
} from './hapagLloydCarrierAdapter.ts';

/**
 * Extensible Carrier Registry
 * Allows registering and querying multiple carriers (HLCU, MAEU, ONEY, CMDU, COSU, MSCU)
 * without modifying frontend components or shared services.
 */
export class CarrierRegistry {
  private adapters = new Map<CarrierCode, CarrierAdapter>();
  private simulatedFailures = new Map<CarrierCode, NormalizedCarrierError>();

  register(adapter: CarrierAdapter): void {
    this.adapters.set(adapter.carrierCode.toUpperCase(), adapter);
  }

  get(carrierCode: CarrierCode): CarrierAdapter | undefined {
    return this.adapters.get(carrierCode.toUpperCase());
  }

  getAll(): CarrierAdapter[] {
    return Array.from(this.adapters.values());
  }

  getTargetAdapters(carrierFilter?: CarrierCode | 'ALL'): CarrierAdapter[] {
    if (!carrierFilter || carrierFilter === 'ALL') {
      return this.getAll();
    }
    const found = this.get(carrierFilter);
    return found ? [found] : [];
  }

  setCarrierMode(carrierCode: CarrierCode, mode: CarrierIntegrationMode): boolean {
    const adapter = this.get(carrierCode);
    if (!adapter) return false;
    adapter.setIntegrationMode(mode);
    return true;
  }

  setSimulatedFailure(
    carrierCode: CarrierCode,
    error: NormalizedCarrierError | null
  ): void {
    const key = carrierCode.toUpperCase();
    if (error === null) {
      this.simulatedFailures.delete(key);
    } else {
      this.simulatedFailures.set(key, error);
    }
  }

  getSimulatedFailure(carrierCode: CarrierCode): NormalizedCarrierError | undefined {
    return this.simulatedFailures.get(carrierCode.toUpperCase());
  }

  getStatuses(
    credentialsMap: Partial<Record<CarrierCode, boolean>> = {}
  ): CarrierRegistrationStatus[] {
    return this.getAll().map((adapter) => {
      const hasExplicitCredOverride = Object.prototype.hasOwnProperty.call(
        credentialsMap,
        adapter.carrierCode
      );
      return adapter.getStatus(
        hasExplicitCredOverride
          ? Boolean(credentialsMap[adapter.carrierCode])
          : undefined
      );
    });
  }
}

/**
 * ============================================================================
 * 2. MAERSK MOCK CARRIER ADAPTER (MAEU) & EXTENSIBLE PLACEHOLDER ADAPTERS
 * ============================================================================
 */
export class MockCarrierAdapter implements CarrierAdapter {
  readonly carrierCode: CarrierCode;
  readonly carrierName: string;
  readonly shortName: string;
  readonly sourceProvider: string;

  catalog?: CarrierCatalogSource;
  private mode: CarrierIntegrationMode = 'MOCK';
  private capabilities: CarrierCapabilities;
  private isMockSupported: boolean;

  constructor(config: {
    carrierCode: CarrierCode;
    carrierName: string;
    shortName: string;
    sourceProvider: string;
    capabilities: CarrierCapabilities;
    isMockSupported?: boolean;
  }) {
    this.carrierCode = config.carrierCode;
    this.carrierName = config.carrierName;
    this.shortName = config.shortName;
    this.sourceProvider = config.sourceProvider;
    this.capabilities = config.capabilities;
    this.isMockSupported = config.isMockSupported ?? true;
  }

  getCapabilities(): CarrierCapabilities {
    return { ...this.capabilities };
  }

  getIntegrationMode(): CarrierIntegrationMode {
    return this.mode;
  }

  setIntegrationMode(mode: CarrierIntegrationMode): void {
    this.mode = mode;
  }

  getStatus(
    credentialsConfigured = false,
    liveVerified = false
  ): CarrierRegistrationStatus {
    return resolveCarrierConnectionStatus({
      code: this.carrierCode,
      name: this.carrierName,
      shortName: this.shortName,
      sourceProvider: this.sourceProvider,
      mode: this.mode,
      capabilities: this.capabilities,
      credentialsConfigured,
      liveVerified,
      isMockAdapterSupported: this.isMockSupported,
    });
  }

  async searchSchedules(
    query: NormalizedScheduleQuery
  ): Promise<CarrierExecutionResult<ScheduleOption>> {
    const startMs = Date.now();
    if (!this.capabilities.supportsPointToPointSchedule || !this.isMockSupported) {
      return {
        carrierCode: this.carrierCode,
        carrierName: this.carrierName,
        sourceProvider: this.sourceProvider,
        sourceMode: this.mode,
        sourceLabelVi: 'Chưa hỗ trợ tra cứu lịch tàu',
        status: 'UNAVAILABLE',
        items: [],
        error: {
          carrierCode: this.carrierCode,
          carrierName: this.carrierName,
          category: 'UNAVAILABLE',
          code: 'CAPABILITY_NOT_SUPPORTED',
          messageVi: `Hãng ${this.carrierName} (${this.carrierCode}) đã đăng ký trong Carrier Registry nhưng chưa bật dữ liệu lịch tàu trong bản demo hiện tại.`,
          technicalDetail: `Carrier ${this.carrierCode} has supportsPointToPointSchedule=${this.capabilities.supportsPointToPointSchedule}.`,
        },
        durationMs: Date.now() - startMs,
      };
    }

    if (this.mode === 'LIVE') {
      return {
        carrierCode: this.carrierCode,
        carrierName: this.carrierName,
        sourceProvider: `${this.carrierCode}_LIVE_API`,
        sourceMode: 'LIVE',
        sourceLabelVi: 'Chế độ LIVE (Chưa kích hoạt)',
        status: 'UNAVAILABLE',
        items: [],
        error: {
          carrierCode: this.carrierCode,
          carrierName: this.carrierName,
          category: 'LIVE_NOT_ACTIVATED',
          code: 'LIVE_ADAPTER_NOT_CONNECTED',
          messageVi: `Kết nối API trực tiếp cho ${this.carrierName} chưa được bật trong Phase 1.`,
          technicalDetail: `Live mode is not activated for ${this.carrierCode}.`,
        },
        durationMs: Date.now() - startMs,
      };
    }

    const pol = (query.placeOfReceipt || '').toUpperCase();
    const pod = (query.placeOfDelivery || '').toUpperCase();

    const matching = demoPlannerSchedules(await this.catalog?.schedules() || []).filter((s) => {
      if (s.carrierCode !== this.carrierCode) return false;
      if (s.pol.unlocode !== pol || s.pod.unlocode !== pod) return false;
      if (
        query.maxTranshipment !== undefined &&
        query.maxTranshipment < 99 &&
        s.transshipmentCount !== undefined &&
        s.transshipmentCount > query.maxTranshipment
      ) {
        return false;
      }
      const etdDate = s.etd.split(' ')[0];
      if (query.departureStartDate && etdDate < query.departureStartDate) {
        return false;
      }
      if (query.departureEndDate && etdDate > query.departureEndDate) {
        return false;
      }
      return true;
    }).map((s) => ({
      ...s,
      sourceMode: 'MOCK' as const,
      sourceLabelVi: `Dữ liệu mô phỏng (DEMO · ${this.shortName})`,
    }));

    return {
      carrierCode: this.carrierCode,
      carrierName: this.carrierName,
      sourceProvider: this.sourceProvider,
      sourceMode: 'MOCK',
      sourceLabelVi: `Dữ liệu mô phỏng (DEMO · ${this.shortName})`,
      status: matching.length > 0 ? 'SUCCESS' : 'EMPTY',
      items: matching,
      durationMs: Date.now() - startMs,
    };
  }

  async searchRates(
    request: NormalizedRateSearchRequest
  ): Promise<CarrierExecutionResult<DemoFreightRateOffer>> {
    const startMs = Date.now();
    const supportsQuotes =
      this.capabilities.supportsQuickQuotes ||
      this.capabilities.supportsQuickQuotesSpot;

    if (!supportsQuotes || !this.isMockSupported) {
      return {
        carrierCode: this.carrierCode,
        carrierName: this.carrierName,
        sourceProvider: this.sourceProvider,
        sourceMode: this.mode,
        sourceLabelVi: 'Chưa hỗ trợ báo giá tự động',
        status: 'UNAVAILABLE',
        items: [],
        error: {
          carrierCode: this.carrierCode,
          carrierName: this.carrierName,
          category: 'UNAVAILABLE',
          code: 'RATE_CAPABILITY_NOT_SUPPORTED',
          messageVi: `Hãng ${this.carrierName} (${this.carrierCode}) chưa bật dữ liệu báo giá trong bản demo hiện tại.`,
          technicalDetail: `Carrier ${this.carrierCode} rate capability not active.`,
        },
        durationMs: Date.now() - startMs,
      };
    }

    if (this.mode === 'LIVE') {
      return {
        carrierCode: this.carrierCode,
        carrierName: this.carrierName,
        sourceProvider: `${this.carrierCode}_LIVE_API`,
        sourceMode: 'LIVE',
        sourceLabelVi: 'Chế độ LIVE (Chưa kích hoạt)',
        status: 'UNAVAILABLE',
        items: [],
        error: {
          carrierCode: this.carrierCode,
          carrierName: this.carrierName,
          category: 'LIVE_NOT_ACTIVATED',
          code: 'LIVE_RATE_ADAPTER_NOT_CONNECTED',
          messageVi: `Kết nối API báo giá trực tiếp cho ${this.carrierName} chưa được bật trong Phase 1.`,
          technicalDetail: `Live rate adapter not activated for ${this.carrierCode}.`,
        },
        durationMs: Date.now() - startMs,
      };
    }

    const pol = (request.placeOfReceipt || '').toUpperCase();
    const pod = (request.placeOfDelivery || '').toUpperCase();
    const allowedProducts =
      request.productIdentifiers && request.productIdentifiers.length > 0
        ? new Set(request.productIdentifiers)
        : null;

    const matching = (await this.catalog?.offers() || []).filter((o) => {
      if (o.carrierCode !== this.carrierCode) return false;
      if (o.polCode !== pol || o.podCode !== pod) return false;
      if (allowedProducts && !allowedProducts.has(o.productType)) return false;
      return true;
    }).map((o) => ({
      ...(isSeededDemoRecord(o) ? rebaseDemoRecord(o, demoShiftDaysFor()) : o),
      sourceMode: 'MOCK' as const,
      sourceLabelVi: `Báo giá mô phỏng (DEMO · ${this.shortName})`,
    }));

    return {
      carrierCode: this.carrierCode,
      carrierName: this.carrierName,
      sourceProvider: this.sourceProvider,
      sourceMode: 'MOCK',
      sourceLabelVi: `Báo giá mô phỏng (DEMO · ${this.shortName})`,
      status: matching.length > 0 ? 'SUCCESS' : 'EMPTY',
      items: matching,
      durationMs: Date.now() - startMs,
    };
  }
}

/**
 * Factory to create a default CarrierRegistry pre-populated with:
 * - HLCU (Hapag-Lloyd) — Full DCSA Schedules + Prices API v2.1.4 adapter (Mock active)
 * - MAEU (Maersk) — Mock Schedules + Spot/Quick Quotes adapter (Mock active)
 * - ONEY (ONE), CMDU (CMA CGM), COSU (COSCO), MSCU (MSC) — Registered in Carrier Registry
 *   with independent capability declarations for future expansion.
 */
export function createDefaultCarrierRegistry(catalog?: CarrierCatalogSource): CarrierRegistry {
  const registry = new CarrierRegistry();

  // 1. Hapag-Lloyd (HLCU)
  registry.register(new HapagLloydCarrierAdapter('MOCK'));

  // 2. Maersk (MAEU)
  registry.register(
    new MockCarrierAdapter({
      carrierCode: 'MAEU',
      carrierName: 'Maersk',
      shortName: 'Maersk',
      sourceProvider: 'MAERSK_DEMO',
      capabilities: {
        supportsPointToPointSchedule: true,
        supportsVesselSchedule: true,
        supportsQuickQuotes: true,
        supportsQuickQuotesSpot: true,
        supportsTrackAndTrace: false,
      },
      isMockSupported: true,
    })
  );

  // 3. ONE - Ocean Network Express (ONEY)
  registry.register(
    new MockCarrierAdapter({
      carrierCode: 'ONEY',
      carrierName: 'ONE (Ocean Network Express)',
      shortName: 'ONE',
      sourceProvider: 'ONE_DEMO',
      capabilities: {
        supportsPointToPointSchedule: false,
        supportsVesselSchedule: false,
        supportsQuickQuotes: false,
        supportsQuickQuotesSpot: false,
        supportsTrackAndTrace: false,
      },
      isMockSupported: false,
    })
  );

  // 4. CMA CGM (CMDU)
  registry.register(
    new MockCarrierAdapter({
      carrierCode: 'CMDU',
      carrierName: 'CMA CGM',
      shortName: 'CMA CGM',
      sourceProvider: 'CMA_CGM_DEMO',
      capabilities: {
        supportsPointToPointSchedule: false,
        supportsVesselSchedule: false,
        supportsQuickQuotes: false,
        supportsQuickQuotesSpot: false,
        supportsTrackAndTrace: false,
      },
      isMockSupported: false,
    })
  );

  // 5. COSCO Shipping (COSU)
  registry.register(
    new MockCarrierAdapter({
      carrierCode: 'COSU',
      carrierName: 'COSCO Shipping Lines',
      shortName: 'COSCO',
      sourceProvider: 'COSCO_DEMO',
      capabilities: {
        supportsPointToPointSchedule: false,
        supportsVesselSchedule: false,
        supportsQuickQuotes: false,
        supportsQuickQuotesSpot: false,
        supportsTrackAndTrace: false,
      },
      isMockSupported: false,
    })
  );

  // 6. MSC (MSCU)
  registry.register(
    new MockCarrierAdapter({
      carrierCode: 'MSCU',
      carrierName: 'MSC (Mediterranean Shipping Company)',
      shortName: 'MSC',
      sourceProvider: 'MSC_DEMO',
      capabilities: {
        supportsPointToPointSchedule: false,
        supportsVesselSchedule: false,
        supportsQuickQuotes: false,
        supportsQuickQuotesSpot: false,
        supportsTrackAndTrace: false,
      },
      isMockSupported: false,
    })
  );

  for (const adapter of registry.getAll()) {
    if (adapter instanceof HapagLloydCarrierAdapter || adapter instanceof MockCarrierAdapter) adapter.catalog=catalog;
  }
  return registry;
}

export const defaultCarrierRegistry = createDefaultCarrierRegistry();

/**
 * ============================================================================
 * 3. SHARED SCHEDULE SERVICE & RATE SERVICE
 * Orchestrates multi-carrier queries with fault isolation (`Promise.allSettled`)
 * so that one carrier failing independently never breaks other carriers.
 * ============================================================================
 */
export interface MultiCarrierScheduleSearchResult {
  schedules: ScheduleOption[];
  carrierDiagnostics: CarrierExecutionResult<ScheduleOption>[];
  hasPartialFailure: boolean;
  dataSourceMode: 'MOCK_ONLY' | 'LIVE_ONLY' | 'SEPARATED';
  dataSourceSummaryVi: string;
}

export class ScheduleService {
  private registry: CarrierRegistry;

  constructor(registry: CarrierRegistry = defaultCarrierRegistry) {
    this.registry = registry;
  }

  async searchSchedules(
    query: NormalizedScheduleQuery,
    options?: CarrierCallOptions
  ): Promise<MultiCarrierScheduleSearchResult> {
    const targetAdapters =
      !query.carrierFilter || query.carrierFilter === 'ALL'
        ? this.registry
            .getAll()
            .filter((a) => a.getCapabilities().supportsPointToPointSchedule)
        : this.registry.getTargetAdapters(query.carrierFilter);

    const settled = await Promise.allSettled(
      targetAdapters.map(async (adapter) => {
        const simulatedError = this.registry.getSimulatedFailure(
          adapter.carrierCode
        );
        if (simulatedError) {
          const failedResult: CarrierExecutionResult<ScheduleOption> = {
            carrierCode: adapter.carrierCode,
            carrierName: adapter.carrierName,
            sourceProvider: adapter.sourceProvider,
            sourceMode: adapter.getIntegrationMode(),
            sourceLabelVi: 'Dữ liệu mô phỏng (DEMO)',
            status: 'ERROR',
            items: [],
            error: simulatedError,
            durationMs: 1,
          };
          return failedResult;
        }
        return adapter.searchSchedules(query, options);
      })
    );

    const carrierDiagnostics: CarrierExecutionResult<ScheduleOption>[] = [];
    const schedules: ScheduleOption[] = [];

    settled.forEach((outcome, idx) => {
      const adapter = targetAdapters[idx];
      if (outcome.status === 'fulfilled') {
        carrierDiagnostics.push(outcome.value);
        // Never mix MOCK and LIVE items without explicit sourceMode on every item
        schedules.push(...outcome.value.items);
      } else {
        const errText =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason || 'Unexpected adapter exception');
        carrierDiagnostics.push({
          carrierCode: adapter.carrierCode,
          carrierName: adapter.carrierName,
          sourceProvider: adapter.sourceProvider,
          sourceMode: adapter.getIntegrationMode(),
          sourceLabelVi: 'Lỗi truy vấn adapter',
          status: 'ERROR',
          items: [],
          error: {
            carrierCode: adapter.carrierCode,
            carrierName: adapter.carrierName,
            category: 'API_ERROR',
            code: 'ADAPTER_UNHANDLED_EXCEPTION',
            messageVi: `Hãng ${adapter.carrierName} gặp sự cố độc lập: ${errText}`,
            technicalDetail: errText,
          },
          durationMs: 1,
        });
      }
    });

    const hasPartialFailure = carrierDiagnostics.some(
      (d) => d.status === 'ERROR' || d.status === 'UNAVAILABLE'
    );

    const modes = new Set(carrierDiagnostics.map((d) => d.sourceMode));
    const dataSourceMode: 'MOCK_ONLY' | 'LIVE_ONLY' | 'SEPARATED' =
      modes.has('LIVE') && modes.has('MOCK')
        ? 'SEPARATED'
        : modes.has('LIVE')
        ? 'LIVE_ONLY'
        : 'MOCK_ONLY';

    return {
      schedules,
      carrierDiagnostics,
      hasPartialFailure,
      dataSourceMode,
      dataSourceSummaryVi:
        dataSourceMode === 'LIVE_ONLY'
          ? 'API Trực tiếp (LIVE)'
          : dataSourceMode === 'SEPARATED'
          ? 'Kết hợp tách biệt: Dữ liệu mô phỏng (DEMO) & API Trực tiếp (LIVE)'
          : 'Dữ liệu mô phỏng (DEMO) — Đã chuẩn hóa theo hợp đồng DCSA v1.0.2 & Multi-Carrier Adapter',
    };
  }

  async searchVesselSchedules(
    query: NormalizedVesselScheduleQuery,
    options?: CarrierCallOptions
  ): Promise<{
    vesselSchedules: NormalizedVesselSchedule[];
    carrierDiagnostics: CarrierExecutionResult<NormalizedVesselSchedule>[];
    hasPartialFailure: boolean;
  }> {
    const targetAdapters = (
      !query.carrierFilter || query.carrierFilter === 'ALL'
        ? this.registry.getAll()
        : this.registry.getTargetAdapters(query.carrierFilter)
    ).filter(
      (a) =>
        a.getCapabilities().supportsVesselSchedule &&
        typeof a.searchVesselSchedules === 'function'
    );

    const settled = await Promise.allSettled(
      targetAdapters.map((adapter) => adapter.searchVesselSchedules!(query, options))
    );

    const carrierDiagnostics: CarrierExecutionResult<NormalizedVesselSchedule>[] =
      [];
    const vesselSchedules: NormalizedVesselSchedule[] = [];

    settled.forEach((outcome, idx) => {
      const adapter = targetAdapters[idx];
      if (outcome.status === 'fulfilled') {
        carrierDiagnostics.push(outcome.value);
        vesselSchedules.push(...outcome.value.items);
      } else {
        const errText =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason || 'Unexpected vessel schedule error');
        carrierDiagnostics.push({
          carrierCode: adapter.carrierCode,
          carrierName: adapter.carrierName,
          sourceProvider: adapter.sourceProvider,
          sourceMode: adapter.getIntegrationMode(),
          sourceLabelVi: 'Lỗi truy vấn lịch tàu theo tàu/dịch vụ',
          status: 'ERROR',
          items: [],
          error: {
            carrierCode: adapter.carrierCode,
            carrierName: adapter.carrierName,
            category: 'API_ERROR',
            code: 'VESSEL_SCHEDULE_EXCEPTION',
            messageVi: `Không thể tra cứu lịch tàu của ${adapter.carrierName}: ${errText}`,
            technicalDetail: errText,
          },
          durationMs: 1,
        });
      }
    });

    const hasPartialFailure = carrierDiagnostics.some(
      (d) => d.status === 'ERROR' || d.status === 'UNAVAILABLE'
    );

    return {
      vesselSchedules,
      carrierDiagnostics,
      hasPartialFailure,
    };
  }
}

export interface MultiCarrierRateSearchResult {
  offers: DemoFreightRateOffer[];
  carrierDiagnostics: CarrierExecutionResult<DemoFreightRateOffer>[];
  hasPartialFailure: boolean;
  dataSourceMode: 'MOCK_ONLY' | 'LIVE_ONLY' | 'SEPARATED';
  dataSourceSummaryVi: string;
}

export class RateService {
  private registry: CarrierRegistry;

  constructor(registry: CarrierRegistry = defaultCarrierRegistry) {
    this.registry = registry;
  }

  async searchRates(
    request: NormalizedRateSearchRequest,
    options?: CarrierCallOptions
  ): Promise<MultiCarrierRateSearchResult> {
    const targetAdapters =
      !request.carrierFilter || request.carrierFilter === 'ALL'
        ? this.registry
            .getAll()
            .filter(
              (a) =>
                a.getCapabilities().supportsQuickQuotes ||
                a.getCapabilities().supportsQuickQuotesSpot
            )
        : this.registry.getTargetAdapters(request.carrierFilter);

    const settled = await Promise.allSettled(
      targetAdapters.map(async (adapter) => {
        const simulatedError = this.registry.getSimulatedFailure(
          adapter.carrierCode
        );
        if (simulatedError) {
          const failedResult: CarrierExecutionResult<DemoFreightRateOffer> = {
            carrierCode: adapter.carrierCode,
            carrierName: adapter.carrierName,
            sourceProvider: adapter.sourceProvider,
            sourceMode: adapter.getIntegrationMode(),
            sourceLabelVi: 'Báo giá mô phỏng (DEMO)',
            status: 'ERROR',
            items: [],
            error: simulatedError,
            durationMs: 1,
          };
          return failedResult;
        }
        return adapter.searchRates(request, options);
      })
    );

    const carrierDiagnostics: CarrierExecutionResult<DemoFreightRateOffer>[] = [];
    const offers: DemoFreightRateOffer[] = [];

    settled.forEach((outcome, idx) => {
      const adapter = targetAdapters[idx];
      if (outcome.status === 'fulfilled') {
        carrierDiagnostics.push(outcome.value);
        offers.push(...outcome.value.items);
      } else {
        const errText =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason || 'Unexpected rate adapter exception');
        carrierDiagnostics.push({
          carrierCode: adapter.carrierCode,
          carrierName: adapter.carrierName,
          sourceProvider: adapter.sourceProvider,
          sourceMode: adapter.getIntegrationMode(),
          sourceLabelVi: 'Lỗi truy vấn giá',
          status: 'ERROR',
          items: [],
          error: {
            carrierCode: adapter.carrierCode,
            carrierName: adapter.carrierName,
            category: 'API_ERROR',
            code: 'RATE_ADAPTER_EXCEPTION',
            messageVi: `Không thể lấy báo giá từ ${adapter.carrierName}: ${errText}`,
            technicalDetail: errText,
          },
          durationMs: 1,
        });
      }
    });

    const hasPartialFailure = carrierDiagnostics.some(
      (d) => d.status === 'ERROR' || d.status === 'UNAVAILABLE'
    );

    const modes = new Set(carrierDiagnostics.map((d) => d.sourceMode));
    const dataSourceMode: 'MOCK_ONLY' | 'LIVE_ONLY' | 'SEPARATED' =
      modes.has('LIVE') && modes.has('MOCK')
        ? 'SEPARATED'
        : modes.has('LIVE')
        ? 'LIVE_ONLY'
        : 'MOCK_ONLY';

    return {
      offers,
      carrierDiagnostics,
      hasPartialFailure,
      dataSourceMode,
      dataSourceSummaryVi:
        dataSourceMode === 'LIVE_ONLY'
          ? 'API Giá Trực tiếp (LIVE)'
          : dataSourceMode === 'SEPARATED'
          ? 'Kết hợp tách biệt: Báo giá mô phỏng (DEMO) & API Trực tiếp (LIVE)'
          : 'Báo giá mô phỏng (DEMO) — Đã chuẩn hóa theo hợp đồng Hapag-Lloyd Prices API v2.1.4 & Multi-Carrier Adapter',
    };
  }

  /** Validates a Quotation request and returns what would be sent; never calls the carrier. */
  async prepareQuotationFromOffer(
    request: NormalizedQuotationCreateRequest
  ): Promise<CarrierExecutionResult<NormalizedQuotationPreview>> {
    const carrierCode = request.carrierCode || 'HLCU';
    const adapter = this.registry.get(carrierCode);
    if (!adapter || typeof adapter.prepareQuotationFromOffer !== 'function') {
      return {
        carrierCode,
        carrierName: adapter?.carrierName || carrierCode,
        sourceProvider: adapter?.sourceProvider || `${carrierCode}_QUOTATION`,
        sourceMode: adapter?.getIntegrationMode() || 'MOCK',
        sourceLabelVi: 'Chưa hỗ trợ tạo Quotation tự động',
        status: 'UNAVAILABLE',
        items: [],
        error: {
          carrierCode,
          carrierName: adapter?.carrierName || carrierCode,
          category: 'UNAVAILABLE',
          code: 'QUOTATION_CAPABILITY_NOT_SUPPORTED',
          messageVi: `Hãng ${
            adapter?.carrierName || carrierCode
          } chưa hỗ trợ tạo Quotation qua API POST /quotations.`,
          technicalDetail: `Carrier ${carrierCode} does not implement prepareQuotationFromOffer.`,
        },
        durationMs: 1,
      };
    }
    return adapter.prepareQuotationFromOffer(request);
  }

  /**
   * Executes an explicit user-confirmed Quotation creation request (`POST /quotations`).
   */
  async createQuotationFromOffer(
    request: NormalizedQuotationCreateRequest
  ): Promise<CarrierExecutionResult<NormalizedQuotationResult>> {
    const carrierCode = request.carrierCode || 'HLCU';
    const adapter = this.registry.get(carrierCode);
    if (!adapter || typeof adapter.createQuotationFromOffer !== 'function') {
      return {
        carrierCode,
        carrierName: adapter?.carrierName || carrierCode,
        sourceProvider: adapter?.sourceProvider || `${carrierCode}_QUOTATION`,
        sourceMode: adapter?.getIntegrationMode() || 'MOCK',
        sourceLabelVi: 'Chưa hỗ trợ tạo Quotation tự động',
        status: 'UNAVAILABLE',
        items: [],
        error: {
          carrierCode,
          carrierName: adapter?.carrierName || carrierCode,
          category: 'UNAVAILABLE',
          code: 'QUOTATION_CAPABILITY_NOT_SUPPORTED',
          messageVi: `Hãng ${
            adapter?.carrierName || carrierCode
          } chưa hỗ trợ tạo Quotation qua API POST /quotations.`,
          technicalDetail: `Carrier ${carrierCode} does not implement createQuotationFromOffer.`,
        },
        durationMs: 1,
      };
    }

    return adapter.createQuotationFromOffer(request);
  }
}

export const defaultScheduleService = new ScheduleService(defaultCarrierRegistry);
export const defaultRateService = new RateService(defaultCarrierRegistry);
