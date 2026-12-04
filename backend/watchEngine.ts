import { formatRouteWatchDiscovery } from "../shared/routeWatch.ts";
import { randomUUID, createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.ts";
import { runtimeEnvObject } from "./carrierRuntime.ts";
import { contentHash } from "./carrierCatalog.ts";
import { rebaseDemoRecord } from "./carriers/demoPlannerData.ts";
import { cutoffCategory } from '../shared/carrierCore.ts';
import { notifySubscribers, notifyUser, type NotificationDraft } from "./notifications.ts";
import type {
  DemoFreightRateOffer,
  NormalizedVesselSchedule,
  OfferDepartureAvailability,
  ScheduleOption,
} from "../shared/types.ts";
import type { CarrierExecutionResult } from "../shared/carrierCore.ts";
import { offerRoutingKey } from "../shared/offerPricePresentation.ts";
import { getOfferValidity } from "../shared/shipmentInsights.ts";
import { groupByServiceCode } from "../shared/scheduleMonitoring.ts";
import { identifySailing } from "../shared/sailingIdentity.ts";
import {
  monitorIntervalMinutes,
  normalizeConstraints,
  resolveWatchSettings,
  type WatchPriceRequest,
} from "../shared/watchSettings.ts";
import {
  INITIAL_PRICE_STATE,
  approachingDeadlines,
  diffDeadlines,
  evaluateItinerary,
  evaluateOfferFreshness,
  evaluatePrice,
  findBetterAlternative,
  snapshotDeadlines,
  snapshotOffer,
  trackAlternative,
  type Alternative,
  type DeadlineSnap,
  type PriceState,
  type WatchEvent,
} from "../shared/watchEvaluators.ts";

/**
 * Background watch checks. Everything here is read-only towards carriers: price and schedule reads
 * through the shared services (their quota guards apply), never a quotation or booking write.
 * A failed, partial, throttled, expired or non-LIVE answer changes nothing except the monitor's
 * health; a facet that cannot be supported says so (`watch_state.limitations`) instead of guessing.
 */

type Queryable = Pick<Pool, "query">;

export interface PriceEvidence {
  /** True only for an authoritative, successful, complete answer. */
  complete: boolean;
  offers: DemoFreightRateOffer[];
  /** The carrier's per-departure answer (also for departures it did not price). */
  availability?: OfferDepartureAvailability[];
  errorCode?: string;
  /** A permanent limitation (not a failure): nothing is concluded and nothing counts as failed. */
  limitation?: string;
}
export interface ScheduleEvidence {
  complete: boolean;
  /** What the carrier now says about the watched sailing (vessel/voyage, published cut-offs); null when not identifiable. */
  schedule: ScheduleOption | null;
  /** LIVE: the carrier's vessel schedules (for the saved-schedule comparison). */
  vessels?: NormalizedVesselSchedule[];
  errorCode?: string;
  limitation?: string;
  /** What the carrier's evidence established about the SAME sailing (vessel swap / renumbered voyage); absent = names decide (MOCK catalog). */
  identity?: { vesselChanged: boolean; voyageChanged: boolean };
  /** Why the sailing (and its cut-offs) could not be identified although the carrier answered: a limitation, never a change. */
  note?: string;
}
export interface WatchEvidence {
  price?: PriceEvidence;
  schedule?: ScheduleEvidence;
}

/** The carrier/catalog side of a check, injectable so tests never reach a provider. */
export interface WatchSources {
  /** True when answering means calling a carrier: the worker then runs the job in three phases (no locks, lease heartbeat). */
  external?: boolean;
  /**
   * Limitations known BEFORE any carrier call: a facet that can never be answered (unsupported carrier,
   * missing routing identity, missing service code) is reported as such and no call is made for it.
   */
  preflight?(monitor: any, plan: { schedule: boolean; price: boolean }): { schedule?: string; price?: string };
  currentSchedule(db: Queryable, monitor: any): Promise<ScheduleEvidence>;
  priceObservation(db: Queryable, monitor: any, request: WatchPriceRequest): Promise<PriceEvidence>;
}

/**
 * Background LIVE reads are opt-in (default off) and read-only. The admin setting (Cài đặt hãng tàu)
 * overrides the deployment default through the runtime overlay.
 */
export function liveBackgroundEnabled(env: NodeJS.ProcessEnv = runtimeEnvObject()): boolean {
  return env.MONITOR_LIVE_ENABLED?.trim().toLowerCase() === "true";
}
/** The scheduler runs unless explicitly switched off (browser tests drive checks by hand). */
export function schedulerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GFL_MONITOR_SCHEDULER?.trim().toLowerCase() !== "off";
}

const demoShift = (m: any) => (typeof m.baseline?.demoShiftDays === "number" ? m.baseline.demoShiftDays : 0);

