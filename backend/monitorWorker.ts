import { readRouteWatch } from "./routeWatch.ts";
import { routeSailingKey, routeWatchRuleFromBaseline, routeWatchSummary, type RouteWatchCriteria } from "../shared/routeWatch.ts";
import type { ScheduleOption } from "../shared/types.ts";
import { rebaseDemoRecord } from "./carriers/demoPlannerData.ts";
import "dotenv/config";
import { drainPushOutbox } from './webPush.ts';
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import {
  loadSecretFiles,
  validateEnvironment,
  logEvent,
  safeErrorCode,
} from "./runtime.ts";
import { readiness } from "./diagnostics.ts";
import { openDatabase, transaction } from "./db.ts";
import { refreshRuntimeOverrides } from "./carrierRuntime.ts";
import { dataKind } from "./operations.ts";
import { contentHash } from "./carrierCatalog.ts";
import {
  detectScheduleChange,
  groupByServiceCode,
} from "../shared/scheduleMonitoring.ts";
import {
  isAlertApplicableToRecord,
  getLifecycleStatusMeta,
  doesScheduleMatchRouteRequirement,
} from "../shared/oceanDomain.ts";

import type {
  NormalizedVesselSchedule,
  MonitoringRecord,
} from "../shared/types.ts";
import {
  applyWatchChecks,
  collectEvidence,
  enqueueDueMonitors,
  liveBackgroundEnabled,
  liveSources,
  mockSources,
  notifyLegacyAlert,
  planWatchChecks,
  runWatchChecks,
  schedulerEnabled,
  sendDeadlineReminders,
  sendOfferExpiryNotices,
  type ScheduleEvidence,
  type WatchSources,
} from "./watchEngine.ts";
import { defaultRateService, defaultScheduleService } from "./carriers/carrierServices.ts";

export async function claimJob(pool: Pool, leaseSeconds = 30) {
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 300)
    throw new Error("Invalid lease duration");
  return transaction(pool, async (db) => {
    await db.query(
      "UPDATE gfl_monitor_jobs SET state='FAILED',lease_token=NULL,lease_until=NULL,error=CASE WHEN external_call_at IS NOT NULL THEN 'Lease expired after a carrier call started; not repeated' ELSE 'Maximum attempts exhausted after lease expiry' END,completed_at=clock_timestamp() WHERE state='RUNNING' AND lease_until<clock_timestamp() AND (attempts>=max_attempts OR external_call_at IS NOT NULL)",
    );
    const row = (
      await db.query(
        "SELECT * FROM gfl_monitor_jobs WHERE attempts<max_attempts AND ((state='PENDING' AND available_at<=clock_timestamp()) OR (state='RUNNING' AND lease_until<clock_timestamp())) ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1",
      )
    ).rows[0];
    if (!row) return null;
    return (
      await db.query(
        "UPDATE gfl_monitor_jobs SET state='RUNNING',attempts=attempts+1,lease_token=$1,lease_until=clock_timestamp()+($2*interval '1 second'),error=NULL WHERE id=$3 RETURNING *",
        [randomUUID(), leaseSeconds, row.id],
      )
    ).rows[0];
  });
}
export async function failJob(
  pool: Pool,
  job: { id: string; lease_token: string },
  message: string,
  permanent = false,
) {
  await pool.query(
    "UPDATE gfl_monitor_jobs SET state=CASE WHEN attempts>=max_attempts OR $3 OR external_call_at IS NOT NULL THEN 'FAILED' ELSE 'PENDING' END,available_at=clock_timestamp()+(least(60,power(2,attempts))*interval '1 second'),error=$4,lease_token=NULL,lease_until=NULL,completed_at=CASE WHEN attempts>=max_attempts OR $3 OR external_call_at IS NOT NULL THEN clock_timestamp() ELSE NULL END WHERE id=$1 AND lease_token=$2 AND state='RUNNING' AND lease_until>clock_timestamp()",
    [job.id, job.lease_token, permanent, message.slice(0, 500)],
  );
}
const hash = (v: unknown) =>
  contentHash(
    Array.isArray(v)
      ? [...v].sort((a, b) => contentHash(a).localeCompare(contentHash(b)))
      : v,
  );
