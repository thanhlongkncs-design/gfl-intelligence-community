import { routeWatchRule } from "../shared/routeWatch.ts";
import { initialRouteWatch } from "./routeWatch.ts";
import express from "express";
import { visibilitySql } from './recordVisibility.ts';
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.ts";
import { ApiError, dataKind } from "./operations.ts";
import { doesScheduleMatchRouteRequirement } from "../shared/oceanDomain.ts";
import { CUTOFF_CATEGORY_BY_CODE } from "../shared/carrierCore.ts";
import { PostgresCarrierCatalog, contentHash } from "./carrierCatalog.ts";
import { distinctRoute } from "./operationsSchema.ts";
import {
  baselineInput,
  baselineOf,
  enqueueMonitor,
  routeCriteria,
  routeCriteriaFields,
  text,
} from "./shipping.ts";
import type { DemoFreightRateOffer, ScheduleOption } from "../shared/types.ts";
import {
  mergeWatchSettings,
  monitorIntervalMinutes,
  normalizeConstraints,
  normalizePriceRequest,
  validateWatchSettings,
  CUTOFF_CATEGORIES,
  type WatchConstraints,
  type WatchSettingsPatch,
} from "../shared/watchSettings.ts";
import { priceStateFromBaseline, snapshotOffer, type PriceBaseline } from "../shared/watchEvaluators.ts";
import { liveBackgroundEnabled, schedulerEnabled } from './watchEngine.ts';

/**
 * Watching = one shared monitor per target (identity_key, migration 013) plus one
 * subscription per user. The subscription owns the user's state and settings; every
 * read or write of a monitor, its history and its alerts goes through the caller's own
 * subscription, so users never see or change one another's watches.
 */
// Read-time projection only: shared evidence/state is never changed by a personal preference.
// Both JSON literals are server constants, escaped as SQL literals (never request input).
export const PERSONAL_ALERT = `(coalesce(a.result->>'status','') NOT IN ('CUTOFF_CHANGED','CUTOFF_APPROACHING') OR
  (CASE WHEN jsonb_typeof(w.settings->'cutoffCategories')='array' THEN w.settings->'cutoffCategories'
    WHEN w.settings #>> '{alerts,deadlines}'='false' THEN '[]'::jsonb
    ELSE '${JSON.stringify(CUTOFF_CATEGORIES)}'::jsonb END) ?
  coalesce('${JSON.stringify(CUTOFF_CATEGORY_BY_CODE).replace(/'/g, "''")}'::jsonb ->>
    upper(btrim(coalesce(a.result #>> '{data,key}',''))), 'OTHER'))`;
const OPEN_ALERT =
  `EXISTS(SELECT 1 FROM gfl_alerts a WHERE a.monitor_id=m.id AND a.baseline_version=m.version AND a.state='OPEN' AND ${PERSONAL_ALERT})`;
const SELECT = `SELECT m.*,w.state sub_state,w.settings sub_settings,w.updated_at sub_updated_at,w.watch_state->'price' price_state,
  (SELECT jsonb_agg(x.settings) FROM gfl_watch_subscriptions x WHERE x.monitor_id=m.id AND x.state='ACTIVE') active_settings,
  (SELECT count(*)::int FROM gfl_watch_subscriptions x WHERE x.monitor_id=m.id AND x.state<>'CLOSED') subscriber_count,
  (SELECT count(*)::int FROM gfl_watch_subscriptions x WHERE x.monitor_id=m.id AND x.user_id<>w.user_id) other_subscriber_count,
  ${OPEN_ALERT} has_open_alert,
  coalesce(m.created_by = w.user_id, false) is_creator,
  (w.state='CLOSED' AND ${visibilitySql('WATCH','m.id','w.user_id','m.data_kind','hidden')}) hidden,
  s.reference shipment_reference,s.status shipment_status,c.name customer_name,
  coalesce(sc.payload,m.legacy_snapshot->'schedule',(SELECT x FROM gfl_searches z, jsonb_array_elements(z.schedules) x WHERE z.id=m.source_search_id AND x->>'id'=m.baseline->>'scheduleId' LIMIT 1)) schedule
 FROM gfl_monitors m JOIN gfl_watch_subscriptions w ON w.monitor_id=m.id AND w.user_id=$1
 LEFT JOIN gfl_shipments s ON s.id=m.shipment_id
 LEFT JOIN gfl_customers c ON c.id=coalesce(m.customer_id,s.customer_id)
 LEFT JOIN gfl_schedule_snapshots sc ON sc.id=m.source_schedule_id`;