/** TEST data: the MOCK catalog stored in PostgreSQL (the same rows the Planner searched). */
export const mockSources: WatchSources = {
  external: false,
  async currentSchedule(db, m) {
    const row = (
      await db.query(
        `SELECT payload FROM gfl_schedule_snapshots WHERE data_kind=$1 AND source_mode='MOCK' AND variant='current'
         AND payload->>'id'=$2 ORDER BY imported_at DESC,id LIMIT 1`,
        [m.data_kind, m.baseline.scheduleId],
      )
    ).rows[0];
    const schedule = row ? ((demoShift(m) ? rebaseDemoRecord(row.payload, demoShift(m)) : row.payload) as ScheduleOption) : null;
    return { complete: true, schedule };
  },
  async priceObservation(db, m, request) {
    const rows = (
      await db.query(
        `SELECT DISTINCT ON(provider,original_id) payload FROM gfl_rate_offers
         WHERE data_kind=$1 AND source_mode='MOCK' AND variant='current' ORDER BY provider,original_id,imported_at DESC,id`,
        [m.data_kind],
      )
    ).rows.map((r) => (demoShift(m) ? rebaseDemoRecord(r.payload, demoShift(m)) : r.payload) as DemoFreightRateOffer);
    return {
      complete: true,
      offers: rows.filter(
        (o) => o.polCode === m.baseline.polCode && o.podCode === m.baseline.podCode && o.productType === request.productType,
      ),
    };
  },
};

const code = (v: unknown, fallback: string) => String(v || fallback).replace(/[^A-Z0-9_ -]/gi, "").slice(0, 40) || fallback;

/**
 * Whether a carrier answer is authoritative LIVE evidence. Anything else is either a permanent
 * limitation (MOCK mode, unsupported carrier) or an incomplete answer (error, throttled, partial,
 * empty, expired cache, failed refresh): neither may support a conclusion.
 *
 * Fail closed: the carrier adapters state `contractVerification` ("FULL"/"PARTIAL") and `freshness`
 * (origin, fetchedAt, and expiresAt for cached data) on every LIVE answer. An answer that does not
 * state them cannot be shown to be complete or current, so it is never evidence.
 * `allowEmpty`: a Prices answer that priced nothing but carries the carrier's per-routing
 * availability is a valid, informative answer (the adapter reports it as EMPTY).
 */
export function liveAnswerProblem(
  diagnostics: Array<CarrierExecutionResult<any>>,
  carrierCode: string,
  now: number,
  options: { allowEmpty?: boolean } = {},
): { limitation?: string; errorCode?: string } | null {
  const mine = diagnostics.filter((d) => String(d.carrierCode).toUpperCase() === String(carrierCode).toUpperCase());
  if (!mine.length) return { limitation: "Hãng này chưa có nguồn LIVE được hỗ trợ cho kiểm tra nền." };
  if (mine.some((d) => d.sourceMode !== "LIVE"))
    return { limitation: "API của hãng đang ở chế độ MOCK: không có dữ liệu LIVE để kiểm tra nền." };
  for (const d of mine) {
    if (d.status === "ERROR" || d.status === "UNAVAILABLE")
      return { errorCode: d.error?.code === "PRICES_OFFERS_EXPIRED" ? "OFFER_EXPIRED" : code(d.error?.category || d.error?.code || d.status, "CARRIER_ERROR") };
    if (d.status === "NOT_REQUESTED") return { errorCode: "NOT_REQUESTED" };
    const informative = options.allowEmpty && d.status === "EMPTY" && (d.offerAvailability || []).length > 0;
    if (d.status !== "SUCCESS" && !informative) return { errorCode: "EMPTY_ANSWER" };
    if (d.contractVerification === "PARTIAL") return { errorCode: "PARTIAL_ANSWER" };
    if (d.contractVerification !== "FULL") return { errorCode: "UNVERIFIED_ANSWER" };
    const f = d.freshness;
    if (!f || (f.origin !== "NETWORK" && f.origin !== "CACHE") || !Number.isFinite(Date.parse(f.fetchedAt || ""))) return { errorCode: "FRESHNESS_UNKNOWN" };
    if (f.refreshAttempt) return { errorCode: "REFRESH_FAILED" };
    const until = Date.parse(f.expiresAt || "");
    // Cached data is only as good as its stated expiry; a fresh network answer may omit it.
    if (f.origin === "CACHE" && !Number.isFinite(until)) return { errorCode: "FRESHNESS_UNKNOWN" };
    if (Number.isFinite(until) && until <= now) return { errorCode: "EXPIRED_ANSWER" };
  }
  return null;
}

/**
 * The watched sailing in the carrier's schedule, identified from carrier evidence only (see
 * sailingIdentity): the saved vessel/voyage, or the same sailing under another vessel / voyage number.
 * Ambiguous or unverifiable → no schedule and a stated limitation; never a guessed change.
 */
export function scheduleFromVessels(
  vessels: NormalizedVesselSchedule[],
  baseline: any,
): { schedule: ScheduleOption | null; identity?: { vesselChanged: boolean; voyageChanged: boolean }; note?: string } {
  const found = identifySailing(vessels, baseline);
  if (found.status !== "IDENTIFIED") return { schedule: null, note: found.reasonVi };
  const { vessel: v, call: c } = found;
  return {
    identity: { vesselChanged: found.vesselChanged, voyageChanged: found.voyageChanged },
    schedule: {
      vesselName: v.vesselName,
      voyageNumber: c.carrierExportVoyageNumber || baseline.voyage,
      cutOffs: c.cutOffs || [],
      pol: { name: c.locationName, unlocode: c.unlocode },
      pod: { name: baseline.podCode, unlocode: baseline.podCode },
      etd: "",
      eta: "",
    } as unknown as ScheduleOption,
  };
}