/**
 * Stores one monitor observation (idempotent by published-content hash) and its
 * alerts. Shared by the TEST background worker (MOCK) and the explicit manual
 * LIVE schedule check (migration 008 allows LIVE only on LIVE monitors).
 */
export async function recordMonitorObservation(
  db: PoolClient,
  m: any,
  shipment: { status: string } | null,
  vessels: unknown[],
  result: any,
  sourceMode: "MOCK" | "LIVE",
) {
  const routeTarget = m.target_kind === "ROUTE_REQUIREMENT";
  // Legacy workers hashed object insertion order. Reuse semantically equal
  // JSONB evidence so the conversion never duplicates an existing observation.
  const legacyObservation = (
    await db.query(
      `SELECT * FROM gfl_observations WHERE monitor_id=$1 AND baseline_version=$2 AND source_mode=$4
     AND coalesce((SELECT jsonb_agg(value ORDER BY value) FROM jsonb_array_elements(published)),'[]'::jsonb)
       = coalesce((SELECT jsonb_agg(value ORDER BY value) FROM jsonb_array_elements($3::jsonb)),'[]'::jsonb) LIMIT 1`,
      [m.id, m.version, JSON.stringify(vessels), sourceMode],
    )
  ).rows[0];
  const observation =
    legacyObservation ||
    (
      await db.query(
        "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(monitor_id,baseline_version,source_mode,source_hash) DO NOTHING RETURNING *",
        [
          randomUUID(),
          m.id,
          m.version,
          hash(vessels),
          m.baseline,
          JSON.stringify(vessels),
          result,
          sourceMode,
        ],
      )
    ).rows[0] ||
    (
      await db.query(
        // Source-aware: a LIVE check never resolves to a MOCK row with the same content.
        "SELECT * FROM gfl_observations WHERE monitor_id=$1 AND baseline_version=$2 AND source_mode=$3 AND source_hash=$4",
        [m.id, m.version, sourceMode, hash(vessels)],
      )
    ).rows[0];
  const record = {
    lifecycleStatus:
      shipment?.status || (routeTarget ? "SEARCHING" : "WATCHING"),
    activeStatus: m.state,
  } as MonitoringRecord;
  if (
    [
      "DELAYED",
      "EARLIER",
      "SCHEDULE_CHANGED",
      "NEW_MATCHING_SCHEDULE",
    ].includes(result.status) &&
    // Explicit T&T refreshes record safety exceptions even after arrival or
    // while schedule notifications are paused. This never enables worker calls.
    ((result.kind === "TRACKING" && shipment && !getLifecycleStatusMeta(shipment.status).isTerminal) ||
      isAlertApplicableToRecord(
        routeTarget ? "NEW_MATCHING_SCHEDULE" : "ETA_CHANGED",
        record,
      ))
  ) {
    const alertResults = result.routeEvents ?? (routeTarget
      ? result.scheduleIds.map((scheduleId: string) => ({
          ...result,
          scheduleIds: [scheduleId],
          summaryVi: `Lịch mới phù hợp điều kiện tuyến: ${scheduleId}`,
        }))
      : [result]);
    for (const alertResult of alertResults) {
      const existingAlert = (
        await db.query(
          // Alerts are deduplicated per source: a LIVE finding is never folded into a MOCK alert.
          `SELECT a.id FROM gfl_alerts a JOIN gfl_observations o ON o.id=a.observation_id
           WHERE a.monitor_id=$1 AND a.baseline_version=$2 AND a.result=$3::jsonb AND o.source_mode=$4 LIMIT 1`,
          [m.id, m.version, JSON.stringify(alertResult), sourceMode],
        )
      ).rows[0];
      if (!existingAlert) {
        const created = await db.query(
          "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(monitor_id,baseline_version,result_hash) DO NOTHING RETURNING id",
          [
            randomUUID(),
            m.id,
            observation.id,
            m.version,
            // MOCK keeps its historical hash; LIVE is tagged so both can coexist.
            alertResult.routeMode
              ? hash({ trigger: alertResult.trigger, sailingKey: alertResult.sailingKey })
              : sourceMode === "MOCK" ? hash(alertResult) : hash({ sourceMode, result: alertResult }),
            alertResult,
          ],
        );
        if (created.rows[0]) await notifyLegacyAlert(db, m, created.rows[0].id, alertResult);
      }
    }
  }

  await db.query(
    "UPDATE gfl_monitors SET last_checked_at=clock_timestamp() WHERE id=$1",
    [m.id],
  );
  return observation;
}
/** Locks monitor then job (the API's order) and checks the job is still ours and still valid; null = nothing to do. */
async function lockJob(db: PoolClient, job: { id: string; lease_token: string }) {
    const candidate = (
      await db.query(
        "SELECT monitor_id FROM gfl_monitor_jobs WHERE id=$1 AND lease_token=$2 AND state='RUNNING'",
        [job.id, job.lease_token],
      )
    ).rows[0];
    if (!candidate) return null;
    // Match API lock order (monitor -> job) so duplicate enqueue cannot deadlock a finishing worker.
    const m = (
      await db.query("SELECT * FROM gfl_monitors WHERE id=$1 FOR UPDATE", [
        candidate.monitor_id,
      ])
    ).rows[0];
    const owned = (
      await db.query(
        "SELECT * FROM gfl_monitor_jobs WHERE id=$1 AND lease_token=$2 AND state='RUNNING' AND lease_until>clock_timestamp() FOR UPDATE",
        [job.id, job.lease_token],
      )
    ).rows[0];
    if (!owned) return null;
    const shipment = m.shipment_id
      ? (
          await db.query("SELECT * FROM gfl_shipments WHERE id=$1 FOR SHARE", [
            m.shipment_id,
          ])
        ).rows[0]
      : null;
    if (m.rfq_id) {
      const rfq = (
        await db.query("SELECT extracted FROM gfl_rfqs WHERE id=$1 FOR SHARE", [
          m.rfq_id,
        ])
      ).rows[0];
      if (
        !rfq ||
        rfq.extracted.originLocode !== m.baseline.polCode ||
        rfq.extracted.destinationLocode !== m.baseline.podCode
      ) {
        await db.query(
          "UPDATE gfl_monitor_jobs SET state='CANCELLED',error='Yêu cầu đã đổi tuyến; cần cập nhật mốc theo dõi.',completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE id=$1",
          [owned.id],
        );
        return null;
      }
    }
    // Background LIVE reads are opt-in (MONITOR_LIVE_ENABLED); everything the worker does is read-only.
    if (m.data_kind !== "TEST" && !liveBackgroundEnabled())
      throw new Error("BACKGROUND_LIVE_PROHIBITED");
    if (
      m.state !== "ACTIVE" ||
      m.version !== owned.baseline_version ||
      (shipment && getLifecycleStatusMeta(shipment.status).isTerminal)
    ) {
      await db.query(
        "UPDATE gfl_monitor_jobs SET state='CANCELLED',completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE id=$1",
        [owned.id],
      );
      return null;
    }
    return { m, owned, shipment };
}
const finishJob = async (db: PoolClient, owned: { id: string }, job: { lease_token: string }) => {
  const completed = await db.query(
    "UPDATE gfl_monitor_jobs SET state='SUCCEEDED',completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()",
    [owned.id, job.lease_token],
  );
  if (!completed.rowCount) throw new Error("LEASE_LOST");
};
async function compareSmartRoute(db: PoolClient, m: any, schedules?: ScheduleOption[]) {
  const criteria: RouteWatchCriteria = { ...m.baseline, rule: routeWatchRuleFromBaseline(m.baseline) };
  const timeline = m.baseline.smartInitial?.timeline ?? Date.now();
  const { known, matching, unknown } = await readRouteWatch(db, criteria, timeline, schedules);
  const previous = m.watch_state?.smartRoute?.version === m.version ? m.watch_state.smartRoute : m.baseline.smartInitial;
  const seen = new Set<string>(previous?.known ?? known);
  const pending = new Set<string>(previous?.pending ?? []);
  const isDiscovery = (key: string) => !seen.has(key) || pending.has(key);
  const summary = routeWatchSummary(criteria.rule);
  const routeEvents = matching.flatMap((match) => {
    const s = match.schedule;
    const key = routeSailingKey(s);
    if (!isDiscovery(key)) return [];
    return [{
      recordId: m.id,
      status: "NEW_MATCHING_SCHEDULE",
      tone: "info",
      scheduleIds: [s.id],
      sailingKey: key,
      trigger: "NEW_SAILING",
      routeMode: criteria.rule.mode,
      match,
      summaryVi: `${s.vesselName || s.carrierName} ${s.voyageNumber || ""} · ${s.etd} · ${summary}`,
    }];
  });
  const visible = new Set(known);
  const smartRoute = {
    version: m.version,
    unknownCount: unknown.length,
    known: [...new Set([...seen, ...known])],
    // A disappeared pending sailing can still complete its initial evaluation on return.
    pending: [...pending].filter((key) => !visible.has(key)).concat(unknown.filter(isDiscovery)),
    matches: matching,
  };
  await recordMonitorObservation(db, m, null, matching.map(({ schedule }) => schedule), {
    recordId: m.id, tone: routeEvents.length ? "info" : "success",
    status: routeEvents.length ? "NEW_MATCHING_SCHEDULE" : "UNCHANGED",
    summaryVi: `${matching.length} chuyến phù hợp.`,
    routeEvents,
  }, "MOCK");
  await db.query(
    "UPDATE gfl_monitors SET watch_state=watch_state || $2::jsonb,last_check_status='OK',last_error_code=NULL,consecutive_failures=0 WHERE id=$1",
    [m.id, JSON.stringify({ smartRoute })],
  );
}