/** `state` is the caller's subscription state; `monitor_state` is the shared one. */
const dto = (r: any) => {
  const { sub_state, sub_settings, sub_updated_at, active_settings, ...rest } = r;
  return {
    ...rest,
    monitor_state: rest.state,
    state: sub_state,
    settings: sub_settings,
    monitoring: { dataKind: r.data_kind, liveEnabled: liveBackgroundEnabled(), schedulerEnabled: schedulerEnabled(),
      subscriptionActive: sub_state === 'ACTIVE',
      active: r.state === 'ACTIVE' && Boolean(active_settings?.length),
      sharedIntervalMinutes: monitorIntervalMinutes((active_settings || []).map((settings: unknown) => ({ settings }))) },
    subscription_updated_at: sub_updated_at,
  };
};
async function ownMonitor(db: Pool | PoolClient, userId: string, id: string) {
  const row = (
    await db.query(
      `${SELECT} WHERE m.id=$2 AND m.data_kind=$3 AND m.merged_into IS NULL`,
      [userId, id, dataKind()],
    )
  ).rows[0];
  if (!row) throw new ApiError(404, "Không tìm thấy mục theo dõi.");
  return dto(row);
}
/**
 * LOCK PROTOCOL — a monitor's row is locked BEFORE any of its subscription rows, in every transaction.
 * Checks (lockJob → planWatchChecks), the scheduler, the reminders and the notification jobs already work
 * in that order, and the state trigger (subscription → monitor) and the next_check_at update would
 * otherwise invert it (PostgreSQL then aborts one side with 40P01). Every subscription writer therefore
 * calls this first. Several monitors are locked in id order so two writers over the same set cannot cross.
 * `FOR NO KEY UPDATE` (what the trigger's UPDATE takes anyway) keeps foreign-key inserts (notifications,
 * jobs) compatible. With `userId`, only monitors that user subscribes to are locked.
 * Re-locking a row this transaction already holds is free.
 */
export async function lockMonitors(db: PoolClient, ids: string[], userId?: string) {
  if (!ids.length) return;
  await db.query(
    `SELECT m.id FROM gfl_monitors m WHERE m.id=ANY($1::uuid[])
       ${userId ? "AND EXISTS(SELECT 1 FROM gfl_watch_subscriptions w WHERE w.monitor_id=m.id AND w.user_id=$2)" : ""}
     ORDER BY m.id FOR NO KEY UPDATE OF m`,
    userId ? [ids, userId] : [ids],
  );
}
const subscribe = async (db: PoolClient, monitorId: string, userId: string) => {
  await lockMonitors(db, [monitorId]);
  return db.query(
    `INSERT INTO gfl_watch_subscriptions(monitor_id,user_id,state) VALUES($1,$2,'ACTIVE')
     ON CONFLICT(monitor_id,user_id) DO UPDATE SET state='ACTIVE',closed_at=NULL,updated_at=now()
     WHERE gfl_watch_subscriptions.state<>'ACTIVE'`,
    [monitorId, userId],
  );
};
/** Identity = target + context (request/customer; private to the owner when neither) — see migration 013. */
/** The user's own settings and price reference for a watch (never shared with other watchers). */
async function applySubscriptionExtras(
  db: PoolClient,
  monitorId: string,
  userId: string,
  extras: { settings?: WatchSettingsPatch; price?: PriceBaseline | null; constraints?: WatchConstraints | null },
) {
  await lockMonitors(db, [monitorId]); // before the subscription row (it also updates the monitor's next_check_at)
  const row = (
    await db.query("SELECT settings,watch_state FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND user_id=$2 FOR UPDATE", [monitorId, userId])
  ).rows[0];
  if (!row) return;
  const settings = extras.settings ? mergeWatchSettings(row.settings, extras.settings) : row.settings;
  // The user's price reference and Planner conditions are INITIALIZED, never overwritten: saving an
  // existing watch again (from an older or different search) must not reset what the engine has since
  // learned or what the user chose. Only a subscription without them takes the first values.
  const watchState = { ...row.watch_state };
  if (extras.price && watchState.price === undefined) watchState.price = priceStateFromBaseline(extras.price);
  if (extras.constraints && watchState.constraints === undefined) watchState.constraints = extras.constraints;
  await db.query("UPDATE gfl_watch_subscriptions SET settings=$3,watch_state=$4,updated_at=now() WHERE monitor_id=$1 AND user_id=$2", [
    monitorId,
    userId,
    settings,
    watchState,
  ]);
  // A watch someone just (re)started is checked soon, never later than it already was.
  await db.query("UPDATE gfl_monitors SET next_check_at=least(next_check_at,now()) WHERE id=$1", [monitorId]);
}
/**
 * Pauses/resumes a watch and/or patches its settings (staff form or a confirmed GFL AI card).
 * Reused by both; a missing subscription is a 404 either way.
 */