const LIVE_PRICE_CARRIER = "HLCU";
/** Why a LIVE schedule/price read can never be answered for this monitor (no carrier call is made for it). */
function liveLimitations(m: any): { schedule?: string; price?: string } {
  const out: { schedule?: string; price?: string } = {};
  if (m.target_kind !== "ITINERARY") out.schedule = "Theo dõi LIVE nền chỉ hỗ trợ hành trình đã lưu (ITINERARY).";
  else {
    const { unsupported } = groupByServiceCode([{ ...m.baseline, recordId: m.id }]);
    if (unsupported.length) out.schedule = unsupported[0].reasonVi;
  }
  if (!m.baseline?.routingKey) out.price = "Chưa theo dõi giá LIVE được: phương án này chưa có định danh chuyến (routing) từ Prices.";
  else if (m.baseline.carrierCode !== LIVE_PRICE_CARRIER) out.price = "Hãng này chưa có API giá LIVE trong hệ thống.";
  else if (!/^\d{4}-\d{2}-\d{2}/.test(String(m.baseline.baselineEtd || ""))) out.price = "Chưa theo dõi giá LIVE được: thiếu ngày khởi hành đã lưu.";
  return out;
}

/**
 * LIVE evidence through the shared Prices/Schedules services: their quota guards, cache and minimum
 * gaps apply (purpose MONITORING). A refused call is just a failed check; nothing is written to a carrier.
 */
