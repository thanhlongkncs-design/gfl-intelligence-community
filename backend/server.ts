import { lookupOperationalRecord } from "./copilotDiscovery.ts";
import { canManageCarrierSettings, carrierIntegrationSettings, effectiveLiveQuotations, saveCarrierSetting } from './carrierSettings.ts';
import { rateLimit } from 'express-rate-limit';
import { refreshRuntimeOverrides, resolveCarrierCredentials, runtimeEnv, saveCredentials, saveRuntimeSettings } from './carrierRuntime.ts';
import { aiAttachmentsRouter } from './aiAttachments.ts';
import { conversationsRouter } from './conversations.ts';
import { aiProposalsRouter } from './aiProposals.ts';
import { analyzeEmail } from './emailIntelligence.ts';
import { resolvePlannerDeparture, PresetValidationError } from "../shared/plannerPresets.ts";
import { loadLocationCatalog } from "./locationCatalog.ts";
import { LOCATION_SEARCH_MIN, LOCATION_SEARCH_MAX } from "../shared/ports.ts";
import { plannerPresetsRouter } from "./plannerPresets.ts";
import "dotenv/config";
import express from "express";
import {
  loadSecretFiles,
  validateEnvironment,
  requestLogging,
  logEvent,
  safeErrorCode,
  ConfigurationError,
} from "./runtime.ts";
import { readiness, operationalDiagnostics } from "./diagnostics.ts";
import { resolveOperationalContext } from "./operationalCopilot.ts";
import { shippingRouter } from "./shipping.ts";
import { monitoringRouter } from "./monitoring.ts";
import { notificationsRouter } from "./notifications.ts";
import { recordVisibilityRouter } from "./recordVisibility.ts";
import { liveBackgroundEnabled, schedulerEnabled } from './watchEngine.ts';
import { rederiveTrackingAttention, refreshShipmentTracking, trackingRouter } from "./tracking.ts";
import { HapagLloydTrackingAdapter } from "./carriers/hapagLloydTrackingAdapter.ts";
import { PostgresQuotaStore } from "./carriers/postgresQuota.ts";
import { existsSync, readFileSync } from "node:fs";
import {
  saveSearch,
  resolveSaved,
  quotationRouter,
  type SavedSearch,
} from "./quotations.ts";
import { z } from "zod";
import { openDatabase } from "./db.ts";
import { authentication } from "./auth.ts";
import { operationalRouter, dataKind, ApiError } from "./operations.ts";
import path from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "node:crypto";
import {
  PostgresCarrierCatalog,
  persistQuotationAcknowledgement,
} from "./carrierCatalog.ts";
import { transaction } from "./db.ts";
import {
  claimConfirmation,
  completeAttempt,
  createPreparedAttempt,
  previousAttempts,
  savedCarrierQuotations,
} from "./quotationAttempts.ts";
import type {
  CarrierExecutionResult,
  NormalizedCarrierError,
} from "../shared/carrierCore.ts";
import { pricingConditionsOf } from "../shared/aiGrounding.ts";
import {
  describeUnlocodeProblem,
  isWellFormedUnlocode,
  normalizeUnlocode,
  validateRoute,
} from "../shared/ports.ts";

import {
  comparePreviousOffer,
  type PreviousOfferComparison,
} from "../shared/offerPricePresentation.ts";
import {
  type CopilotRuntime,
  DEFAULT_GEMINI_MODEL,
  getCopilotStatus,
  handleCopilotChat,
  isGeminiConfigured,
} from "./copilot.ts";
import { FileUsageStore } from "./carriers/liveRequestGuard.ts";
import {
  createDefaultCarrierRegistry,
  RateService,
  ScheduleService,
  HapagLloydCarrierAdapter,
} from "./carriers/carrierServices.ts";
import {
  detectScheduleChange,
  groupByServiceCode,
  type MonitoredItinerary,
} from "../shared/scheduleMonitoring.ts";
import { recordMonitorObservation } from "./monitorWorker.ts";
import {
  buildInitialPlannerSearchFilters,
  classifyProbeResult,
  mapPlannerFiltersToCarrierRequests,
  type LiveFetchPolicy,
  type NormalizedQuotationCreateRequest,
  type NormalizedRateSearchRequest,
  type NormalizedScheduleQuery,
  type NormalizedVesselScheduleQuery,
} from "../shared/carrierCore.ts";
import type {
  CarrierFilter,
  CarrierIntegrationMode,
  PlannerSearchFilters,
} from "../shared/types.ts";
/**
 * Shared POL/POD gate for every carrier search: runs before any carrier call,
 * quota use or search persistence, and returns the normalized codes to forward.
 */