export async function patchWatchSubscription(
  db: PoolClient,
  monitorId: string,
  userId: string,
  input: { state?: "ACTIVE" | "PAUSED" | "CLOSED"; settings?: unknown },
): Promise<void> {
  const settingsPatch = input.settings === undefined ? undefined : validateWatchSettings(input.settings);
  if (settingsPatch && !settingsPatch.ok) throw new ApiError(422, settingsPatch.error);
  await lockMonitors(db, [monitorId], userId);
  const sub = (
    await db.query(
      `SELECT w.state FROM gfl_watch_subscriptions w JOIN gfl_monitors m ON m.id=w.monitor_id
       WHERE w.monitor_id=$1 AND w.user_id=$2 AND m.data_kind=$3 AND m.merged_into IS NULL FOR UPDATE OF w`,
      [monitorId, userId, dataKind()],
    )
  ).rows[0];
  if (!sub) throw new ApiError(404, "Không tìm thấy mục theo dõi.");
  if (settingsPatch?.ok) await applySubscriptionExtras(db, monitorId, userId, { settings: settingsPatch.value });
  if (input.state && sub.state !== input.state)
    await db.query(
      "UPDATE gfl_watch_subscriptions SET state=$3,updated_at=now(),closed_at=CASE WHEN $3='CLOSED' THEN now() ELSE NULL END WHERE monitor_id=$1 AND user_id=$2",
      [monitorId, userId, input.state],
    );
}
/** What the watched option cost in the search the user is watching from (their own reference). */
function baselinePriceFromSearch(search: any, scheduleId: string, request: { equipmentType: string; productType: string }): PriceBaseline {
  // When the carrier answered (the search), not when the user clicked save.
  const observedAt = new Date(search.created_at ?? Date.now()).toISOString();
  for (const offer of (search.offers || []) as DemoFreightRateOffer[]) {
    if (offer.scheduleId !== scheduleId || offer.productType !== request.productType) continue;
    const snapshot = snapshotOffer(offer, request.equipmentType, observedAt);
    if (snapshot) return { state: "AVAILABLE", snapshot };
  }
  return { state: "NO_PRICE", reason: "Chưa có giá cho phương án này trong lần tìm" };
}
const identityOf = async (
  db: PoolClient,
  monitorId: string,
  kind: string,
  context: { shipmentId?: string | null; rfqId?: string | null; customerId?: string | null; ownerId?: string | null },
  baseline: unknown,
  fixture: string | null = null,
): Promise<string> =>
  (
    await db.query("SELECT gfl_monitor_key($1,$2,$3,$4,$5,$6,$7,$8) identity", [
      monitorId,
      kind,
      context.shipmentId ?? null,
      context.rfqId ?? null,
      context.customerId ?? null,
      context.ownerId ?? null,
      baseline,
      fixture,
    ])
  ).rows[0].identity;

const listQuery = z
  .object({
    view: z.enum(["active", "history"]).default("active"),
    visibility: z.enum(['visible','hidden']).default('visible'),
    q: text(100).default(""),
    filter: z.enum(["all", "attention", "paused"]).default("all"),
    kind: z.enum(["SHIPMENT", "ITINERARY", "ROUTE_REQUIREMENT"]).optional(),
    customer: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
  })
  .strict();
const bulkInput = z
  .object({
    ids: z.array(z.uuid()).min(1).max(100),
    action: z.enum(["PAUSE", "RESUME", "UNWATCH"]),
  })
  .strict();
const BULK: Record<string, { to: string; from: string[] }> = {
  PAUSE: { to: "PAUSED", from: ["ACTIVE"] },
  RESUME: { to: "ACTIVE", from: ["PAUSED", "CLOSED"] },
  UNWATCH: { to: "CLOSED", from: ["ACTIVE", "PAUSED"] },
};

/** Body of a watch request (manual "Theo dõi" and confirmed AI proposals share it). */
export const watchInput = z
        .object({
          rfqId: z.uuid().optional(),
          customerId: z.uuid().optional(),
          shipmentId: z.uuid().optional(),
          targetKind: z
            .enum(["ITINERARY", "ROUTE_REQUIREMENT"])
            .default("ITINERARY"),
          criteria: routeCriteria.optional(),
          searchId: z.uuid().optional(),
          scheduleId: text(200).optional(),
          baseline: baselineInput.optional(),
          /** Price request of an option watch (equipment, cargo, DG, product). */
          request: z.record(z.string(), z.unknown()).optional(),
          /** The caller's own settings (interval, alert kinds, thresholds). */
          settings: z.unknown().optional(),
          /** The Planner conditions the user chose (dates, latest arrival, transshipments): decide alternatives. */
          constraints: z.record(z.string(), z.unknown()).optional(),
        })
        .strict();
export type WatchInput = z.infer<typeof watchInput>;

/**
 * Creates (or re-activates) a watch for `userId` inside the caller's transaction. Idempotent:
 * the same target returns the existing shared monitor; only this user's subscription changes.
 * Baselines from a saved search are read on the server, never taken from the caller.
 */