export function liveSources(services: {
  rates: { searchRates: (request: any, options?: any) => Promise<any> };
  schedules: { searchVesselSchedules: (query: any, options?: any) => Promise<any> };
}): WatchSources {
  return {
    external: true,
    preflight: (m, plan) => {
      const l = liveLimitations(m);
      return { ...(plan.schedule && l.schedule ? { schedule: l.schedule } : {}), ...(plan.price && l.price ? { price: l.price } : {}) };
    },
    async currentSchedule(_db, m) {
      const item = { ...m.baseline, recordId: m.id };
      const limitation = liveLimitations(m).schedule;
      if (limitation) return { complete: false, schedule: null, limitation };
      const r = await services.schedules.searchVesselSchedules(
        { carrierServiceCode: item.carrierServiceCode, carrierFilter: item.carrierCode },
        { livePolicy: "CACHE_FIRST", purpose: "MONITORING" },
      );
      const problem = liveAnswerProblem(r.carrierDiagnostics || [], item.carrierCode, Date.now());
      if (problem) return { complete: false, schedule: null, ...problem };
      const vessels = (r.vesselSchedules as NormalizedVesselSchedule[]).filter(
        (v) =>
          v.sourceMode === "LIVE" &&
          v.carrierCode === item.carrierCode &&
          (v.carrierServiceCode || "").toUpperCase() === (item.carrierServiceCode || "").toUpperCase(),
      );
      if (!vessels.length) return { complete: false, schedule: null, errorCode: "NO_LIVE_DATA" };
      return { complete: true, vessels, ...scheduleFromVessels(vessels, m.baseline) };
    },
    async priceObservation(_db, m, request) {
      const limitation = liveLimitations(m).price;
      if (limitation) return { complete: false, offers: [], limitation };
      const departure = String(m.baseline.baselineEtd || "").slice(0, 10);
      const result = await services.rates.searchRates(
        {
          placeOfReceipt: m.baseline.polCode,
          placeOfDelivery: m.baseline.podCode,
          equipmentType: request.equipmentType,
          quantity: request.quantity,
          commodityTypeGroup: request.commodityTypeGroup,
          commodityTypeGroupNumber: request.commodityTypeGroupNumber,
          cargoGrossWeight: request.cargoGrossWeightKg,
          cargoGrossWeightUnit: "KG",
          isHazardous: request.isHazardous,
          imoClass: request.imoClass,
          unNumber: request.unNumber,
          receiptTypeAtOrigin: request.receiptType,
          deliveryTypeAtDestination: request.deliveryType,
          earliestDepartureDate: departure,
          productIdentifiers: [request.productType],
          carrierFilter: m.baseline.carrierCode || "ALL",
        },
        { livePolicy: "CACHE_FIRST", purpose: "MONITORING" },
      );
      const diagnostics = (result.carrierDiagnostics || []) as Array<CarrierExecutionResult<DemoFreightRateOffer>>;
      const problem = liveAnswerProblem(diagnostics, m.baseline.carrierCode || "", Date.now(), { allowEmpty: true });
      if (problem) return { complete: false, offers: [], ...problem };
      return {
        complete: !result.hasPartialFailure,
        offers: (result.offers || []).filter((o: DemoFreightRateOffer) => o.sourceMode === "LIVE"),
        availability: diagnostics.flatMap((d) => d.offerAvailability || []).filter((a) => a.sourceMode === "LIVE"),
        ...(result.hasPartialFailure ? { errorCode: "PARTIAL_ANSWER" } : {}),
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------------------------

/** Deterministic job key per monitor and time slot: two workers never double-enqueue a slot. */
function slotKey(monitorId: string, slot: number): string {
  const h = createHash("md5").update(`${monitorId}:${slot}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Enqueues a check for every ACTIVE monitor whose time has come and moves its next time forward by
 * the shortest interval its active watchers asked for. One query, no scoring: carrier limits are
 * enforced where the calls are made (quota store), and a refused call is just a failed check.
 */
export async function enqueueDueMonitors(
  pool: Pool,
  options: { liveEnabled?: boolean; limit?: number } = {},
): Promise<number> {
  const liveEnabled = options.liveEnabled ?? liveBackgroundEnabled();
  return transaction(pool, async (db) => {
    const due = (
      await db.query(
        `SELECT m.id,m.version FROM gfl_monitors m
         WHERE m.state='ACTIVE' AND m.merged_into IS NULL AND m.next_check_at<=clock_timestamp()
           AND (m.data_kind='TEST' OR ($1::boolean AND NOT (m.target_kind='ROUTE_REQUIREMENT' AND m.baseline ? 'rule')))
         ORDER BY m.next_check_at,m.id LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [liveEnabled, options.limit ?? 50],
      )
    ).rows;
    for (const m of due) {
      const subs = (
        await db.query("SELECT settings FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND state='ACTIVE'", [m.id])
      ).rows;
      const minutes = monitorIntervalMinutes(subs);
      const slot = Math.floor(Date.now() / (minutes * 60_000));
      await db.query(
        `INSERT INTO gfl_monitor_jobs(id,monitor_id,baseline_version,request_key) VALUES($1,$2,$3,$4)
         ON CONFLICT(monitor_id,request_key) DO NOTHING`,
        [randomUUID(), m.id, m.version, slotKey(m.id, slot)],
      );
      await db.query("UPDATE gfl_monitors SET next_check_at=clock_timestamp()+($2*interval '1 minute') WHERE id=$1", [m.id, minutes]);
    }
    return due.length;
  });
}

// ---------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------

const tone = (s: WatchEvent["severity"]) => (s === "warning" ? "warning" : s === "critical" ? "danger" : "info");

async function storeObservation(db: PoolClient, m: any, published: unknown, result: unknown, mode: "MOCK" | "LIVE") {
  const hash = contentHash(published as any);
  const inserted = (
    await db.query(
      `INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(monitor_id,baseline_version,source_mode,source_hash) DO NOTHING RETURNING id`,
      [randomUUID(), m.id, m.version, hash, m.baseline, JSON.stringify(published), result, mode],
    )
  ).rows[0];
  if (inserted) return inserted.id as string;
  return (
    await db.query(
      "SELECT id FROM gfl_observations WHERE monitor_id=$1 AND baseline_version=$2 AND source_mode=$3 AND source_hash=$4",
      [m.id, m.version, mode, hash],
    )
  ).rows[0].id as string;
}

/** Shared evidence for an event (one alert per monitor/baseline/occurrence). Returns its id. */
async function storeAlert(db: PoolClient, m: any, observationId: string, event: WatchEvent, mode: "MOCK" | "LIVE") {
  const result = {
    kind: "WATCH",
    status: event.type,
    tone: tone(event.severity),
    facet: event.facet,
    summaryVi: `${event.titleVi}. ${event.bodyVi}`,
    recordId: m.id,
    data: event.data,
    dedupe: event.dedupeKey,
  };
  const hash = contentHash({ mode, result } as any);
  const inserted = (
    await db.query(
      `INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(monitor_id,baseline_version,result_hash) DO NOTHING RETURNING id`,
      [randomUUID(), m.id, observationId, m.version, hash, result],
    )
  ).rows[0];
  if (inserted) return inserted.id as string;
  return (
    await db.query("SELECT id FROM gfl_alerts WHERE monitor_id=$1 AND baseline_version=$2 AND result_hash=$3", [m.id, m.version, hash])
  ).rows[0].id as string;
}

const draftOf = (e: WatchEvent, alertId: string | null): NotificationDraft => ({
  type: e.type,
  severity: e.severity,
  title: e.titleVi,
  body: e.bodyVi,
  dedupeKey: e.dedupeKey,
  data: e.data,
  alertId,
});

export interface CheckOutcome {
  ran: boolean;
  failed?: string;
  events: number;
}

interface WatchSub {
  user_id: string;
  settings: unknown;
  watch_state: any;
  cfg: ReturnType<typeof resolveWatchSettings>;
}
export interface WatchPlan {
  subs: WatchSub[];
  request: WatchPriceRequest | null;
  schedule: boolean;
  price: boolean;
}

/** What a check needs to ask a carrier, from the monitor and its ACTIVE watchers' own settings. */
export async function planWatchChecks(db: Queryable, m: any, forUpdate = false): Promise<WatchPlan | null> {
  if (m.target_kind !== "ITINERARY") return null;
  const subs = (
    await db.query(
      `SELECT user_id,settings,watch_state FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND state='ACTIVE'${forUpdate ? " FOR UPDATE" : ""}`,
      [m.id],
    )
  ).rows.map((s) => ({ ...s, cfg: resolveWatchSettings(s.settings) })) as WatchSub[];
  if (!subs.length) return null;
  const request = (m.baseline?.request as WatchPriceRequest | undefined) ?? null;
  const price = Boolean(request) && subs.some((s) => s.cfg.alerts.price);
  const live = m.data_kind === "LIVE";
  const schedule = subs.some((s) => s.cfg.alerts.schedule || s.cfg.alerts.deadlines) && (live || Boolean(m.baseline?.scheduleId));
  return price || schedule ? { subs, request, price, schedule } : null;
}

const raceTimeout = <T>(work: Promise<T>, ms: number, onTimeout: T): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(onTimeout), ms);
    work.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