/** Saved-schedule comparison on TEST data (MOCK publications, a local read). */
async function compareStored(db: PoolClient, m: any, shipment: any, published?: NormalizedVesselSchedule[]) {
  if (m.data_kind !== "TEST") return;
    const routeTarget = m.target_kind === "ROUTE_REQUIREMENT";
    if (routeTarget && m.baseline.rule)
      return compareSmartRoute(db, m, published as unknown as ScheduleOption[]);
    const table = routeTarget ? "schedule_snapshots" : "vessel_publications";
    const databasePublication = (
      await db.query(
        `SELECT DISTINCT ON(provider,original_id) payload FROM gfl_${table} WHERE data_kind=$1 AND source_mode='MOCK' AND variant='current' ORDER BY provider,original_id,imported_at DESC,id`,
        [m.data_kind],
      )
    ).rows.map((r) => r.payload);
    // A baseline from a demo record on today's timeline compares with the same timeline.
    const demoShift = m.baseline?.demoShiftDays;
    const vessels = (published || databasePublication).map((v: any) =>
      demoShift && !published ? rebaseDemoRecord(v, demoShift) : v,
    );
    const item = { ...m.baseline, recordId: m.id };
    let result: any;
    if (routeTarget) {
      const last = (
        await db.query(
          "SELECT published FROM gfl_observations WHERE monitor_id=$1 AND baseline_version=$2 ORDER BY created_at DESC,id DESC LIMIT 1",
          [m.id, m.version],
        )
      ).rows[0];
      const previous = last?.published ?? m.baseline.initialSchedules;
      if (!Array.isArray(previous) || !vessels.length)
        result = {
          recordId: m.id,
          status: "CHECK_REQUIRED",
          tone: "warning",
          summaryVi: "Chưa có đủ phiên bản lịch PostgreSQL để đối chiếu tuyến.",
        };
      else {
        const match = (s: any) =>
          doesScheduleMatchRouteRequirement(s, {
            ...m.baseline,
            type: "ROUTE_REQUIREMENT",
          } as MonitoringRecord);
        const before = new Set(
          previous.filter(match).map((s: any) => `${s.carrierCode}:${s.id}`),
        );
        const found = vessels
          .filter(match)
          .filter((s: any) => !before.has(`${s.carrierCode}:${s.id}`));
        result = {
          recordId: m.id,
          status: found.length ? "NEW_MATCHING_SCHEDULE" : "UNCHANGED",
          tone: found.length ? "info" : "success",
          summaryVi: found.length
            ? `${found.length} lịch mới phù hợp điều kiện tuyến đã lưu.`
            : "Không có lịch mới phù hợp.",
          scheduleIds: found.map((s: any) => s.id),
        };
      }
    } else {
      const { unsupported } = groupByServiceCode([item]);
      // Local TEST publications need no carrier network capability. Isolate the
      // carrier/service before comparing; names/IMOs alone are not source identity.
      const publications = vessels.filter(
        (v: any) =>
          v.sourceMode === "MOCK" &&
          v.carrierCode === item.carrierCode &&
          (v.carrierServiceCode || "").toUpperCase() ===
            (item.carrierServiceCode || "").toUpperCase(),
      );
      result =
        unsupported.length && !publications.length
          ? {
              recordId: m.id,
              status: "CHECK_REQUIRED",
              tone: "warning",
              summaryVi: unsupported[0].reasonVi,
            }
          : detectScheduleChange(item, publications);
    }
    await recordMonitorObservation(db, m, shipment, vessels, result, "MOCK");
}
/** LIVE: the carrier's vessel schedules compared with the saved itinerary, stored as LIVE evidence. */
async function recordLiveSchedule(db: PoolClient, m: any, shipment: any, schedule?: ScheduleEvidence) {
  if (!schedule?.complete || !schedule.vessels?.length) return;
  const item = { ...m.baseline, recordId: m.id };
  await recordMonitorObservation(db, m, shipment, schedule.vessels, detectScheduleChange(item, schedule.vessels), "LIVE");
}
const heartbeatSeconds = (job: { lease_until?: Date | string }) =>
  Math.min(300, Math.max(1, Math.ceil((Date.parse(String(job.lease_until)) - Date.now()) / 1000) || 30));