export async function saveWatch(db: PoolClient, userId: string, raw: unknown): Promise<{ monitorId: string; created: boolean }> {
  const input = watchInput.parse(raw);

  const settingsPatch = input.settings === undefined ? undefined : validateWatchSettings(input.settings);
  if (settingsPatch && !settingsPatch.ok) throw new ApiError(422, settingsPatch.error);
  const constraints = input.constraints === undefined ? null : normalizeConstraints(input.constraints);
  if (input.constraints !== undefined && !constraints) throw new ApiError(422, "Điều kiện Planner không hợp lệ.");
  const rawRequest = input.request ?? input.baseline?.request;
  const priceRequest = rawRequest === undefined ? undefined : normalizePriceRequest(rawRequest);
  if (rawRequest !== undefined && (!priceRequest || input.targetKind !== "ITINERARY" || input.shipmentId))
    throw new ApiError(422, "Yêu cầu giá không hợp lệ (cần loại container và số lượng 1–20).");
  if (input.shipmentId) {
    if (Object.keys(input).length > 2 || input.targetKind !== "ITINERARY")
      throw new ApiError(422, "Theo dõi lô hàng chỉ cần mã lô hàng.");
    const shipment = (
      await db.query(
        "SELECT * FROM gfl_shipments WHERE id=$1 AND data_kind=$2 FOR SHARE",
        [input.shipmentId, dataKind()],
      )
    ).rows[0];
    if (!shipment) throw new ApiError(404, "Không tìm thấy lô hàng.");
    const baseline = {
      carrierCode: "",
      vesselName: "",
      polCode: shipment.pol_code,
      podCode: shipment.pod_code,
    };
    const inserted = (
      await db.query(
        `INSERT INTO gfl_monitors(id,shipment_id,baseline,data_kind,source,created_by,target_kind,customer_id)
         VALUES($1,$2,$3,$4,'STAFF_INPUT',$5,'SHIPMENT',$6) ON CONFLICT(data_kind,identity_key) DO NOTHING RETURNING id`,
        [randomUUID(), shipment.id, baseline, dataKind(), userId, shipment.customer_id],
      )
    ).rows[0];
    const monitor =
      inserted ||
      (
        await db.query(
          "SELECT id FROM gfl_monitors WHERE data_kind=$1 AND identity_key=$2",
          [dataKind(), `S|${shipment.id}`],
        )
      ).rows[0];
    await subscribe(db, monitor.id, userId);
    if (settingsPatch?.ok) await applySubscriptionExtras(db, monitor.id, userId, { settings: settingsPatch.value });
    return { monitorId: monitor.id as string, created: !!inserted };
  }
  let baseline: any = input.baseline,
    basePrice: PriceBaseline | null = null,
    source = "STAFF_INPUT";
  let rfq: any,
    sourceCustomerId: string | null = null,
    sourceRfqId: string | null = null,
    sourceScheduleId: string | null = null;
  if (input.rfqId) {
    rfq = (
      await db.query(
        "SELECT * FROM gfl_rfqs WHERE id=$1 AND data_kind=$2 FOR SHARE",
        [input.rfqId, dataKind()],
      )
    ).rows[0];
    if (!rfq) throw new ApiError(422, "Yêu cầu không hợp lệ.");
  }
  if (input.customerId && rfq && input.customerId !== rfq.customer_id)
    throw new ApiError(422, "Khách hàng không khớp yêu cầu.");
  if (input.targetKind === "ROUTE_REQUIREMENT") {
    if (!input.criteria || input.searchId || input.baseline)
      throw new ApiError(422, "Điều kiện tuyến không hợp lệ.");
    if (input.criteria.rule) {
      baseline = { ...input.criteria, smartInitial: await initialRouteWatch(db, dataKind(), { ...input.criteria, rule: input.criteria.rule }) };
    } else {
      const initial = (
        await db.query(
          "SELECT DISTINCT ON(provider,original_id) payload FROM gfl_schedule_snapshots WHERE data_kind=$1 AND source_mode='MOCK' AND variant='current' ORDER BY provider,original_id,imported_at DESC,id",
          [dataKind()],
        )
      ).rows.map((r) => r.payload);
      baseline = {
        ...input.criteria,
        initialSchedules: initial.filter((s) =>
          doesScheduleMatchRouteRequirement(s, input.criteria as any),
        ),
      };
    }
  }
  if (input.searchId) {
    const search = (
      await db.query(
        "SELECT * FROM gfl_searches WHERE id=$1 AND data_kind=$2",
        [input.searchId, dataKind()],
      )
    ).rows[0];
    const schedule = search?.schedules.find(
      (s: ScheduleOption) => s.id === input.scheduleId,
    );
    if (
      !schedule ||
      (rfq &&
        (search.rfq_id !== rfq.id || search.rfq_version !== rfq.version))
    )
      throw new ApiError(422, "Nguồn lịch không khớp yêu cầu.");
    sourceCustomerId = search.rfq_snapshot?.customer_id || null;
    sourceRfqId = search.rfq_id || null;
    if (
      input.customerId &&
      sourceCustomerId &&
      input.customerId !== sourceCustomerId
    )
      throw new ApiError(422, "Khách hàng không khớp nguồn lịch.");
    sourceScheduleId =
      (
        await db.query(
          "SELECT id FROM gfl_schedule_snapshots WHERE data_kind=$1 AND payload=$2::jsonb ORDER BY imported_at DESC LIMIT 1",
          [dataKind(), JSON.stringify(schedule)],
        )
      ).rows[0]?.id || null;
    baseline = baselineOf(schedule);
    source = "SAVED_EVIDENCE";
    if (priceRequest) basePrice = baselinePriceFromSearch(search, schedule.id, priceRequest);
  }
  if (priceRequest && baseline) baseline = { ...baseline, request: priceRequest };
  if (!baseline)
    throw new ApiError(422, "Cần mốc theo dõi hoặc lịch đã lưu.");
  if (
    rfq &&
    (baseline.polCode !== rfq.extracted.originLocode ||
      baseline.podCode !== rfq.extracted.destinationLocode)
  )
    throw new ApiError(422, "Tuyến không khớp yêu cầu.");
  const monitorRfq = input.rfqId || sourceRfqId || null;
  const monitorCustomer =
    rfq?.customer_id || sourceCustomerId || input.customerId || null;
  const newId = randomUUID();
  const identity = await identityOf(
    db,
    newId,
    input.targetKind,
    { rfqId: monitorRfq, customerId: monitorCustomer, ownerId: userId },
    baseline,
  );
  const inserted = (
    await db.query(
      `INSERT INTO gfl_monitors(id,rfq_id,baseline,data_kind,source,created_by,target_kind,customer_id,source_search_id,source_schedule_id,identity_key)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(data_kind,identity_key) DO NOTHING RETURNING id`,
      [
        newId,
        monitorRfq,
        baseline,
        dataKind(),
        source,
        userId,
        input.targetKind,
        monitorCustomer,
        input.searchId || null,
        sourceScheduleId,
        identity,
      ],
    )
  ).rows[0];
  const monitor =
    inserted ||
    (
      await db.query(
        "SELECT id FROM gfl_monitors WHERE data_kind=$1 AND identity_key=$2",
        [dataKind(), identity],
      )
    ).rows[0];
  await subscribe(db, monitor.id, userId);
  if (settingsPatch?.ok || basePrice || constraints)
    await applySubscriptionExtras(db, monitor.id, userId, {
      settings: settingsPatch?.ok ? settingsPatch.value : undefined,
      price: basePrice,
      constraints,
    });
  return { monitorId: monitor.id as string, created: !!inserted };
}