/** One evidence call may take this long before the check is recorded as failed (the call itself is never repeated). */
export const EVIDENCE_TIMEOUT_MS = 90_000;

/** The carrier/catalog side. Touches no monitor row and holds no lock: safe to run outside a transaction. */
export async function collectEvidence(db: Queryable, m: any, plan: WatchPlan, sources: WatchSources, timeoutMs = EVIDENCE_TIMEOUT_MS): Promise<WatchEvidence> {
  const evidence: WatchEvidence = {};
  const guard = async <T extends { complete: boolean; errorCode?: string }>(work: () => Promise<T>, empty: T): Promise<T> => {
    try {
      return await raceTimeout(work(), timeoutMs, { ...empty, complete: false, errorCode: "TIMEOUT" });
    } catch (e) {
      return { ...empty, complete: false, errorCode: code((e as any)?.code || (e as Error)?.message, "CHECK_ERROR") };
    }
  };
  // A facet that can never be answered says so up front: no carrier call is made for it.
  const pre = sources.preflight?.(m, plan) ?? {};
  if (plan.schedule)
    evidence.schedule = pre.schedule
      ? { complete: false, schedule: null, limitation: pre.schedule }
      : await guard(() => sources.currentSchedule(db, m), { complete: false, schedule: null } as ScheduleEvidence);
  if (plan.price && plan.request)
    evidence.price = pre.price
      ? { complete: false, offers: [], limitation: pre.price }
      : await guard(() => sources.priceObservation(db, m, plan.request!), { complete: false, offers: [] } as PriceEvidence);
  return evidence;
}

/** The watched routing's price in a complete answer, or why no conclusion/price can be drawn. */
export function observePrice(
  ev: PriceEvidence,
  m: any,
  request: WatchPriceRequest,
  observedAt: string,
  now: number,
): { failed?: string; limitation?: string; snapshot?: ReturnType<typeof snapshotOffer>; reason?: string; alternatives?: Alternative[] } {
  if (ev.limitation) return { limitation: ev.limitation };
  if (!ev.complete) return { failed: ev.errorCode || "INCOMPLETE_ANSWER" };
  const live = m.data_kind === "LIVE";
  const key: string | undefined = m.baseline.routingKey;
  if (live && !key)
    return { limitation: "Chưa theo dõi giá LIVE được: phương án này chưa có định danh chuyến (routing) từ Prices." };
  const same = (o: DemoFreightRateOffer) => (key ? offerRoutingKey(o) === key : Boolean(m.baseline.scheduleId) && o.scheduleId === m.baseline.scheduleId);
  const priced = ev.offers
    .filter((o) => o.productType === request.productType)
    .map((o) => ({ o, snap: snapshotOffer(o, request.equipmentType, observedAt, offerRoutingKey(o)) }));
  const watched = priced.find((p) => same(p.o) && p.snap);
  const alternatives: Alternative[] = priced
    .filter((p) => p.snap && !same(p.o))
    .map((p) => {
      const vessel = (p.o.legs || []).filter((l: any) => !l.modeOfTransport || l.modeOfTransport === "VESSEL");
      return {
        label: `${p.o.carrierName || p.o.carrierCode}${vessel[0]?.vesselName ? ` · ${vessel[0].vesselName}` : ""}`,
        etd: p.o.placeOfReceiptDate || p.o.portOfLoadingDateTime,
        eta: p.o.placeOfDeliveryDateTime,
        ...(vessel.length ? { transshipments: vessel.length - 1 } : {}),
        snapshot: p.snap!,
      };
    });
  if (watched) {
    // An expired LIVE offer is not a current price: no conclusion either way.
    if (live && getOfferValidity(watched.o, now).state === "EXPIRED") return { failed: "OFFER_EXPIRED" };
    return { snapshot: watched.snap!, alternatives };
  }
  if (!live) return { snapshot: null, alternatives };
  // LIVE: "not priced" needs the carrier's own evidence about THIS routing, or a non-empty answer that lacks it.
  const entry = (ev.availability || []).find((a) => a.routingKey === key && a.productType === request.productType);
  if (entry?.offered) return { failed: "INCONSISTENT_ANSWER" };
  // The carrier dropped the offer because its own window passed: that is expiry (clock notice), never a lost price.
  if (entry?.reasonCode === "OFFER_EXPIRED") return { failed: "OFFER_EXPIRED" };
  if (entry) return { snapshot: null, reason: entry.reasonShortVi || entry.status, alternatives };
  if (!ev.offers.length && !(ev.availability || []).length) return { failed: "EMPTY_ANSWER" };
  return { snapshot: null, alternatives };
}

const nowIso = (now: number) => new Date(now).toISOString();

/**
 * Applies collected evidence inside the caller's transaction: evaluates per user, stores shared
 * evidence and per-user notifications, and records monitor health. A failure of the carrier side is
 * health only (no alert, no price conclusion, no retry loop: the next attempt is the next interval).
 */