/**
 * One job. Checks that call no carrier (TEST/MOCK catalog) run in a single short transaction.
 * Checks that DO call a carrier (LIVE) run in three phases so no row lock or transaction is held
 * across the network and a slow answer can neither lose its result nor be repeated:
 *   1. short transaction: validate, mark the carrier call as started (this job is never re-run),
 *   2. the call itself, with a lease heartbeat so another worker cannot reclaim the job,
 *   3. short transaction: re-validate (lease, monitor version/state) and store results.
 * A dropped phase 3 (lease lost, monitor changed) discards the answer; it is never fetched again.
 */
export async function processJob(
  pool: Pool,
  job: { id: string; lease_token: string; lease_until?: Date | string },
  published?: NormalizedVesselSchedule[],
  /** Carrier/catalog side of the checks; tests inject stubs, LIVE uses the shared Prices/Schedules services. */
  watchSources?: WatchSources,
) {
  const pick = (m: any): WatchSources =>
    watchSources ?? (m.data_kind === "LIVE" ? liveSources({ rates: defaultRateService, schedules: defaultScheduleService }) : mockSources);
  const first = await transaction(pool, async (db) => {
    const ctx = await lockJob(db, job);
    if (!ctx) return null;
    const sources = pick(ctx.m);
    if (!sources.external) {
      await compareStored(db, ctx.m, ctx.shipment, published);
      await runWatchChecks(db, ctx.m, sources);
      await finishJob(db, ctx.owned, job);
      return { done: true as const };
    }
    const plan = await planWatchChecks(db, ctx.m);
    if (!plan) {
      await compareStored(db, ctx.m, ctx.shipment, published);
      await finishJob(db, ctx.owned, job);
      return { done: true as const };
    }
    // Facets that can never be answered (unsupported carrier, no routing identity) are limitations, decided
    // without the network: a job with nothing to ask finishes here and is not marked as a carrier call.
    const pre = sources.preflight?.(ctx.m, plan) ?? {};
    if ((!plan.schedule || pre.schedule) && (!plan.price || pre.price)) {
      await compareStored(db, ctx.m, ctx.shipment, published);
      await applyWatchChecks(db, ctx.m, await collectEvidence(db, ctx.m, plan, sources));
      await finishJob(db, ctx.owned, job);
      return { done: true as const };
    }
    await db.query("UPDATE gfl_monitor_jobs SET external_call_at=clock_timestamp() WHERE id=$1", [ctx.owned.id]);
    return { done: false as const, m: ctx.m, plan, sources };
  });
  if (!first) return false;
  if (first.done) return true;
  const lease = heartbeatSeconds(job);
  const beat = setInterval(
    () =>
      void pool
        .query(
          "UPDATE gfl_monitor_jobs SET lease_until=clock_timestamp()+($3*interval '1 second') WHERE id=$1 AND lease_token=$2 AND state='RUNNING'",
          [job.id, job.lease_token, lease],
        )
        .catch(() => {}),
    Math.max(200, (lease * 1000) / 3),
  );
  let evidence;
  try {
    evidence = await collectEvidence(pool, first.m, first.plan, first.sources);
  } finally {
    clearInterval(beat);
  }
  return transaction(pool, async (db) => {
    const ctx = await lockJob(db, job);
    if (!ctx) return false; // lease lost / cancelled / monitor changed: the answer is discarded, never re-fetched
    await compareStored(db, ctx.m, ctx.shipment, published);
    if (ctx.m.data_kind === "LIVE") await recordLiveSchedule(db, ctx.m, ctx.shipment, evidence.schedule);
    await applyWatchChecks(db, ctx.m, evidence);
    await finishJob(db, ctx.owned, job);
    return true;
  });
}
export async function runOnce(pool: Pool) {
  const job = await claimJob(pool);
  if (!job) return false;
  try {
    if (await processJob(pool, job))
      logEvent("worker.job_succeeded", {
        component: "worker",
        jobId: job.id,
        attempt: job.attempts,
      });
  } catch (e) {
    const code = safeErrorCode(e);
    const message = ["LEASE_LOST", "BACKGROUND_LIVE_PROHIBITED"].includes(code)
      ? code
      : "MONITORING_ERROR";
    logEvent("worker.job_failed", {
      component: "worker",
      jobId: job.id,
      attempt: job.attempts,
      code: message,
    });
    await failJob(pool, job, message, message === "BACKGROUND_LIVE_PROHIBITED");
  }
  return true;
}
async function main() {
  loadSecretFiles();
  const { shutdownMs } = validateEnvironment("worker");
  const pool = openDatabase(),
    workerId = randomUUID();
  let stopping = false,
    deadline: ReturnType<typeof setTimeout> | undefined;
  const heartbeat = () =>
    pool.query(
      "INSERT INTO gfl_worker_heartbeats(worker_id,state) VALUES($1,'RUNNING') ON CONFLICT(worker_id) DO UPDATE SET last_seen_at=clock_timestamp(),state='RUNNING'",
      [workerId],
    );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      stopping = true;
      logEvent("runtime.stopping", { component: "worker", signal });
      deadline ||= setTimeout(() => {
        logEvent("runtime.forced_shutdown", { component: "worker" });
        process.exit(1);
      }, shutdownMs);
    });
  try {
    await readiness(pool);
    await heartbeat();
    logEvent("worker.ready", { component: "worker" });
    await pool.query(
      "DELETE FROM gfl_worker_heartbeats WHERE last_seen_at<clock_timestamp()-interval '7 days'",
    );
    let lastTick = 0;
    while (!stopping) {
      try {
        await heartbeat();
        // Admin runtime settings (background LIVE switch, modes, stored credentials) apply without a restart.
        await refreshRuntimeOverrides(pool, dataKind(), 30_000);
        // Due monitors and cut-off reminders (clock only) are looked at once a minute.
        if (schedulerEnabled() && Date.now() - lastTick >= 60_000) {
          lastTick = Date.now();
          const queued = await enqueueDueMonitors(pool);
          const reminders = (await sendDeadlineReminders(pool)) + (await sendOfferExpiryNotices(pool));
          if (queued || reminders) logEvent("worker.scheduled", { component: "worker", queued, reminders });
        }
        const pushed = await drainPushOutbox(pool);
        if (!(await runOnce(pool)) && !pushed && !process.argv.includes("--once"))
          await pause(1000);
      } catch (error) {
        logEvent("database.error", {
          component: "worker",
          code: safeErrorCode(error),
          setting: (error as { setting?: string })?.setting,
        });
        if (process.argv.includes("--once")) throw error;
        await pause(2000);
      }
      if (process.argv.includes("--once")) break;
    }
    await pool.query(
      "UPDATE gfl_worker_heartbeats SET state='STOPPED',last_seen_at=clock_timestamp() WHERE worker_id=$1",
      [workerId],
    );
  } finally {
    await pool.end();
    if (deadline) clearTimeout(deadline);
    logEvent("worker.stopped", { component: "worker" });
  }
}
if (process.argv[1]?.endsWith("/monitorWorker.ts"))
  main().catch((error) => {
    logEvent("runtime.failed", {
      component: "worker",
      code: safeErrorCode(error),
      setting: (error as { setting?: string })?.setting,
    });
    process.exitCode = 1;
  });