/** Update the monitored target using the same transaction as a manual or AI edit. */
export async function editWatch(db: PoolClient, monitorId: string, userId: string, raw: unknown): Promise<string | null> {
  const input: any = z
    .object({
      version: z.number().int().positive(),
      settings: z.unknown().optional(),
      baseline: z.union([
        baselineInput,
        routeCriteriaFields
          .extend({ initialSchedules: z.array(z.unknown()).optional() })
          .refine(...distinctRoute),
      ]),
    })
    .strict()
    .parse(raw);
  const m = (
    await db.query(
      `SELECT m.*,w.settings own_settings,w.state own_state FROM gfl_monitors m JOIN gfl_watch_subscriptions w ON w.monitor_id=m.id AND w.user_id=$3 AND w.state<>'CLOSED'
       WHERE m.id=$1 AND m.data_kind=$2 AND m.merged_into IS NULL FOR UPDATE OF m`,
      [monitorId, dataKind(), userId],
    )
  ).rows[0];
  if (!m) throw new ApiError(404, "Không tìm thấy mục theo dõi đang bật.");
  if (m.version !== input.version)
    throw new ApiError(409, "Mục theo dõi đã thay đổi.");
  if (m.target_kind === "ROUTE_REQUIREMENT") {
    const criteria = routeCriteria.parse(
      Object.fromEntries(
        Object.entries(input.baseline).filter(
          ([k]) => k !== "initialSchedules" && k !== "smartInitial",
        ),
      ),
    );
    const oldRuleIsCurrent = !m.baseline.rule || routeWatchRule.safeParse(m.baseline.rule).success;
    const old = oldRuleIsCurrent ? routeCriteria.parse(
      Object.fromEntries(
        Object.entries(m.baseline).filter(
          ([k]) => k !== "initialSchedules" && k !== "smartInitial",
        ),
      ),
    ) : null;
    if (criteria.rule) {
      if (old && contentHash(criteria) === contentHash(old)) {
        if (input.settings !== undefined) await patchWatchSubscription(db, monitorId, userId, { settings: input.settings });
        return null;
      }
      const smartInitial = await initialRouteWatch(db, m.data_kind, { ...criteria, rule: criteria.rule });
      input.baseline = { ...criteria, smartInitial };
    } else {
      let initial = m.baseline.initialSchedules;
      if (contentHash(criteria) !== contentHash(old)) {
        initial = (
          await db.query(
            "SELECT DISTINCT ON(provider,original_id) payload FROM gfl_schedule_snapshots WHERE data_kind=$1 AND source_mode='MOCK' AND variant='current' ORDER BY provider,original_id,imported_at DESC,id",
            [dataKind()],
          )
        ).rows
          .map((r) => r.payload)
          .filter((s) =>
            doesScheduleMatchRouteRequirement(s, criteria as any),
          );
      }
      input.baseline = { ...criteria, initialSchedules: initial };
    }
  } else {
    input.baseline = baselineInput.parse(input.baseline);
    if (input.baseline.request !== undefined) {
      const normalized = normalizePriceRequest(input.baseline.request);
      if (!normalized) throw new ApiError(422, "Yêu cầu giá không hợp lệ.");
      input.baseline.request = normalized;
    }
  }
  if (
    input.baseline.vesselName !== m.baseline.vesselName &&
    input.baseline.vesselIMONumber === m.baseline.vesselIMONumber
  )
    delete input.baseline.vesselIMONumber;
  if (m.shipment_id) {
    const s = (
      await db.query("SELECT * FROM gfl_shipments WHERE id=$1", [
        m.shipment_id,
      ])
    ).rows[0];
    if (
      input.baseline.polCode !== s.pol_code ||
      input.baseline.podCode !== s.pod_code
    )
      throw new ApiError(422, "Mốc không khớp lô hàng.");
  }
  if (m.rfq_id) {
    const r = (
      await db.query(
        "SELECT extracted FROM gfl_rfqs WHERE id=$1 FOR SHARE",
        [m.rfq_id],
      )
    ).rows[0];
    if (
      input.baseline.polCode !== r.extracted.originLocode ||
      input.baseline.podCode !== r.extracted.destinationLocode
    )
      throw new ApiError(422, "Mốc không khớp yêu cầu.");
  }
  // The identity stays consistent with the baseline (fixtures keep their origin key).
  const context = {
    shipmentId: m.shipment_id,
    rfqId: m.rfq_id,
    customerId: m.customer_id,
    ownerId: m.created_by,
  };
  const identity = await identityOf(db, m.id, m.target_kind, context, input.baseline, m.fixture_origin);
  const others = (
    await db.query(
      `SELECT count(*)::int any_state, count(*) FILTER (WHERE state<>'CLOSED')::int live
       FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND user_id<>$2`,
      [m.id, userId],
    )
  ).rows[0];
  const duplicate = async (key: string) =>
    (
      await db.query("SELECT 1 FROM gfl_monitors WHERE data_kind=$1 AND identity_key=$2 AND id<>$3", [
        m.data_kind,
        key,
        m.id,
      ])
    ).rowCount;
  const clashMessage = "Đã có mục theo dõi trùng mốc này. Dùng mục có sẵn thay vì sửa mục này.";
  if (identity === m.identity_key) {
    // Same target (only refinements such as ETA/IMO): other active watchers rely on the shared baseline.
    if (others.live)
      throw new ApiError(
        409,
        "Mục theo dõi đang được người khác theo dõi nên không sửa mốc chung. Hãy tạo mục theo dõi mới.",
      );
    await db.query("UPDATE gfl_monitors SET baseline=$1,source='STAFF_INPUT',version=version+1 WHERE id=$2", [
      input.baseline,
      m.id,
    ]);
    if (input.settings !== undefined) await patchWatchSubscription(db, monitorId, userId, { settings: input.settings });
    return null;
  }
  // Source evidence (saved search/schedule snapshot, legacy snapshot) describes the ORIGINAL target
  // and is immutable on this monitor. A changed target keeps it only if there is none to keep.
  const hasEvidence = Boolean(m.source_search_id || m.source_schedule_id || m.legacy_snapshot);
  if (!others.any_state && !hasEvidence) {
    // Sole subscriber, no evidence tied to the old target: the watch itself moves.
    if (await duplicate(identity)) throw new ApiError(409, clashMessage);
    await db.query(
      "UPDATE gfl_monitors SET baseline=$1,identity_key=$3,source='STAFF_INPUT',version=version+1 WHERE id=$2",
      [input.baseline, m.id, identity],
    );
    if (input.settings !== undefined) await patchWatchSubscription(db, monitorId, userId, { settings: input.settings });
    return null;
  }
  // Other users hold this target (even archived) or evidence describes it: the old monitor and its
  // evidence must keep representing it. The editor forks to a new monitor WITHOUT the old source
  // evidence (it would describe a different sailing); the old one moves to their History untouched.
  const forkId = randomUUID();
  const forkIdentity = await identityOf(
    db,
    forkId,
    m.target_kind,
    { ...context, ownerId: userId },
    input.baseline,
  );
  if (await duplicate(forkIdentity)) throw new ApiError(409, clashMessage);
  await db.query(
    `INSERT INTO gfl_monitors(id,rfq_id,baseline,data_kind,source,created_by,target_kind,customer_id,source_search_id,source_schedule_id,identity_key)
     VALUES($1,$2,$3,$4,'STAFF_INPUT',$5,$6,$7,$8,$9,$10)`,
    [
      forkId,
      m.rfq_id,
      input.baseline,
      m.data_kind,
      userId,
      m.target_kind,
      m.customer_id,
      null,
      null,
      forkIdentity,
    ],
  );
  await db.query(
    "UPDATE gfl_watch_subscriptions SET state='CLOSED',updated_at=now(),closed_at=now() WHERE monitor_id=$1 AND user_id=$2",
    [m.id, userId],
  );
  if (input.baseline.rule) {
    const settings = validateWatchSettings(input.settings ?? {});
    if (!settings.ok) throw new ApiError(422, settings.error);
    await db.query("UPDATE gfl_watch_subscriptions SET settings=$3,state=$4 WHERE monitor_id=$1 AND user_id=$2", [
      forkId, userId, mergeWatchSettings(m.own_settings, settings.value), m.own_state,
    ]);
  }
  return forkId;
}