export async function applyWatchChecks(db: PoolClient, m: any, evidence: WatchEvidence, now = Date.now()): Promise<CheckOutcome> {
  const plan = await planWatchChecks(db, m, true);
  if (!plan) return { ran: false, events: 0 };
  const { subs } = plan;
  const mode: "MOCK" | "LIVE" = m.data_kind === "LIVE" ? "LIVE" : "MOCK";
  const observedAt = nowIso(now);
  const state: Record<string, any> = { ...(m.watch_state || {}), limitations: { ...(m.watch_state?.limitations || {}) } };
  const sharedEvents: WatchEvent[] = [];
  const userEvents: Array<{ userId: string; event: WatchEvent }> = [];
  const published: Record<string, unknown> = { kind: "WATCH" };
  let failed: string | undefined;
  const limit = (facet: string, text?: string) => (text ? (state.limitations[facet] = text) : delete state.limitations[facet]);

  // LIVE cut-offs that can no longer be tied to the sailing are history, not a current deadline: the
  // snapshot is kept untouched (evidence) but flagged, and reminders stay suspended until the carrier
  // identifies the sailing again and states its deadlines (TEST/MOCK catalogs have no such gap).
  const suspendDeadlines = (reason: string) => {
    if (m.data_kind !== "LIVE" || !state.deadlines) return;
    state.deadlinesUnverified = { since: state.deadlinesUnverified?.since ?? observedAt, reason, ...(state.deadlinesVerifiedAt ? { lastVerifiedAt: state.deadlinesVerifiedAt } : {}) };
  };
  const sch = evidence.schedule;
  if (sch) {
    if (sch.limitation) {
      limit("schedule", sch.limitation);
      suspendDeadlines(sch.limitation);
    } else if (!sch.complete) failed = sch.errorCode || "INCOMPLETE_ANSWER";
    else {
      limit("schedule");
      // Not identifiable (ambiguous, vessel unassigned, gone): said plainly, nothing concluded either way.
      limit("itinerary", sch.schedule ? undefined : sch.note);
      if (!sch.schedule) suspendDeadlines(sch.note || "Không xác định được chuyến đang theo dõi.");
      if (sch.schedule) {
        const it = evaluateItinerary(m.baseline, sch.schedule, state.itineraryReported, observedAt, sch.identity);
        state.itineraryReported = it.reported;
        if (it.event && subs.some((s) => s.cfg.alerts.schedule)) sharedEvents.push(it.event);
        const snap = snapshotDeadlines(sch.schedule);
        const previous = state.deadlines as DeadlineSnap[] | undefined;
        // After an unverified gap the old values belong to a sailing we could not confirm: re-baseline
        // on the carrier's current statement instead of reporting a "change" against them.
        if (previous && !state.deadlinesUnverified && subs.some((s) => s.cfg.alerts.deadlines)) sharedEvents.push(...diffDeadlines(previous, snap, observedAt));
        state.deadlines = snap;
        state.deadlinesVerifiedAt = observedAt;
        delete state.deadlinesUnverified;
        published.schedule = { vesselName: sch.schedule.vesselName, voyage: sch.schedule.voyageNumber, deadlines: snap };
      }
    }
  }

  const priceEv = evidence.price;
  const priceSubs = subs.filter((s) => s.cfg.alerts.price);
  const clockChecked = new Set<string>();
  if (priceEv && plan.request) {
    const obs = observePrice(priceEv, m, plan.request, observedAt, now);
    if (obs.limitation) limit("price", obs.limitation);
    else if (obs.failed) failed = failed || obs.failed;
    else {
      limit("price");
      published.price = { watched: obs.snapshot ?? null, reason: obs.reason ?? null, alternatives: (obs.alternatives || []).map((a) => ({ label: a.label, subtotal: a.snapshot.subtotal })) };
      for (const sub of priceSubs) {
        const prior: PriceState = sub.watch_state?.price ?? { ...INITIAL_PRICE_STATE };
        const r = evaluatePrice(prior, { complete: true, snapshot: obs.snapshot ?? null, reason: obs.reason }, { thresholdPct: sub.cfg.priceThresholdPct, mode: sub.cfg.priceAlertMode, observedAt });
        const fresh = evaluateOfferFreshness(r.state, now);
        clockChecked.add(sub.user_id);
        let ps = fresh.state;
        const events = [...r.events, ...fresh.events];
        let better: WatchEvent | null = null;
        if (sub.cfg.priceAlertMode !== 'STATUS_ONLY' && obs.snapshot && ps.status === "AVAILABLE" && ps.reference)
          better = findBetterAlternative(ps.reference, obs.alternatives || [], {
            thresholdPct: sub.cfg.priceAlertMode === 'ALL_CHANGES' ? 0 : sub.cfg.priceThresholdPct,
            constraints: normalizeConstraints(sub.watch_state?.constraints),
            observedAt,
          });
        const tracked = trackAlternative(ps, better);
        ps = tracked.state;
        if (tracked.event) events.push(tracked.event);
        sub.watch_state = { ...(sub.watch_state || {}), price: ps };
        for (const event of events) userEvents.push({ userId: sub.user_id, event });
      }
    }
  }

  // The offer's own window is a clock fact: it is reported whatever this check's carrier answer was
  // (failed, partial, refused, or not asked at all) - and it is not a price loss.
  for (const sub of priceSubs) {
    if (clockChecked.has(sub.user_id) || !sub.watch_state?.price) continue;
    const fresh = evaluateOfferFreshness(sub.watch_state.price, now);
    if (!fresh.events.length) continue;
    sub.watch_state = { ...sub.watch_state, price: fresh.state };
    for (const event of fresh.events) userEvents.push({ userId: sub.user_id, event });
  }

  for (const sub of subs)
    if (sub.watch_state?.price)
      await db.query("UPDATE gfl_watch_subscriptions SET watch_state=$3 WHERE monitor_id=$1 AND user_id=$2", [m.id, sub.user_id, sub.watch_state]);
  let events = 0;
  if (sharedEvents.length || userEvents.length) {
    const observationId = await storeObservation(db, m, published, { kind: "WATCH", status: "CHECKED" }, mode);
    for (const event of sharedEvents) {
      const alertId = await storeAlert(db, m, observationId, event, mode);
      events += await notifySubscribers(db, m.id, event.facet, draftOf(event, alertId),
        event.type === 'CUTOFF_CHANGED' ? cfg => cfg.cutoffCategories.includes(cutoffCategory(String(event.data.key))) : undefined);
    }
    for (const { userId, event } of userEvents) {
      const alertId = await storeAlert(db, m, observationId, event, mode);
      events += (await notifyUser(db, userId, m.id, draftOf(event, alertId))) ? 1 : 0;
    }
  }

  // Health: success clears the failure streak (and starts a new failure episode); a failure counts up.
  if (failed) {
    const count = m.consecutive_failures + 1;
    await db.query(
      "UPDATE gfl_monitors SET last_check_status='FAILED',last_error_code=$2,consecutive_failures=$3,watch_state=$4 WHERE id=$1",
      [m.id, failed, count, state],
    );
    // One deduplicated notice per failure episode, on the third consecutive failure.
    if (count === 3)
      await notifySubscribers(db, m.id, null, {
        type: "WATCH_CHECK_FAILED",
        severity: "warning",
        title: "Theo dõi chưa kiểm tra được",
        body: `Đã ${count} lần kiểm tra liên tiếp không thành công (${failed}). Giá và lịch không bị coi là thay đổi; hệ thống sẽ thử lại ở chu kỳ sau.`,
        dedupeKey: `check-failed:${state.failEpisode ?? 0}`,
        data: { code: failed },
      });
  } else {
    if (m.consecutive_failures > 0) state.failEpisode = (state.failEpisode ?? 0) + 1;
    await db.query(
      "UPDATE gfl_monitors SET last_check_status='OK',last_error_code=NULL,consecutive_failures=0,watch_state=$2 WHERE id=$1",
      [m.id, state],
    );
  }
  return { ran: true, failed, events };
}