function requireRoute(pol: unknown, pod: unknown) {
  const route = validateRoute(pol, pod);
  if (!route.ok) throw new ApiError(400, route.problem, "INVALID_ROUTE");
  return route;
}
/** Optional single location (Prices POL/POD override, vessel-schedule port). */
function optionalLocode(raw: unknown, label: string): string | undefined {
  if (raw !== undefined && raw !== null && typeof raw !== "string")
    throw new ApiError(400, `${label} phải là mã UN/LOCODE dạng chuỗi.`, "INVALID_ROUTE");
  const code = normalizeUnlocode(raw);
  if (!code) return undefined;
  if (!isWellFormedUnlocode(code))
    throw new ApiError(
      400,
      `${label} "${code.slice(0, 16)}" không hợp lệ: ${describeUnlocodeProblem(code) || "cần mã UN/LOCODE 5 ký tự."}`,
      "INVALID_ROUTE",
    );
  return code;
}
/** Planner filters with a validated, normalized route. */
function withValidatedRoute<T extends { polCode: string; podCode: string }>(filters: T): T {
  const route = requireRoute(filters.polCode, filters.podCode);
  return { ...filters, polCode: route.polCode, podCode: route.podCode };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Reads an env var, treating empty / whitespace-only values as "not set". */
function env(name: string): string | undefined {
  // Persisted admin settings (mode, account, credentials) overlay process.env; see carrierRuntime.ts.
  const value = runtimeEnv(name)?.trim();
  return value ? value : undefined;
}

function envPositiveNumber(name: string, fallback: number): number {
  const value = Number(env(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function envNonNegativeNumber(name: string, fallback: number): number {
  const raw = env(name);
  const value = Number(raw);
  return raw !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function parseCarrierModeEnv(
  rawValue: string | undefined,
  fallback: CarrierIntegrationMode = "MOCK",
): CarrierIntegrationMode {
  if (!rawValue) return fallback;
  return rawValue.toUpperCase() === "LIVE" ? "LIVE" : "MOCK";
}

/**
 * LIVE quota & cache settings — the ONLY place limits are defined, independently
 * per API product. Defaults = the limits CURRENTLY AUTHORIZED for this account
 * (Owner-confirmed: Prices 40 calls / rolling 24 h with ≥ 60 s between calls;
 * Schedules kept equally conservative). The spec plan tables are reference only
 * and do not authorize anything for this account:
 *  - Prices v2.1.4: Tryout 40/day, 10/min, 1/s; Low Usage 800/day; Basic 3,500/day …
 *  - Commercial Schedules v1.0.2: Tryout 50/hour, 1/s; Basic 1,500/hour, 90/min …
 * Raise a daily limit in `.env` once the carrier confirms a higher plan; a
 * shorter interval than `minIntervalMs` is rejected at startup (runtime.ts)
 * until written carrier/account confirmation (plan D2). Track & Trace (B4) has
 * its own HAPAG_LLOYD_TRACKING_* settings.
 */
const LIVE_QUOTA_DEFAULTS = {
  schedules: { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 6 * 60 * 60 * 1000 },
  // Prices cache TTL is the fallback only when Offers carry no offerValidTo.
  prices: { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 30 * 60 * 1000 },
};

const legacyUsageStore = new FileUsageStore(
  path.resolve(
    env("GFL_DATA_DIR") ?? path.resolve(__dirname, "..", ".data"),
    "live-quota.json",
  ),
);

/** Optional split such as "monitoring:10,reserve:5" (manual searches get the rest). */
function envAllocation(
  name: string,
): { monitoring: number; reserve: number } | undefined {
  const raw = env(name);
  if (!raw) return undefined;
  const parts = Object.fromEntries(
    raw.split(",").map((p) => {
      const [k, v] = p.split(":").map((x) => x.trim().toLowerCase());
      return [k, Number(v)];
    }),
  );
  const monitoring = Number.isFinite(parts.monitoring) ? parts.monitoring : 0;
  const reserve = Number.isFinite(parts.reserve) ? parts.reserve : 0;
  return monitoring > 0 || reserve > 0 ? { monitoring, reserve } : undefined;
}

function readLiveQuotaConfig(
  store: import("./carriers/liveRequestGuard.ts").LiveUsageStore,
) {
  return {
    store,
    schedules: {
      dailyLimit: envPositiveNumber(
        "HAPAG_LLOYD_SCHEDULES_DAILY_LIMIT",
        LIVE_QUOTA_DEFAULTS.schedules.dailyLimit,
      ),
      minIntervalMs: envNonNegativeNumber(
        "HAPAG_LLOYD_SCHEDULES_MIN_INTERVAL_MS",
        LIVE_QUOTA_DEFAULTS.schedules.minIntervalMs,
      ),
      cacheTtlMs: envNonNegativeNumber(
        "HAPAG_LLOYD_SCHEDULES_CACHE_TTL_MS",
        LIVE_QUOTA_DEFAULTS.schedules.cacheTtlMs,
      ),
      allocation: envAllocation("HAPAG_LLOYD_SCHEDULES_ALLOCATION"),
    },
    prices: {
      dailyLimit: envPositiveNumber(
        "HAPAG_LLOYD_PRICES_DAILY_LIMIT",
        LIVE_QUOTA_DEFAULTS.prices.dailyLimit,
      ),
      minIntervalMs: envNonNegativeNumber(
        "HAPAG_LLOYD_PRICES_MIN_INTERVAL_MS",
        LIVE_QUOTA_DEFAULTS.prices.minIntervalMs,
      ),
      cacheTtlMs: envNonNegativeNumber(
        "HAPAG_LLOYD_PRICES_CACHE_TTL_MS",
        LIVE_QUOTA_DEFAULTS.prices.cacheTtlMs,
      ),
      allocation: envAllocation("HAPAG_LLOYD_PRICES_ALLOCATION"),
    },
  };
}

/** Reads the LIVE fetch policy sent by the UI; defaults to an explicit search. */
function parseLivePolicy(raw: unknown): LiveFetchPolicy {
  return raw === "CACHE_ONLY" || raw === "REFRESH" ? raw : "CACHE_FIRST";
}

export async function createApplication() {
  loadSecretFiles();
  const { mode, kind } = validateEnvironment("web");
  if (
    process.env.NODE_ENV === "production" &&
    !existsSync(path.resolve(__dirname, "..", "dist", "index.html"))
  )
    throw new ConfigurationError(
      "Built frontend missing; run npm run build",
      "FRONTEND_BUILD",
    );
  const pool = openDatabase();
  const catalog = new PostgresCarrierCatalog(pool, kind as "TEST" | "LIVE");
  const defaultCarrierRegistry = createDefaultCarrierRegistry(catalog);
  const defaultScheduleService = new ScheduleService(defaultCarrierRegistry);
  const defaultRateService = new RateService(defaultCarrierRegistry);
  function getHapagLloydAdapter(): HapagLloydCarrierAdapter | undefined {
    const adapter = defaultCarrierRegistry.get("HLCU");
    return adapter instanceof HapagLloydCarrierAdapter ? adapter : undefined;
  }

  /**
   * Synchronizes the backend Hapag-Lloyd adapter configuration with environment variables.
   * Credentials stay on the backend; Schedules and Prices are configured independently.
   * Endpoint overrides require a complete credential pair; otherwise use the shared pair.
   * The adapter invalidates LIVE_VERIFIED by itself whenever these values change.
   */
  function configureHapagLloydAdapterFromEnv():
    HapagLloydCarrierAdapter | undefined {
    const hlAdapter = getHapagLloydAdapter();
    if (!hlAdapter) return undefined;

    const globalMode = parseCarrierModeEnv(
      env("HAPAG_LLOYD_INTEGRATION_MODE"),
      "MOCK",
    );
    const schedulesMode = parseCarrierModeEnv(
      env("HAPAG_LLOYD_SCHEDULES_MODE"),
      globalMode,
    );
    const pricesMode = parseCarrierModeEnv(
      env("HAPAG_LLOYD_PRICES_MODE"),
      globalMode,
    );
    const schedulesCredentials = resolveCarrierCredentials("SCHEDULES");
    const pricesCredentials = resolveCarrierCredentials("PRICES");

    hlAdapter.configureRuntime({
      schedulesMode,
      pricesMode,
      schedulesBaseUrl: env("HAPAG_LLOYD_SCHEDULES_BASE_URL"),
      pricesBaseUrl: env("HAPAG_LLOYD_PRICES_BASE_URL"),
      schedulesClientId: schedulesCredentials?.id ?? "",
      schedulesClientSecret: schedulesCredentials?.secret ?? "",
      pricesClientId: pricesCredentials?.id ?? "",
      pricesClientSecret: pricesCredentials?.secret ?? "",
      defaultCustomerIdentifier: env("HAPAG_LLOYD_CUSTOMER_IDENTIFIER") ?? "",
      timeoutMs: envPositiveNumber("HAPAG_LLOYD_TIMEOUT_MS", 20000),
      liveQuotationPolicy: async () => (await effectiveLiveQuotations(pool, kind)).effectiveEnabled,
      liveQuota: readLiveQuotaConfig(liveUsageStore),
    });

    return hlAdapter;
  }

  function getCarrierCredentialsMap(): Record<string, boolean> {
    return {
      MAEU: Boolean(
        process.env.MAERSK_CLIENT_ID && process.env.MAERSK_CLIENT_SECRET,
      ),
    };
  }

  let auth: ReturnType<typeof authentication> | null = null;
  let vite: any;
  let draining = false;
  let liveUsageStore: import("./carriers/liveRequestGuard.ts").LiveUsageStore =
    legacyUsageStore;
  let tracking: HapagLloydTrackingAdapter | undefined;
  let trackingConfigKey = "";
  function trackingAdapter() {
    const credentials = resolveCarrierCredentials("TRACKING");
    const config = {
      // Independent opt-in: global Schedules/Prices LIVE never enables T&T.
      mode: parseCarrierModeEnv(env("HAPAG_LLOYD_TRACKING_MODE"), "MOCK"),
      clientId: credentials?.id,
      clientSecret: credentials?.secret,
      baseUrl: env("HAPAG_LLOYD_TRACKING_BASE_URL"),
      dailyLimit: envPositiveNumber("HAPAG_LLOYD_TRACKING_DAILY_LIMIT", 40),
      minIntervalMs: envNonNegativeNumber(
        "HAPAG_LLOYD_TRACKING_MIN_INTERVAL_MS",
        60000,
      ),
    };
    const key = JSON.stringify(config);
    if (!tracking || key !== trackingConfigKey) {
      tracking?.guard.invalidate();
      tracking = new HapagLloydTrackingAdapter({
        ...config,
        store: liveUsageStore,
      });
      trackingConfigKey = key;
    }
    return tracking;
  }
  try {
    await readiness(pool);
    if (pool) await pool.query("SELECT 1 FROM gfl_users LIMIT 1"); // migrations are explicit, never implicit seed/startup
    await refreshRuntimeOverrides(pool, kind, 0, true); // persisted admin settings survive a restart
    const sharedQuota = pool ? new PostgresQuotaStore(pool) : null;
    if (sharedQuota) {
      const legacyPath = path.resolve(
        env("GFL_DATA_DIR") || path.resolve(__dirname, "..", ".data"),
        "live-quota.json",
      );
      if (existsSync(legacyPath)) {
        const parsed = JSON.parse(readFileSync(legacyPath, "utf8"));
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Object.values(parsed).some(
            (v) =>
              !Array.isArray(v) ||
              v.some((t) => typeof t !== "number" || !Number.isFinite(t)),
          )
        )
          throw new Error(
            "Legacy quota file is invalid; restore counters before startup",
          );
      }
      await sharedQuota.importLegacy(legacyUsageStore);
    }
    liveUsageStore = sharedQuota || legacyUsageStore;
    configureHapagLloydAdapterFromEnv();
    const copilotRuntime: CopilotRuntime = {
      // Provenance is scoped to one recorded search AND the current carrier configuration.
      resolve: async (provenanceId) => {
        const fingerprint =
          configureHapagLloydAdapterFromEnv()?.getConfigFingerprint() ?? "";
        return resolveSaved(pool, provenanceId, fingerprint);
      },
      operational: pool
        ? (selectors) =>
            resolveOperationalContext(
              pool,
              selectors,
              configureHapagLloydAdapterFromEnv()?.getConfigFingerprint() ?? "",
            )
        : undefined,
      // Draft knowledge (demoOnly) is allowed only while every carrier API runs in DEMO.
      isDemoMode: () => {
        const hl = configureHapagLloydAdapterFromEnv();
        return (
          hl?.getSchedulesMode() !== "LIVE" && hl?.getPricesMode() !== "LIVE"
        );
      },
    };

    const persistSearch = async (
      schedules: any[],
      offers: any[],
      context: any,
      actor: string,
      source?: Pick<SavedSearch, "filters" | "rfqId" | "rfqVersion">,
    ) => {
      const id = randomUUID();
      await saveSearch(
        pool,
        {
          id,
          schedules,
          offers,
          context,
          rfqId: source?.rfqId,
          rfqVersion: source?.rfqVersion,
          filters: source?.filters ?? {
            ...buildInitialPlannerSearchFilters(),
            polCode: context.pol || "",
            podCode: context.pod || "",
            equipmentType: context.equipmentType,
            containerQuantity: context.containerQuantity,
          },
        },
        actor,
      );
      return id;
    };
    const copilotForStaff = (actorId:string, enableLookup = false):CopilotRuntime => copilotRuntime.operational && pool ? {
      ...copilotRuntime, dataKind:dataKind(),
      operational: selectors => resolveOperationalContext(pool!,selectors,configureHapagLloydAdapterFromEnv()?.getConfigFingerprint() ?? '',actorId),
      lookup: enableLookup ? (call, selected) =>
        lookupOperationalRecord(pool!, { id: actorId, kind: dataKind() }, call, selected, trackingAdapter().mode,
          (refs, options) => resolveOperationalContext(pool!, refs, configureHapagLloydAdapterFromEnv()?.getConfigFingerprint() ?? '', actorId, options)) : undefined,
    } : copilotRuntime;
    const app = express();
    if (process.env.TRUST_PROXY === "1") app.set("trust proxy", 1);
    app.disable("x-powered-by");
    app.use(requestLogging);
    app.use(express.json({ limit: "2mb" }));
    app.get("/api/runtime", (_req, res) =>
      res
        .set("Cache-Control", "no-store")
        .json({ appMode: mode, dataKind: kind, monitoring: { liveEnabled: liveBackgroundEnabled(), schedulerEnabled: schedulerEnabled() } }),
    );
    app.get("/api/live", (_req, res) =>
      res.set("Cache-Control", "no-store").json({ status: "ok" }),
    );
    app.get("/api/ready", async (_req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        if (draining) throw new Error();
        await readiness(pool);
        res.json({ status: "ok" });
      } catch {
        res.status(503).json({ status: "not_ready" });
      }
    });
    app.use((_req, res, next) =>
      draining
        ? res.status(503).json({ error: "Ứng dụng đang dừng; thử lại sau." })
        : next(),
    );
    auth = pool ? authentication(pool) : null;
    if (auth) {
      app.use("/api", auth.middleware);
      app.use("/api/auth", auth.router);
      app.use("/api", auth.requireStaff, auth.protectWrites);
      // Admin-managed carrier settings apply to this process within a second of being saved anywhere.
      app.use("/api", (_req, _res, next) => {
        refreshRuntimeOverrides(pool, kind).then(() => next(), next);
      });
      app.post("/api/operations/email/analyze", analyzeEmail(pool!));
      app.use("/api/ai/attachments", aiAttachmentsRouter(pool!));
      app.use("/api/copilot/threads", conversationsRouter(pool!, actor => copilotForStaff(actor.id, true)));
      // Staff-confirmed GFL AI proposals run the same search/watch code as the Planner.
      app.use("/api/copilot/proposals", aiProposalsRouter(pool!, {
        search: (body, staffId, schedulesOnly) => performCarrierSearch(body, staffId, schedulesOnly),
        baseFilters: () => buildInitialPlannerSearchFilters(configureHapagLloydAdapterFromEnv()?.getIntegrationMode() || "MOCK"),
        fingerprint: () => configureHapagLloydAdapterFromEnv()?.getConfigFingerprint() ?? "",
        refreshTracking: (shipmentId, staffId) =>
          refreshShipmentTracking(pool!, shipmentId, staffId, trackingAdapter(), {}, configureHapagLloydAdapterFromEnv()),
        trackingMode: () => trackingAdapter().mode,
        rederiveAttention: rederiveTrackingAttention,
      }));
      // Local reference lookup: authenticated, with no carrier/quota/search side effects.
      app.get("/api/reference/locations", async (req, res) => {
        const query = z
          .object({ q: z.string().trim().min(LOCATION_SEARCH_MIN).max(LOCATION_SEARCH_MAX) })
          .strict()
          .safeParse(req.query);
        res.set("Cache-Control", "no-store");
        if (!query.success)
          return res.status(400).json({ error: "Nhập từ 2 đến 64 ký tự để tìm địa điểm." });
        try {
          res.json((await loadLocationCatalog()).search(query.data.q));
        } catch {
          res.status(503).json({ error: "Chưa tải được danh mục địa điểm hải quan." });
        }
      });

      app.use("/api", (_req, _res, next) => {
        sharedQuota!
          .refresh()
          .then(() => next())
          .catch(next);
      });
      app.post("/api/operations/copilot/context", (req, res, next) => {
        res.set("Cache-Control", "no-store");
        resolveOperationalContext(
          pool!,
          req.body,
          configureHapagLloydAdapterFromEnv()?.getConfigFingerprint() ?? "",
          res.locals.staff?.id,
        )
          .then(({ references, factsVi, uncertainty }) =>
            res.json({ references, factsVi, uncertainty }),
          )
          .catch(next);
      });
      app.get("/api/operations/diagnostics", (_req, res, next) => {
        readiness(pool)
          .then(() => operationalDiagnostics(pool!, kind))
          .then(async (data) => {
            await sharedQuota!.refresh();
            const adapter = getHapagLloydAdapter();
            adapter?.configureRuntime({ liveQuota: { store: sharedQuota! } });
            const status = adapter?.getStatus();
            res.set("Cache-Control", "no-store").json({
              ...data,
              providers: {
                schedules: {
                  mode: adapter?.getSchedulesMode(),
                  state: status?.schedulesIntegration?.connectionState,
                  hasFailure: Boolean(
                    status?.schedulesIntegration?.lastErrorMessageVi,
                  ),
                  lastHttpStatus: status?.schedulesIntegration?.lastHttpStatus,
                },
                prices: {
                  mode: adapter?.getPricesMode(),
                  state: status?.pricesIntegration?.connectionState,
                  hasFailure: Boolean(
                    status?.pricesIntegration?.lastErrorMessageVi,
                  ),
                  lastHttpStatus: status?.pricesIntegration?.lastHttpStatus,
                },
                quota: adapter?.getLiveQuotaUsage(),
                ai: {
                  scope: "process",
                  providers: getCopilotStatus().providers.map((p) => ({
                    id: p.id,
                    configured: p.configured,
                    failures: p.failures,
                    lastFailureAt: p.lastFailureAt,
                    lastFailureStatus: p.lastFailureStatus,
                  })),
                },
              },
            });
          })
          .catch(next);
      });
      app.use("/api/operations/planner-presets", plannerPresetsRouter(pool!));
      app.use(
        "/api",
        trackingRouter(pool!, trackingAdapter, configureHapagLloydAdapterFromEnv),
      );
      app.use("/api/operations", monitoringRouter(pool!));
      app.use("/api/operations", notificationsRouter(pool!));
      app.use("/api/operations", recordVisibilityRouter(pool!));
      app.use(
        "/api/operations",
        shippingRouter(pool!, () => trackingAdapter().mode, rederiveTrackingAttention),
      );
      app.use("/api/operations", operationalRouter(pool!));
      app.use(
        "/api/operations/quotes",
        quotationRouter(
          pool!,
          () =>
            configureHapagLloydAdapterFromEnv()?.getConfigFingerprint() ?? "",
        ),
      );
    } else {
      app.use(["/api/auth", "/api/operations"], (_req, res) =>
        res.status(404).json({ error: "Operational mode is disabled." }),
      );
    }

    app.get("/api/health", (_req, res) => {
      configureHapagLloydAdapterFromEnv();
      const statuses = defaultCarrierRegistry.getStatuses(
        getCarrierCredentialsMap(),
      );
      const hlStatus = statuses.find((s) => s.code === "HLCU");
      res.json({
        status: "ok",
        geminiConfigured: isGeminiConfigured(),
        model: DEFAULT_GEMINI_MODEL,
        carriers: {
          HLCU: {
            name: "Hapag-Lloyd",
            credentialsConfigured: Boolean(hlStatus?.credentialsConfigured),
            isLiveConnected: Boolean(hlStatus?.isLiveConnected),
            mode: hlStatus?.mode || "MOCK",
            connectionState: hlStatus?.connectionState || "DEMO_MOCK_ACTIVE",
            schedulesIntegration: hlStatus?.schedulesIntegration,
            pricesIntegration: hlStatus?.pricesIntegration,
          },
        },
      });
    });

    // =========================================================================
    // CARRIER INTEGRATION LAYER ENDPOINTS (PHASE 2: FULL MOCK + LIVE INTEGRATION)
    // Keeps external carrier credentials strictly on backend.
    // Never claims a carrier is live-connected simply because credentials exist.
    // =========================================================================
    const carrierStatus = async (staff: import("./auth.ts").Staff) => {
      await sharedQuota!.refresh();
      const hlAdapter = configureHapagLloydAdapterFromEnv();
      const statuses = defaultCarrierRegistry.getStatuses(
        getCarrierCredentialsMap(),
      );
      const hlStatus = statuses.find((s) => s.code === "HLCU");

      const schedMode = hlAdapter?.getSchedulesMode() || "MOCK";
      const pricesMode = hlAdapter?.getPricesMode() || "MOCK";
      const settings = await carrierIntegrationSettings(
        pool, staff, kind as "TEST" | "LIVE", hlAdapter!, trackingAdapter(),
      );
      const dataSourceMode =
        schedMode === "LIVE" && pricesMode === "LIVE"
          ? "LIVE_ONLY"
          : schedMode === "LIVE" || pricesMode === "LIVE"
            ? "SEPARATED"
            : "MOCK_ONLY";

      return {
        phase:
          schedMode === "LIVE" || pricesMode === "LIVE"
            ? "PHASE_2_LIVE_INTEGRATION"
            : "PHASE_2_DEMO_MOCK",
        dataSourceMode,
        carriers: statuses,
        hapagLloyd: {
          carrierCode: "HLCU",
          carrierName: "Hapag-Lloyd",
          credentialsConfigured: Boolean(hlStatus?.credentialsConfigured),
          liveVerified: Boolean(hlStatus?.isLiveConnected),
          isLiveConnected: Boolean(hlStatus?.isLiveConnected),
          mode: hlStatus?.mode || "MOCK",
          schedulesMode: schedMode,
          pricesMode: pricesMode,
          connectionState: hlStatus?.connectionState || "DEMO_MOCK_ACTIVE",
          statusLabelVi:
            hlStatus?.statusLabelVi ||
            "Đang chạy dữ liệu mô phỏng (DEMO / Mock)",
          liveQuotationsEnabled: settings.quotation.effectiveEnabled,
          settings,
          schedulesIntegration: hlStatus?.schedulesIntegration,
          pricesIntegration: hlStatus?.pricesIntegration,
          liveQuota: hlAdapter?.getLiveQuotaUsage(),
        },
      };
    };
    app.get("/api/carriers/status", (_req, res, next) => {
      carrierStatus(res.locals.staff)
        .then(status => res.set("Cache-Control", "no-store").json(status))
        .catch(next);
    });
    // Writes below never contact a carrier: they only change what the next explicit, reviewed workflow uses.
    const credentialLimiter = rateLimit({ windowMs: 15 * 60000, limit: 20, standardHeaders: true, legacyHeaders: false });
    const settingsResponse = async (res: express.Response) => {
      const status = await carrierStatus(res.locals.staff);
      res.set("Cache-Control", "no-store").json(status.hapagLloyd.settings);
    };
    app.put("/api/carriers/HLCU/runtime", async (req, res, next) => {
      try {
        await saveRuntimeSettings(pool, res.locals.staff, kind, req.body);
        await settingsResponse(res);
      } catch (error) {
        next(error);
      }
    });
    app.put("/api/carriers/HLCU/credentials", credentialLimiter, async (req, res, next) => {
      try {
        await saveCredentials(pool, res.locals.staff, kind, req.body);
        await settingsResponse(res);
      } catch (error) {
        next(error);
      }
    });
    app.patch("/api/carriers/HLCU/settings", async (req, res, next) => {
      try {
        await saveCarrierSetting(pool, res.locals.staff, kind, req.body);
        const status = await carrierStatus(res.locals.staff);
        res.set("Cache-Control", "no-store").json(status.hapagLloyd.settings);
      } catch (error) {
        next(error);
      }
    });

    /**
     * Explicit "Kiểm tra kết nối" for ONE API product. `confirm: false` returns
     * the cost (1 quota-counted call) and current quota; `confirm: true` sends a
     * single REFRESH request for a fixed sample lane and classifies the outcome
     * (401/403 entitlement vs business vs network). Never called automatically.
     */
    app.post("/api/carriers/probe", async (req, res) => {
      try {
        const input = z
          .object({
            api: z.enum(["SCHEDULES", "PRICES"]),
            confirm: z.boolean().default(false),
          })
          .strict()
          .parse(req.body ?? {});
        const hlAdapter = configureHapagLloydAdapterFromEnv();
        const mode =
          input.api === "PRICES"
            ? hlAdapter?.getPricesMode()
            : hlAdapter?.getSchedulesMode();
        const quota = () =>
          input.api === "PRICES"
            ? hlAdapter?.getLiveQuotaUsage().prices
            : hlAdapter?.getLiveQuotaUsage().schedules;
        const plan = {
          api: input.api,
          mode: mode || "MOCK",
          costCalls: mode === "LIVE" ? 1 : 0,
          quota: quota(),
        };
        if (!input.confirm || mode !== "LIVE") {
          res.json({ plan });
          return;
        }
        const today = new Date();
        const sample: PlannerSearchFilters = {
          ...buildInitialPlannerSearchFilters("LIVE", today),
          polCode: "VNHPH",
          podCode: "DEHAM",
          etdFrom: new Date(today.getTime() + 7 * 86_400_000)
            .toISOString()
            .slice(0, 10),
          carrierFilter: "HLCU",
          quoteProductFilter: "QUICK_QUOTES",
          containerQuantity: 1,
          cargoGrossWeightKg: 10000,
        };
        const { scheduleQuery, rateRequest } =
          mapPlannerFiltersToCarrierRequests(sample, {
            strictLivePrices: input.api === "PRICES",
            strictLiveSchedules: input.api === "SCHEDULES",
          });
        rateRequest.customerIdentifier = undefined;
        const diagnostics =
          input.api === "PRICES"
            ? (
                await defaultRateService.searchRates(rateRequest, {
                  livePolicy: "REFRESH",
                })
              ).carrierDiagnostics
            : (
                await defaultScheduleService.searchSchedules(scheduleQuery, {
                  livePolicy: "REFRESH",
                })
              ).carrierDiagnostics;
        const hl = diagnostics.find((d) => d.carrierCode === "HLCU");
        const outcome = hl
          ? classifyProbeResult(hl)
          : { classification: "NOT_SENT" as const, labelVi: "Không có adapter Hapag-Lloyd." };
        res.json({
          plan: { ...plan, quota: quota() },
          ...outcome,
          errorCode: hl?.error?.code,
          httpStatus: hl?.error?.httpStatus,
          checkedAt: new Date().toISOString(),
        });
      } catch (error: unknown) {
        res
          .status(error instanceof z.ZodError ? 400 : 500)
          .json({ error: "Không kiểm tra được kết nối." });
      }
    });

    app.post("/api/carriers/schedules/search", async (req, res) => {
      try {
        if (pool && req.body?.rfqId)
          z.object({
            rfqId: z.uuid(),
            rfqVersion: z.number().int().positive(),
          }).parse(req.body);
        const hlAdapter = configureHapagLloydAdapterFromEnv();
        const strictLiveSchedules = hlAdapter?.getSchedulesMode() === "LIVE";
        const body = req.body || {};
        if (body.filters)
          body.filters = withValidatedRoute(resolvePlannerDeparture(body.filters));
        const directRoute = body.filters
          ? undefined
          : requireRoute(
              body.placeOfReceipt || body.polCode,
              body.placeOfDelivery || body.podCode,
            );
        const scheduleQuery: NormalizedScheduleQuery = body.filters
          ? mapPlannerFiltersToCarrierRequests(
              body.filters as PlannerSearchFilters,
              { strictLiveSchedules },
            ).scheduleQuery
          : {
              placeOfReceipt: directRoute!.polCode,
              placeOfDelivery: directRoute!.podCode,
              departureStartDate: body.departureStartDate || body.etdFrom,
              departureEndDate: body.departureEndDate || body.etdTo,
              arrivalStartDate: body.arrivalStartDate,
              arrivalEndDate: body.arrivalEndDate || body.latestEta,
              maxTranshipment:
                body.maxTranshipment !== undefined
                  ? Number(body.maxTranshipment)
                  : body.maxTransshipments !== undefined
                    ? Number(body.maxTransshipments)
                    : undefined,
              receiptTypeAtOrigin: body.receiptTypeAtOrigin || "CY",
              deliveryTypeAtDestination: body.deliveryTypeAtDestination || "CY",
              carrierFilter: body.carrierFilter || "ALL",
              limit: body.limit,
              cursor: body.cursor,
            };

        const result = await defaultScheduleService.searchSchedules(
          scheduleQuery,
          {
            livePolicy: parseLivePolicy(body.livePolicy),
          },
        );
        const provenanceId = await persistSearch(
          result.schedules,
          [],
          {
            configFingerprint: hlAdapter?.getConfigFingerprint() ?? "",
            pol: scheduleQuery.placeOfReceipt,
            pod: scheduleQuery.placeOfDelivery,
          },
          res.locals.staff.id,
          body.filters
            ? {
                filters: body.filters,
                rfqId: body.rfqId,
                rfqVersion: body.rfqVersion,
              }
            : undefined,
        );
        res.json({
          ...result,
          provenanceId,
          liveQuota: hlAdapter?.getLiveQuotaUsage(),
        });
      } catch (error: unknown) {
        const message =
          error instanceof ApiError
            ? error.message
            : "Lỗi truy vấn dịch vụ lịch tàu.";
        res
          .status(
            error instanceof ApiError
              ? error.status
              : (error instanceof z.ZodError || error instanceof PresetValidationError)
                ? 400
                : 500,
          )
          .json({ error: message });
      }
    });

    app.post("/api/carriers/schedules/vessel", async (req, res) => {
      try {
        const hlAdapter = configureHapagLloydAdapterFromEnv();
        const body = req.body || {};
        const rawQuery = body.query || body;
        const vesselQuery: NormalizedVesselScheduleQuery = {
          vesselIMONumber: rawQuery.vesselIMONumber,
          vesselName: rawQuery.vesselName,
          carrierServiceCode: rawQuery.carrierServiceCode,
          universalServiceReference: rawQuery.universalServiceReference,
          carrierVoyageNumber: rawQuery.carrierVoyageNumber,
          universalVoyageReference: rawQuery.universalVoyageReference,
          UNLocationCode: optionalLocode(rawQuery.UNLocationCode, "Mã cảng"),
          facilitySMDGCode: rawQuery.facilitySMDGCode,
          vesselOperatorCarrierCode: rawQuery.vesselOperatorCarrierCode,
          startDate: rawQuery.startDate,
          endDate: rawQuery.endDate,
          limit:
            rawQuery.limit !== undefined ? Number(rawQuery.limit) : undefined,
          cursor: rawQuery.cursor,
          carrierFilter: rawQuery.carrierFilter || "HLCU",
        };

        const result = await defaultScheduleService.searchVesselSchedules(
          vesselQuery,
          {
            livePolicy: parseLivePolicy(body.livePolicy),
          },
        );
        if ("vesselSchedules" in result)
          await transaction(pool, (db) =>
            catalog.ingest(
              db,
              "vessel_publications",
              result.vesselSchedules as any[],
              { operation: "vessel-search" },
            ),
          );
        res.json({ ...result, liveQuota: hlAdapter?.getLiveQuotaUsage() });
      } catch (error: unknown) {
        const message =
          error instanceof ApiError
            ? error.message
            : "Lỗi truy vấn dịch vụ lịch tàu theo tàu/dịch vụ.";
        res.status(error instanceof ApiError ? error.status : 500).json({ error: message });
      }
    });

    app.post("/api/carriers/rates/search", async (req, res) => {
      try {
        const hlAdapter = configureHapagLloydAdapterFromEnv();
        const strictLivePrices = hlAdapter?.getPricesMode() === "LIVE";
        const body = req.body || {};
        if (body.filters)
          body.filters = withValidatedRoute(resolvePlannerDeparture(body.filters));
        const directRoute = body.filters
          ? undefined
          : requireRoute(
              body.placeOfReceipt || body.polCode,
              body.placeOfDelivery || body.podCode,
            );
        const rateRequest: NormalizedRateSearchRequest = body.filters
          ? mapPlannerFiltersToCarrierRequests(
              body.filters as PlannerSearchFilters,
              { strictLivePrices },
            ).rateRequest
          : {
              // Direct callers must supply their operational route and cargo.
              placeOfReceipt: directRoute!.polCode,
              placeOfDelivery: directRoute!.podCode,
              portOfLoading: optionalLocode(body.portOfLoading, "Cảng xếp hàng"),
              portOfDischarge: optionalLocode(body.portOfDischarge, "Cảng dỡ hàng"),
              equipmentType: body.equipmentType || "40HC",
              isoEquipmentSizeType: body.isoEquipmentSizeType,
              quantity:
                body.quantity !== undefined ||
                body.containerQuantity !== undefined
                  ? Number(body.quantity ?? body.containerQuantity)
                  : undefined,
              commodityTypeGroup: body.commodityTypeGroup,
              commodityTypeGroupNumber:
                body.commodityTypeGroupNumber !== undefined
                  ? Number(body.commodityTypeGroupNumber)
                  : undefined,
              cargoGrossWeight:
                body.cargoGrossWeight !== undefined
                  ? Number(body.cargoGrossWeight)
                  : undefined,
              cargoGrossWeightUnit: body.cargoGrossWeightUnit || "KG",
              isHazardous: body.isHazardous,
              imoClass: body.imoClass,
              unNumber: body.unNumber,
              shippersOwnedContainer: body.shippersOwnedContainer,
              isNonOperatingReefer: body.isNonOperatingReefer,
              receiptTypeAtOrigin: body.receiptTypeAtOrigin || "CY",
              deliveryTypeAtDestination: body.deliveryTypeAtDestination || "CY",
              earliestDepartureDate:
                body.earliestDepartureDate || body.etdFrom || "",
              latestArrivalDate: body.latestArrivalDate || body.latestEta,
              productIdentifiers: body.productIdentifiers || [
                "QUICK_QUOTES",
                "QUICK_QUOTES_SPOT",
              ],
              customerIdentifier: strictLivePrices ? undefined : body.customerIdentifier,
              carrierFilter: body.carrierFilter || "ALL",
            };

        // Covers both direct and filters-based callers; never persist a spoofed
        // account identity into LIVE search provenance.
        if (strictLivePrices) rateRequest.customerIdentifier = undefined;

        const result = await defaultRateService.searchRates(rateRequest, {
          livePolicy: parseLivePolicy(body.livePolicy),
        });
        const provenanceId = await persistSearch(
          [],
          result.offers,
          {
            configFingerprint: hlAdapter?.getConfigFingerprint() ?? "",
            pol: rateRequest.placeOfReceipt,
            pod: rateRequest.placeOfDelivery,
            customerIdentifier: rateRequest.customerIdentifier,
            equipmentType: String(rateRequest.equipmentType),
            containerQuantity: rateRequest.quantity,
            pricing: pricingConditionsOf(rateRequest),
          },
          res.locals.staff.id,
        );
        res.json({
          ...result,
          provenanceId,
          liveQuota: hlAdapter?.getLiveQuotaUsage(),
        });
      } catch (error: unknown) {
        const message =
          error instanceof ApiError
            ? error.message
            : "Lỗi truy vấn dịch vụ báo giá.";
        res.status(error instanceof PresetValidationError ? 400 : error instanceof ApiError ? error.status : 500).json({ error: message });
      }
    });

    // -------------------------------------------------------------------------
    // Carrier quotation (POST /quotations): authenticated staff session + CSRF (protectWrites),
    // two explicit steps. "prepare" validates on the server and returns exactly what would be
    // created without calling the carrier (plus a warning about earlier attempts for the offer);
    // "confirm" consumes that review once and only then sends. See backend/quotationAttempts.ts.
    // -------------------------------------------------------------------------
    const quotationPrepareBody = z
      .object({
        offerId: z.string().trim().min(1).max(200),
        receivingEmail: z.string().trim().max(254).optional(),
        selectedValueAddedServices: z
          .array(
            z
              .object({
                vasId: z.string().trim().min(1).max(100),
                requestedEquipmentSizeType: z.string().trim().min(1).max(10),
              })
              .strict(),
          )
          .max(20)
          .optional(),
      })
      .strict();
    const pricesModeNow = (): "MOCK" | "LIVE" =>
      configureHapagLloydAdapterFromEnv()?.getPricesMode() === "LIVE"
        ? "LIVE"
        : "MOCK";
    const quotationConfirmBody = z
      .object({ confirmationId: z.uuid() })
      .strict();
    const quotationHttpStatus = (
      result: CarrierExecutionResult<unknown>,
      success = 200,
    ) =>
      result.status === "SUCCESS"
        ? success
        : result.error?.outcomeUnknown
          ? 502
          : result.error?.category === "AUTH_ERROR"
            ? 403
            : result.error?.category === "RATE_LIMIT"
              ? 429
              : result.error?.category === "API_ERROR" ||
                  result.error?.category === "TIMEOUT"
                ? 502
                : 422;
    const quotationRefusal = (
      mode: "MOCK" | "LIVE",
      error: NormalizedCarrierError,
      extra: Record<string, unknown> = {},
    ) => ({
      carrierCode: "HLCU",
      carrierName: "Hapag-Lloyd",
      sourceProvider: "GFL_QUOTATION_LEDGER",
      sourceMode: mode,
      sourceLabelVi: "Yêu cầu báo giá hãng",
      status: "ERROR",
      items: [],
      error,
      durationMs: 0,
      ...extra,
    });
    const withoutQuotationAccount = <T extends { customerIdentifier?: string }>({
      customerIdentifier: _account, ...item
    }: T) => item;
    const quotationErrorForStaff = (
      error: NormalizedCarrierError | undefined,
      canManage: boolean,
      account = env("HAPAG_LLOYD_CUSTOMER_IDENTIFIER"),
    ) => {
      if (!error || canManage || !account) return error;
      // A carrier Problem response can echo account identity in free text or a reference.
      const redact = (value: string) => {
        const escaped = account.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return value.replace(new RegExp(escaped, "gi"), "[tài khoản hãng]");
      };
      return {
        ...error,
        messageVi: redact(error.messageVi),
        technicalDetail: redact(error.technicalDetail),
        globalTransactionId: error.globalTransactionId && redact(error.globalTransactionId),
        providerCorrelationReference: error.providerCorrelationReference && redact(error.providerCorrelationReference),
      };
    };
    app.get("/api/carriers/quotations", async (req, res, next) => {
      try {
        const input = z.object({
          offerId: z.string().min(1).max(200).optional(), quoteId: z.uuid().optional(),
          mode: z.enum(["MOCK", "LIVE"]).optional(), id: z.uuid().optional(), before: z.uuid().optional(),
          visibility: z.enum(["visible", "hidden"]).optional(),
        }).strict().parse(req.query);
        res.set("Cache-Control", "no-store").json(await savedCarrierQuotations(pool, dataKind(), { ...input, userId: res.locals.staff.id }));
      } catch (error) { next(error); }
    });

    app.post("/api/carriers/quotations/prepare", async (req, res) => {
      try {
        const body = quotationPrepareBody.safeParse(req.body);
        if (!body.success)
          return res.status(400).json({
            error: "Yêu cầu tạo Quotation không hợp lệ.",
          });
        const hlAdapter = configureHapagLloydAdapterFromEnv();
        const mode = pricesModeNow();
        const request: Omit<NormalizedQuotationCreateRequest, "userConfirmed"> =
          {
            carrierCode: "HLCU",
            offerId: body.data.offerId,
            // The account identity and product always come from the server-verified offer / config.
            customerIdentifier: "",
            receivingEmail: body.data.receivingEmail || undefined,
            selectedValueAddedServices: body.data.selectedValueAddedServices,
          };
        const prepared = await defaultRateService.prepareQuotationFromOffer({
          ...request,
          userConfirmed: false,
        });
        const canManage = canManageCarrierSettings(res.locals.staff);
        const staffItems = canManage ? prepared.items : prepared.items.map(withoutQuotationAccount);
        if (prepared.status !== "SUCCESS" || !prepared.items.length)
          return res.status(quotationHttpStatus(prepared)).json({
            ...prepared,
            items: staffItems,
            error: quotationErrorForStaff(prepared.error, canManage),
          });
        const preview = prepared.items[0];
        const kind = dataKind();
        // Earlier attempts for this offer are a warning for the reviewer, not a block.
        const earlier = await previousAttempts(pool, kind, "HLCU", preview.offerId, preview.sourceMode);
        const confirmation = await createPreparedAttempt(pool, {
          kind,
          mode,
          staffId: res.locals.staff.id,
          record: { request, preview },
        });
        res.json({
          ...prepared,
          items: staffItems,
          confirmation,
          previousAttempts: canManage ? earlier : earlier.map(attempt => ({
            ...attempt,
            quotation: attempt.quotation && withoutQuotationAccount(attempt.quotation),
          })),
        });
      } catch {
        res.status(500).json({ error: "Lỗi chuẩn bị Quotation chính thức." });
      }
    });

    app.post("/api/carriers/quotations/confirm", async (req, res) => {
      const body = quotationConfirmBody.safeParse(req.body);
      if (!body.success)
        return res.status(400).json({
          error: "Thiếu mã xác nhận Quotation hợp lệ.",
        });
      const kind = dataKind();
      const staffId: string = res.locals.staff.id;
      let claimedId: string | undefined;
      let settled = false;
      try {
        // Apply current account/credentials/mode before binding the reviewed offer again.
        configureHapagLloydAdapterFromEnv();
        const claim = await claimConfirmation(pool, {
          id: body.data.confirmationId,
          staffId,
          kind,
        });
        if (!claim.ok) {
          const mode = pricesModeNow();
          return res.status(claim.reason === "NOT_FOUND" ? 404 : 409).json(
            quotationRefusal(mode, {
              carrierCode: "HLCU",
              carrierName: "Hapag-Lloyd",
              category: "VALIDATION_ERROR",
              code:
                claim.reason === "NOT_FOUND"
                  ? "QUOTATION_CONFIRMATION_NOT_FOUND"
                  : "QUOTATION_CONFIRMATION_EXPIRED_OR_USED",
              messageVi:
                claim.reason === "NOT_FOUND"
                  ? "Không tìm thấy bước xác nhận. Xem lại thông tin rồi xác nhận lại."
                  : "Bước xác nhận đã dùng hoặc đã hết hạn. Hệ thống không tự gửi lại; xem lại thông tin rồi xác nhận lại nếu bạn muốn gửi tiếp.",
              technicalDetail: claim.reason,
            }),
          );
        }
        claimedId = body.data.confirmationId;
        // Re-validated from scratch (offer still verified and unexpired, account, emails, VAS).
        const response = await defaultRateService.createQuotationFromOffer({
          ...claim.record.request,
          userConfirmed: true,
          // Sent only if the server-side offer/account/selection still equals this review.
          reviewedPreview: claim.record.preview,
        });
        const result = await persistQuotationAcknowledgement(response, () =>
          transaction(pool, async (db) => {
            await db.query("SET LOCAL statement_timeout='5000ms'");
            await catalog.ingest(db, "carrier_quotations", response.items, {
              offerId: claim.record.request.offerId,
              operation: "quotation",
              actorId: staffId,
              confirmationId: claimedId,
            });
            await completeAttempt(db, claimedId!, {
              status: "CREATED",
              quotation: response.items[0],
            });
          }),
        );
        settled = true;
        if (result.status !== "SUCCESS") {
          const unknown = Boolean(result.error?.outcomeUnknown);
          await completeAttempt(pool, claimedId, {
            status: unknown ? "UNKNOWN" : "REJECTED",
            errorCode: result.error?.code,
            // A carrier acknowledgement that could not be stored is kept on the ledger row when possible.
            acknowledgement:
              unknown && response.status === "SUCCESS"
                ? response.items[0]
                : undefined,
          }).catch(() => undefined);
        }
        const canManage = canManageCarrierSettings(res.locals.staff);
        res.status(quotationHttpStatus(result, 201)).json({
          ...result,
          items: canManage ? result.items : result.items.map(withoutQuotationAccount),
          error: quotationErrorForStaff(result.error, canManage, claim.record.preview.customerIdentifier),
          attempt:
            result.status === "SUCCESS"
              ? { status: "CREATED", requestedAt: new Date().toISOString() }
              : result.error?.outcomeUnknown
                ? { status: "UNKNOWN", requestedAt: new Date().toISOString() }
                : undefined,
        });
      } catch {
        // After a claim an exception means the carrier may or may not have acted: never retry.
        if (claimedId && !settled)
          await completeAttempt(pool, claimedId, {
            status: "UNKNOWN",
            errorCode: "QUOTATION_OUTCOME_UNKNOWN",
          }).catch(() => undefined);
        res.status(claimedId ? 502 : 500).json(
          quotationRefusal(
            pricesModeNow(),
            {
              carrierCode: "HLCU",
              carrierName: "Hapag-Lloyd",
              category: "API_ERROR",
              code: claimedId ? "QUOTATION_OUTCOME_UNKNOWN" : "INTERNAL",
              outcomeUnknown: claimedId ? true : undefined,
              messageVi: claimedId
                ? "Chưa xác định kết quả tạo Quotation. Đối soát với Hapag-Lloyd trước; hệ thống không tự gửi lại."
                : "Lỗi khởi tạo Quotation chính thức.",
              technicalDetail: "Quotation confirmation failed.",
            },
          ),
        );
      }
    });

    /**
     * One explicit or cache-only carrier search, stored as server evidence (gfl_searches).
     * Shared by the Planner route and confirmed GFL AI proposals: same quota, cache,
     * TEST/LIVE separation and validation.
     */
    const performCarrierSearch = async (body: any, staffId: string, schedulesOnly = false) => {
        if (pool && body?.rfqId)
          z.object({
            rfqId: z.uuid(),
            rfqVersion: z.number().int().positive(),
          }).parse(body);
        const hlAdapter = configureHapagLloydAdapterFromEnv();
        const defaultMode = hlAdapter?.getIntegrationMode() || "MOCK";
        const filters: PlannerSearchFilters = withValidatedRoute(
          resolvePlannerDeparture(
            body?.filters || buildInitialPlannerSearchFilters(defaultMode),
          ),
        );
        // UI sends CACHE_ONLY for automatic loads; only explicit searches spend quota.
        const livePolicy = parseLivePolicy(body?.livePolicy);

        const strictLiveSchedules =
          hlAdapter?.getSchedulesMode() === "LIVE" &&
          filters.carrierFilter !== "MAEU";
        const strictLivePrices =
          hlAdapter?.getPricesMode() === "LIVE" &&
          filters.carrierFilter !== "MAEU";

        const { scheduleQuery, rateRequest } =
          mapPlannerFiltersToCarrierRequests(filters, {
            strictLivePrices,
            strictLiveSchedules,
          });
        // LIVE carrier identity belongs to the server, not to Planner filters,
        // search provenance or user-provided API bodies.
        if (strictLivePrices) rateRequest.customerIdentifier = undefined;

        const [scheduleResult, rateResult] = await Promise.all([
          defaultScheduleService.searchSchedules(scheduleQuery, { livePolicy }),
          schedulesOnly ? undefined : defaultRateService.searchRates(rateRequest, { livePolicy }),
        ]);
        const offers = rateResult?.offers ?? [];
        // Provenance: one record per search, bound to its context and carrier configuration.
        const provenanceId = randomUUID();

        // "So với lần tra trước" — read before this search is stored.
        const offerComparisons: Record<string, PreviousOfferComparison> = {};
        if (pool) {
          const equipmentType = filters.equipmentType || "40HC";
          const excludeIds = offers.map((o) => o.id);
          const previousByGroup = new Map<
            string,
            Awaited<ReturnType<typeof catalog.previousOffer>>
          >();
          for (const offer of offers) {
            const mode = offer.sourceMode === "LIVE" ? "LIVE" : "MOCK";
            const group = [mode, offer.carrierCode, offer.polCode, offer.podCode, offer.productType].join("|");
            if (!previousByGroup.has(group))
              previousByGroup.set(
                group,
                await catalog.previousOffer({
                  mode,
                  carrierCode: offer.carrierCode,
                  pol: offer.polCode,
                  pod: offer.podCode,
                  productType: offer.productType,
                  equipmentType,
                  excludeIds,
                }),
              );
            const previous = previousByGroup.get(group);
            const comparison =
              previous &&
              comparePreviousOffer(offer, previous.offer, equipmentType, previous.seenAt);
            if (comparison) offerComparisons[offer.id] = comparison;
          }
        }

        if (pool)
          await saveSearch(
            pool,
            {
              id: provenanceId,
              filters,
              schedules: scheduleResult.schedules,
              offers,
              rfqId: body?.rfqId,
              rfqVersion: body?.rfqVersion,
              context: {
                configFingerprint: hlAdapter?.getConfigFingerprint() ?? "",
                pol: filters.polCode,
                pod: filters.podCode,
                ...(!schedulesOnly ? {
                  customerIdentifier: rateRequest.customerIdentifier,
                  equipmentType: String(rateRequest.equipmentType),
                  containerQuantity: rateRequest.quantity,
                  pricing: pricingConditionsOf(rateRequest),
                } : {}),
              },
            },
            staffId,
          );

        const combinedDataSourceMode =
          rateResult && scheduleResult.dataSourceMode !== rateResult.dataSourceMode
            ? "SEPARATED"
            : scheduleResult.dataSourceMode;

        return {
          schedules: scheduleResult.schedules,
          offers,
          offerComparisons,
          scheduleDiagnostics: scheduleResult.carrierDiagnostics,
          rateDiagnostics: rateResult?.carrierDiagnostics ?? [],
          hasPartialFailure:
            scheduleResult.hasPartialFailure || Boolean(rateResult?.hasPartialFailure),
          dataSourceMode: combinedDataSourceMode,
          dataSourceSummaryVi: scheduleResult.dataSourceSummaryVi,
          carriers: defaultCarrierRegistry.getStatuses(
            getCarrierCredentialsMap(),
          ),
          liveQuota: hlAdapter?.getLiveQuotaUsage(),
          provenanceId,
        };
    };
    app.post("/api/carriers/search", async (req, res) => {
      try {
        res.json(await performCarrierSearch(req.body, res.locals.staff.id));
      } catch (error: unknown) {
        const message =
          error instanceof ApiError
            ? error.message
            : "Lỗi truy vấn hợp nhất lịch tàu và giá cước.";
        res
          .status(
            error instanceof ApiError
              ? error.status
              : (error instanceof z.ZodError || error instanceof PresetValidationError)
                ? 400
                : 500,
          )
          .json({ error: message });
      }
    });

    /**
     * Explicit manual LIVE schedule check for one saved itinerary monitor.
     * `confirm: false` returns the cost (1 Schedules call unless cached) and the
     * quota; `confirm: true` runs it and stores the observation/alerts with
     * source_mode LIVE (migration 008). This endpoint is manual; background monitoring has separate controls.
     */
    app.post("/api/operations/monitoring/:id/live-check", async (req, res) => {
      try {
        if (!pool) throw new ApiError(503, "Cần cơ sở dữ liệu.");
        const input = z
          .object({ confirm: z.boolean().default(false) })
          .strict()
          .parse(req.body ?? {});
        const monitorId = z.uuid().parse(req.params.id);
        const hlAdapter = configureHapagLloydAdapterFromEnv();
        const m = (
          await pool.query(
            "SELECT m.*,w.state sub_state FROM gfl_monitors m JOIN gfl_watch_subscriptions w ON w.monitor_id=m.id AND w.user_id=$3 WHERE m.id=$1 AND m.data_kind=$2 AND m.merged_into IS NULL",
            [monitorId, kind, res.locals.staff.id],
          )
        ).rows[0];
        if (!m) throw new ApiError(404, "Không tìm thấy mục theo dõi.");
        if (m.data_kind !== "LIVE")
          throw new ApiError(422, "Mục TEST dùng kiểm tra lịch đã lưu.");
        if (hlAdapter?.getSchedulesMode() !== "LIVE")
          throw new ApiError(422, "Schedules API đang ở chế độ MOCK.");
        if (m.sub_state !== "ACTIVE" || m.target_kind === "ROUTE_REQUIREMENT")
          throw new ApiError(
            422,
            "Chỉ kiểm tra LIVE cho hành trình đang theo dõi.",
          );
        const item: MonitoredItinerary = { ...m.baseline, recordId: m.id };
        const { unsupported } = groupByServiceCode([item]);
        const quota = () => hlAdapter.getLiveQuotaUsage().schedules;
        const plan = {
          mode: "LIVE" as const,
          carrierServiceCode: item.carrierServiceCode,
          quotaCost: unsupported.length ? 0 : 1,
          quota: quota(),
          unsupportedVi: unsupported[0]?.reasonVi,
        };
        if (!input.confirm || unsupported.length) {
          res.json({ plan });
          return;
        }
        const r = await defaultScheduleService.searchVesselSchedules(
          {
            carrierServiceCode: item.carrierServiceCode!,
            carrierFilter: item.carrierCode as CarrierFilter,
          },
          { livePolicy: "CACHE_FIRST", purpose: "MANUAL" },
        );
        const diag = r.carrierDiagnostics.find(
          (d) => d.status === "ERROR" || d.status === "UNAVAILABLE",
        );
        if (diag && r.vesselSchedules.length === 0) {
          // Local quota/gap refusals sent nothing: 429, not a carrier failure.
          res.status(diag.error?.category === "RATE_LIMIT" ? 429 : 502).json({
            plan: { ...plan, quota: quota() },
            error: {
              category: diag.error?.category,
              messageVi:
                diag.error?.messageVi || "Không tra cứu được lịch tuyến.",
            },
          });
          return;
        }
        const published = r.vesselSchedules.filter(
          (v) =>
            v.sourceMode === "LIVE" &&
            v.carrierCode === item.carrierCode &&
            (v.carrierServiceCode || "").toUpperCase() ===
              (item.carrierServiceCode || "").toUpperCase(),
        );
        const result = detectScheduleChange(item, published);
        const observation = await transaction(pool, async (db) => {
          await catalog.ingest(db, "vessel_publications", r.vesselSchedules, {
            operation: "monitoring-live-check",
          });
          const locked = (
            await db.query(
              "SELECT * FROM gfl_monitors WHERE id=$1 FOR UPDATE",
              [m.id],
            )
          ).rows[0];
          if (locked.version !== m.version || locked.state !== "ACTIVE")
            throw new ApiError(409, "Mục theo dõi đã thay đổi.");
          const shipment = locked.shipment_id
            ? (
                await db.query(
                  "SELECT status FROM gfl_shipments WHERE id=$1 FOR SHARE",
                  [locked.shipment_id],
                )
              ).rows[0]
            : null;
          return recordMonitorObservation(
            db,
            locked,
            shipment,
            published,
            result,
            "LIVE",
          );
        });
        res.json({
          plan: { ...plan, quota: quota() },
          result,
          observationId: observation?.id,
          freshness: r.carrierDiagnostics[0]?.freshness,
        });
      } catch (error: unknown) {
        const status =
          error instanceof ApiError
            ? error.status
            : error instanceof z.ZodError
              ? 400
              : 500;
        if (status === 500)
          logEvent("runtime.failed", {
            component: "web",
            code: safeErrorCode(error),
          });
        res.status(status).json({
          error:
            status === 500
              ? "Lỗi kiểm tra lịch tàu."
              : (error as Error).message,
        });
      }
    });

    app.post('/api/copilot/chat',(req,res)=>handleCopilotChat(req,res,copilotForStaff(res.locals?.staff?.id)));
    // AI providers (configured or not — never keys), selection mode, usage, knowledge index
    app.get("/api/ai/status", (_req, res) => {
      res.json(getCopilotStatus());
    });

    // Unknown API routes return JSON 404 instead of falling through to the SPA.
    app.use("/api", (_req, res) => {
      res.status(404).json({ error: "Không tìm thấy API." });
    });
    app.use(
      (
        error: any,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        const status =
          error instanceof ApiError
            ? error.status
            : error instanceof z.ZodError
              ? 400
              : error.code === "23503" || error.code === "23505"
                ? 422
                : error.type === "entity.parse.failed"
                  ? 400
                  : error.type === "entity.too.large"
                    ? 413
                    : 500;
        if (status === 500)
          logEvent("runtime.failed", {
            component: "web",
            code: safeErrorCode(error),
            setting: (error as { setting?: string })?.setting,
          });
        res.status(status).json({
          error:
            error instanceof ApiError
              ? error.message
              : status < 500
                ? "Dữ liệu không hợp lệ."
                : "Lỗi máy chủ.",
          code: error instanceof ApiError ? error.code : "REQUEST_FAILED",
        });
      },
    );

    // Service-worker updates must revalidate; no authenticated response is stored by the worker.
    app.use(['/sw.js','/manifest.webmanifest'], (_req, res, next) => { res.set('Cache-Control','no-cache'); next(); });
    if (process.env.NODE_ENV !== "production") {
      const { createServer: createViteServer } = await import("vite");
      vite = await createViteServer({
        configFile: path.resolve(__dirname, "..", "vite.config.ts"),
        server: { middlewareMode: true, hmr: false, ws: false },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.resolve(__dirname, "..", "dist");
      app.use(express.static(distPath));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }

    let closing: Promise<void> | undefined;
    return {
      app,
      drain: () => {
        draining = true;
      },
      close: () => {
        draining = true;
        return (closing ||= (async () => {
          auth?.close();
          await vite?.close();
          await pool?.end();
        })());
      },
    };
  } catch (error) {
    auth?.close();
    await vite?.close();
    await pool?.end();
    throw error;
  }
}

async function startServer() {
  const application = await createApplication();
  const { port, shutdownMs } = validateEnvironment("web");
  const server = application.app.listen(port, process.env.APP_BIND_HOST || "127.0.0.1", () =>
    logEvent("runtime.ready", { component: "web", port }),
  );
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    application.drain();
    logEvent("runtime.stopping", { component: "web", signal });
    const deadline = setTimeout(() => {
      logEvent("runtime.forced_shutdown", { component: "web" });
      server.closeAllConnections();
      process.exit(1);
    }, shutdownMs);
    server.close(() => {
      void application
        .close()
        .then(() => {
          clearTimeout(deadline);
          logEvent("runtime.stopped", { component: "web" });
        })
        .catch(() => {
          clearTimeout(deadline);
          process.exitCode = 1;
        });
    });
    server.closeIdleConnections();
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => stop(signal));
  server.on("error", (error) => {
    logEvent("runtime.failed", {
      component: "web",
      code: safeErrorCode(error),
      setting: (error as { setting?: string })?.setting,
    });
    void application.close().then(() => {
      process.exitCode = 1;
    });
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === __filename)
  startServer().catch((error) => {
    logEvent("runtime.failed", {
      component: "web",
      code: safeErrorCode(error),
      setting: (error as { setting?: string })?.setting,
    });
    process.exitCode = 1;
  });