export function monitoringRouter(pool: Pool) {
  const router = express.Router();
  const route =
    (
      fn: (req: express.Request, res: express.Response) => Promise<unknown>,
    ): express.RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };
  const id = (value: unknown) => z.uuid().parse(value);
  const uid = (res: express.Response): string => res.locals.staff.id;

  router.get(
    "/alerts",
    route(async (_req, res) =>
      res.json(
        (
          await pool.query(
            `SELECT a.*,coalesce(m.merged_into,m.id) shared_monitor_id,m.shipment_id,m.rfq_id,m.target_kind,w.state monitor_state,s.status shipment_status
             FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id
             JOIN gfl_watch_subscriptions w ON w.monitor_id=coalesce(m.merged_into,m.id) AND w.user_id=$2
             LEFT JOIN gfl_shipments s ON s.id=m.shipment_id
             WHERE m.data_kind=$1 AND a.baseline_version=m.version AND ${PERSONAL_ALERT} ORDER BY a.created_at DESC`,
            [dataKind(), uid(res)],
          )
        ).rows.map(({ shared_monitor_id, ...a }) => ({
          ...a,
          monitor_id: shared_monitor_id,
        })),
      ),
    ),
  );
  router.get(
    "/monitoring/options",
    route(async (_req, res) =>
      res.json(
        dataKind() === "TEST"
          ? (
              await new PostgresCarrierCatalog(pool, dataKind()).schedules()
            ).map((s) => ({
              id: s.id,
              label: `${s.vesselName || s.motherVessel} · ${s.pol.unlocode} → ${s.pod.unlocode}`,
              baseline: baselineOf(s),
            }))
          : [],
      ),
    ),
  );
  router.get(
    "/monitoring/counts",
    route(async (_req, res) =>
      res.json(
        (
          await pool.query(
            `SELECT count(*) FILTER (WHERE w.state='ACTIVE')::int active,
               count(*) FILTER (WHERE w.state='PAUSED')::int paused,
               count(*) FILTER (WHERE w.state='CLOSED' AND ${visibilitySql('WATCH','m.id','$1','$2')})::int closed,
               count(*) FILTER (WHERE w.state='CLOSED' AND ${visibilitySql('WATCH','m.id','$1','$2','hidden')})::int hidden,
               count(*) FILTER (WHERE w.state<>'CLOSED' AND ${OPEN_ALERT})::int attention
             FROM gfl_watch_subscriptions w JOIN gfl_monitors m ON m.id=w.monitor_id
             WHERE w.user_id=$1 AND m.data_kind=$2 AND m.merged_into IS NULL`,
            [uid(res), dataKind()],
          )
        ).rows[0],
      ),
    ),
  );
  router.get(
    "/monitoring",
    route(async (req, res) => {
      const q = listQuery.parse(req.query);
      const values: unknown[] = [uid(res), dataKind()];
      const where = [
        "m.data_kind=$2",
        "m.merged_into IS NULL",
        q.view === "history" ? "w.state='CLOSED'" : "w.state<>'CLOSED'",
      ];
      if (q.view === 'history') where.push(visibilitySql('WATCH','m.id','$1','$2',req.query.visibility));
      const param = (v: unknown) => `$${values.push(v)}`;
      if (q.view === "active" && q.filter === "attention") where.push(OPEN_ALERT);
      if (q.view === "active" && q.filter === "paused") where.push("w.state='PAUSED'");
      if (q.kind) where.push(`m.target_kind=${param(q.kind)}`);
      if (q.customer)
        where.push(`coalesce(m.customer_id,s.customer_id)=${param(q.customer)}`);
      if (q.q) {
        const like = param(`%${q.q.replace(/[\\%_]/g, "\\$&")}%`);
        where.push(
          `(m.baseline->>'vesselName' ILIKE ${like} OR m.baseline->>'voyage' ILIKE ${like} OR m.baseline->>'carrierServiceCode' ILIKE ${like} OR m.baseline->>'polCode' ILIKE ${like} OR m.baseline->>'podCode' ILIKE ${like} OR s.reference ILIKE ${like} OR c.name ILIKE ${like})`,
        );
      }
      const order =
        q.view === "history"
          ? "w.closed_at DESC NULLS LAST,w.updated_at DESC,m.id"
          : "has_open_alert DESC,CASE w.state WHEN 'ACTIVE' THEN 0 ELSE 1 END,m.created_at DESC,m.id";
      res.json(
        (
          await pool.query(
            `${SELECT} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
            values,
          )
        ).rows.map(dto),
      );
    }),
  );
  router.get(
    "/monitoring/:id",
    route(async (req, res) =>
      res.json(await ownMonitor(pool, uid(res), id(req.params.id))),
    ),
  );
  /**
   * Idempotent: watching the same target again returns the existing shared monitor
   * (201 when created, 200 otherwise) and (re)activates only the caller's subscription.
   */
  router.post(
    "/monitoring",
    route(async (req, res) => {
      const userId = uid(res);
      const { monitorId, created } = await transaction(pool, (db) => saveWatch(db, userId, req.body));
      res
        .status(created ? 201 : 200)
        .json(await ownMonitor(pool, userId, monitorId));
    }),
  );
  router.patch(
    "/monitoring/:id/subscription",
    route(async (req, res) => {
      const input = z
        .object({ state: z.enum(["ACTIVE", "PAUSED", "CLOSED"]).optional(), settings: z.unknown().optional() })
        .strict()
        .refine((b) => b.state !== undefined || b.settings !== undefined, { message: "Cần trạng thái hoặc cài đặt." })
        .parse(req.body);
      const userId = uid(res),
        monitorId = id(req.params.id);
      await transaction(pool, (db) => patchWatchSubscription(db, monitorId, userId, input));
      res.json(await ownMonitor(pool, userId, monitorId));
    }),
  );
  router.post(
    "/monitoring/bulk",
    route(async (req, res) => {
      const input = bulkInput.parse(req.body);
      const { to, from } = BULK[input.action];
      // One transaction: the affected monitors are locked first, in id order (see lockMonitors), then the
      // user's subscription rows change and the state trigger re-derives each monitor under that lock.
      const rows = await transaction(pool, async (db) => {
        await lockMonitors(db, input.ids, uid(res));
        return (
          await db.query(
            `UPDATE gfl_watch_subscriptions w SET state=$3,updated_at=now(),closed_at=CASE WHEN $3='CLOSED' THEN now() ELSE NULL END
             FROM gfl_monitors m WHERE m.id=w.monitor_id AND m.data_kind=$5 AND m.merged_into IS NULL
               AND w.user_id=$1 AND w.monitor_id=ANY($2::uuid[]) AND w.state=ANY($4::text[]) RETURNING w.monitor_id`,
            [uid(res), input.ids, to, from, dataKind()],
          )
        ).rows;
      });
      res.json({ updated: rows.length, ids: rows.map((r) => r.monitor_id) });
    }),
  );
  /**
   * Baseline edit. It changes what the shared monitor watches, so it is allowed only
   * for the sole active watcher and must keep the identity unique (never a silent merge).
   */
  router.put(
    "/monitoring/:id",
    route(async (req, res) => {
      const userId = uid(res), monitorId = id(req.params.id);
      const forkedTo = await transaction(pool, (db) => editWatch(db, monitorId, userId, req.body));
      res.json({
        ...(await ownMonitor(pool, userId, forkedTo ?? monitorId)),
        forked_from: forkedTo ? monitorId : null,
      });
    }),
  );
  router.post(
    "/monitoring/:id/check",
    route(async (req, res) => {
      const input = z.object({ requestKey: z.uuid() }).strict().parse(req.body);
      res
        .status(202)
        .json(
          await enqueueMonitor(pool, id(req.params.id), input.requestKey, uid(res)),
        );
    }),
  );
  router.get(
    "/monitoring/:id/history",
    route(async (req, res) => {
      const monitorId = id(req.params.id);
      await ownMonitor(pool, uid(res), monitorId);
      // Duplicates merged into this monitor keep their evidence reachable here.
      const scope = "(SELECT id FROM gfl_monitors WHERE id=$1 OR merged_into=$1)";
      res.json({
        observations: (
          await pool.query(
            `SELECT * FROM gfl_observations WHERE monitor_id IN ${scope} ORDER BY created_at DESC`,
            [monitorId],
          )
        ).rows,
        jobs: (
          await pool.query(
            `SELECT * FROM gfl_monitor_jobs WHERE monitor_id IN ${scope} ORDER BY created_at DESC LIMIT 50`,
            [monitorId],
          )
        ).rows,
        alerts: (
          await pool.query(
            `SELECT a.*,${PERSONAL_ALERT} matches_preferences,
              coalesce((SELECT jsonb_agg(x ORDER BY x.version) FROM (SELECT ac.*,u.email actor FROM gfl_alert_actions ac JOIN gfl_users u ON u.id=ac.actor_id WHERE ac.alert_id=a.id) x),'[]') actions
             FROM gfl_alerts a JOIN gfl_watch_subscriptions w ON w.monitor_id=$1 AND w.user_id=$2
             WHERE a.monitor_id IN ${scope} ORDER BY a.created_at DESC`,
            [monitorId, uid(res)],
          )
        ).rows,
      });
    }),
  );
  router.put(
    "/alerts/:id",
    route(async (req, res) => {
      const input: any = z
        .object({
          version: z.number().int().positive(),
          state: z.enum(["OPEN", "REVIEWED", "RESOLVED"]),
          note: text(2000).min(1),
        })
        .strict()
        .parse(req.body);
      res.json(await transaction(pool, (db) => resolveAlert(db, id(req.params.id), uid(res), input)));
    }),
  );
  return router;
}
/** Changes an alert's state with an audit note (staff form or a confirmed GFL AI card). */
export async function resolveAlert(
  db: PoolClient,
  alertId: string,
  userId: string,
  input: { version: number; state: "OPEN" | "REVIEWED" | "RESOLVED"; note: string },
) {
  const a = (
    await db.query(
      `SELECT a.* FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id
       JOIN gfl_watch_subscriptions w ON w.monitor_id=coalesce(m.merged_into,m.id) AND w.user_id=$3
       WHERE a.id=$1 AND m.data_kind=$2 FOR UPDATE OF a`,
      [alertId, dataKind(), userId],
    )
  ).rows[0];
  if (!a || a.version !== input.version) throw new ApiError(409, "Cảnh báo đã thay đổi.");
  const row = (await db.query("UPDATE gfl_alerts SET state=$1,version=version+1 WHERE id=$2 RETURNING *", [input.state, a.id])).rows[0];
  await db.query("INSERT INTO gfl_alert_actions(alert_id,version,actor_id,state,note) VALUES($1,$2,$3,$4,$5)", [
    a.id,
    row.version,
    userId,
    row.state,
    input.note,
  ]);
  return row;
}