/** Plan + collect + apply in one transaction: for sources that call no carrier (TEST/MOCK catalog, tests). */
export async function runWatchChecks(db: PoolClient, m: any, sources: WatchSources, now = Date.now()): Promise<CheckOutcome> {
  const plan = await planWatchChecks(db, m);
  if (!plan) return { ran: false, events: 0 };
  return applyWatchChecks(db, m, await collectEvidence(db, m, plan, sources), now);
}

/**
 * Cut-off reminders are computed from stored deadlines and the clock only: no carrier call, so they
 * run far more often than the check interval. Idempotent per (user, deadline, offset).
 *
 * Eligibility (monitor ACTIVE, deadlines verified, subscriber ACTIVE) is decided on rows this
 * transaction has LOCKED, not on an earlier read: `FOR SHARE` makes any invalidating writer (a check that
 * marks the deadlines unverified, a pause/close/unwatch) wait until the reminder is committed, and a
 * writer that already holds the row makes the reminder skip it. So a reminder is never persisted from
 * eligibility that a committed transaction has already revoked. `SKIP LOCKED` means this job never
 * waits for a lock while holding another: it cannot take part in a deadlock whatever order checks
 * (monitor → subscriptions) and subscription writers (subscription → monitor, via the state trigger)
 * use. A skipped row is simply retried by the next minute's tick (dedupe keeps that idempotent).
 * One short transaction per monitor, no network inside.
 */
export async function sendDeadlineReminders(
  pool: Pool,
  now = Date.now(),
  /** Test seam: runs once the rows are locked, before anything is written. */
  hooks: { afterLock?: (monitorId: string) => Promise<void> } = {},
): Promise<number> {
  const eligible = `state='ACTIVE' AND merged_into IS NULL AND watch_state ? 'deadlines' AND NOT (watch_state ? 'deadlinesUnverified')`;
  // Not while the sailing's cut-offs are unverified (see applyWatchChecks): no reminder may look current.
  const candidates = (await pool.query(`SELECT id FROM gfl_monitors WHERE ${eligible} ORDER BY id`)).rows as Array<{ id: string }>;
  let sent = 0;
  for (const c of candidates)
    sent += await transaction(pool, async (db) => {
      const m = (await db.query(`SELECT id,watch_state FROM gfl_monitors WHERE id=$1 AND ${eligible} FOR SHARE SKIP LOCKED`, [c.id])).rows[0];
      if (!m) return 0; // changed since the read, or being changed right now
      const subs = (
        await db.query("SELECT user_id,settings FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND state='ACTIVE' FOR SHARE SKIP LOCKED", [m.id])
      ).rows;
      await hooks.afterLock?.(m.id);
      const snaps = m.watch_state.deadlines as DeadlineSnap[];
      let n = 0;
      for (const s of subs) {
        const cfg = resolveWatchSettings(s.settings);
        if (!cfg.alerts.deadlines) continue;
        for (const event of approachingDeadlines(snaps.filter(d => cfg.cutoffCategories.includes(cutoffCategory(d.key))), now, cfg.deadlineOffsetsHours))
          if (await notifyUser(db, s.user_id, m.id, draftOf(event, null))) n++;
      }
      return n;
    });
  return sent;
}

/**
 * "The price you watched has run past its own validity" is a clock fact: it needs no carrier call, so it
 * is noticed within a minute of the window ending, also when every refresh since has failed, was partial
 * or was refused (those never refreshed the offer). Once per actual offer and window (the per-user
 * `expiredNoticeFor` and the notification's dedupe key). A refreshed offer carries a new window and is a
 * new offer. This is not a price loss: no price status changes.
 */
export async function sendOfferExpiryNotices(pool: Pool, now = Date.now()): Promise<number> {
  const candidates = (
    await pool.query(
      `SELECT DISTINCT s.monitor_id FROM gfl_watch_subscriptions s JOIN gfl_monitors m ON m.id=s.monitor_id
       WHERE s.state='ACTIVE' AND m.state='ACTIVE' AND m.merged_into IS NULL AND m.data_kind='LIVE'
         AND ((s.watch_state #>> '{price,offer,offerValidTo}') IS NOT NULL OR (s.watch_state #>> '{price,reference,offerValidTo}') IS NOT NULL)
       ORDER BY s.monitor_id`,
    )
  ).rows as Array<{ monitor_id: string }>;
  let sent = 0;
  // Monitor row first, then its subscriptions (the protocol of every other path), and never a wait: a row a
  // check or a subscription writer holds is skipped and retried next minute. The notification insert needs
  // the monitor's key (foreign key), which the share lock already covers.
  for (const { monitor_id } of candidates)
    sent += await transaction(pool, async (db) => {
      const m = (
        await db.query(
          "SELECT id FROM gfl_monitors WHERE id=$1 AND state='ACTIVE' AND merged_into IS NULL AND data_kind='LIVE' FOR SHARE SKIP LOCKED",
          [monitor_id],
        )
      ).rows[0];
      if (!m) return 0;
      const rows = (
        await db.query(
          `SELECT user_id,settings,watch_state FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND state='ACTIVE'
             AND ((watch_state #>> '{price,offer,offerValidTo}') IS NOT NULL OR (watch_state #>> '{price,reference,offerValidTo}') IS NOT NULL)
           ORDER BY user_id FOR UPDATE SKIP LOCKED`,
          [monitor_id],
        )
      ).rows;
      let n = 0;
      for (const row of rows) {
        if (!resolveWatchSettings(row.settings).alerts.price) continue;
        const fresh = evaluateOfferFreshness(row.watch_state.price as PriceState, now);
        if (!fresh.events.length) continue;
        await db.query("UPDATE gfl_watch_subscriptions SET watch_state=$3 WHERE monitor_id=$1 AND user_id=$2", [
          monitor_id,
          row.user_id,
          { ...row.watch_state, price: fresh.state },
        ]);
        for (const event of fresh.events) if (await notifyUser(db, row.user_id, monitor_id, draftOf(event, null))) n++;
      }
      return n;
    });
  return sent;
}

/** Notification for an alert created by the schedule/tracking paths (same fan-out, same idempotency). */
export async function notifyLegacyAlert(db: PoolClient, m: any, alertId: string, result: any): Promise<number> {
  const status = String(result?.status || "ALERT").toUpperCase().replace(/[^A-Z_]/g, "_").slice(0, 50);
  const tracking = result?.kind === "TRACKING";
  const smartRoute = result?.trigger === "NEW_SAILING";
  const evidence = smartRoute && result.match ? formatRouteWatchDiscovery(result.match) : undefined;
  return notifySubscribers(
    db,
    m.id,
    smartRoute ? null : "schedule",
    {
      type: tracking ? "TRACKING_EXCEPTION" : `SCHEDULE_${status}`,
      severity: status === "DELAYED" || tracking ? "warning" : "info",
      title: tracking ? "Ngoại lệ Track & Trace"
        : result?.routeMode === "ALL_NEW" ? "Có chuyến mới trên tuyến"
        : status === "NEW_MATCHING_SCHEDULE" ? "Có lịch phù hợp mới" : "Lịch tàu thay đổi",
      body: (evidence ?? String(result?.summaryVi || "")).slice(0, 600),
      dedupeKey: `alert:${alertId}`,
      alertId,
      ...(smartRoute ? { data: { scheduleId: result.scheduleIds[0], trigger: result.trigger } } : {}),
    },
  );
}
