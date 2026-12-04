import { routeWatchRule } from "../shared/routeWatch.ts";
import express from "express";
import { visibilitySql } from './recordVisibility.ts';
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.ts";
import { ApiError, dataKind } from "./operations.ts";
import {
  getLifecycleStatusMeta,
  doesScheduleMatchRouteRequirement,
  isAlertApplicableToRecord,
} from "../shared/oceanDomain.ts";
import {
  SHIPMENT_INDEX_DEFAULT_LIMIT,
  SHIPMENT_INDEX_MAX_LIMIT,
  SHIPMENT_INDEX_MAX_QUERY_LENGTH,
  SHIPMENT_LIFECYCLE_GROUPS,
  SHIPMENT_SORTS,
  type ShipmentIndexItem,
  type ShipmentIndexPage,
  type ShipmentSort,
} from "../shared/shipmentIndex.ts";
import type { TrackingMode } from "../shared/tracking.ts";
import { PostgresCarrierCatalog, contentHash } from "./carrierCatalog.ts";
import { distinctRoute, unlocodeSchema as port } from "./operationsSchema.ts";
import {
  getMotherServiceCode,
  type MonitoredItinerary,
} from "../shared/scheduleMonitoring.ts";
import type { ScheduleOption } from "../shared/types.ts";

export const shippingStatuses = [
  "BOOKED",
  "IN_TRANSIT",
  "ARRIVED",
  "DELIVERED",
  "COMPLETED",
  "CANCELLED",
] as const;
export const text = (max = 300) => z.string().trim().max(max);
export const baselineInput = z
  .object({
    carrierCode: text(10),
    carrierServiceCode: text(50).optional(),
    vesselName: text(),
    vesselIMONumber: z
      .string()
      .regex(/^\d{7}$/)
      .optional(),
    voyage: text(100).optional(),
    polCode: port,
    podCode: port,
    baselineEtd: text(80).optional(),
    baselineEta: text(80).optional(),
    baselineEtdTimezone: text(30).optional(),
    baselineEtaTimezone: text(30).optional(),
    /** MOCK demo timeline of the source record (backend/carriers/demoPlannerData.ts). */
    demoShiftDays: z.number().int().min(0).max(3650).optional(),
    /** Price-request fingerprint of an option watch (normalized server-side; part of the identity). */
    request: z.record(z.string(), z.unknown()).optional(),
    /** Routing identity of the watched option (matches offers across Prices calls). */
    routingKey: text(500).optional(),
  })
  .strict()
  .refine(...distinctRoute);
export const routeCriteriaFields = z
  .object({
    polCode: port,
    podCode: port,
    etdFrom: text(80).default(""),
    etdTo: text(80).default(""),
    latestEta: text(80).default(""),
    maxTransshipments: z.number().int().min(0).max(10).optional(),
    carrierCode: text(10).default("ALL"),
    rule: routeWatchRule.optional(),
  })
  .strict();
export const routeCriteria = routeCriteriaFields.refine(...distinctRoute);
export const createInput = z
  .object({
    customerId: z.uuid(),
    reference: text(200).min(1),
    bookingReference: text(200).default(""),
    quoteRevisionId: z.uuid().nullable().default(null),
    polCode: port,
    podCode: port,
    cargo: text(4000).default(""),
    expectedEquipmentCount: z.number().int().min(1).max(10000).nullable().optional(),
    baseline: baselineInput.optional(),
  })
  .strict()
  .refine(...distinctRoute);
export const updateInput = z
  .object({
    version: z.number().int().positive(),
    reference: text(200).min(1),
    cargo: text(4000),
    expectedEquipmentCount: z.number().int().min(1).max(10000).nullable().optional(),
    status: z.enum(shippingStatuses),
    note: text(2000).min(1),
    reopen: z.boolean().default(false),
    bookingReference: text(200).min(1).optional(),
    bookingVersion: z.number().int().positive().optional(),
    /** Route correction (manual shipments only): both ports together. */
    polCode: port.optional(),
    podCode: port.optional(),
  })
  .strict()
  .refine((i) => (i.polCode === undefined) === (i.podCode === undefined), {
    message: "Cần cả cảng đi và cảng đến khi sửa tuyến.",
    path: ["podCode"],
  })
  .refine(
    (i) => i.polCode === undefined || distinctRoute[0]({ polCode: i.polCode, podCode: i.podCode! }),
    distinctRoute[1],
  );
/**
 * Corrects the route of a manually created shipment inside the caller's transaction.
 * Quote-linked shipments keep the issued quote's route (the link is immutable evidence),
 * and a monitor or shipment baseline that carries itinerary facts (schedule, vessel, ETD/ETA)
 * for the old route is a conflict, never silently rewritten. Carrier events are untouched:
 * they are evidence, not part of the route. Returns the monitors whose route was synchronized.
 */
export async function applyRouteCorrection(db: PoolClient, old: any, polCode: string, podCode: string) {
  if (polCode === old.pol_code && podCode === old.pod_code) return null;
  if (old.quote_revision_id)
    throw new ApiError(
      409,
      "Lô hàng liên kết báo giá đã phát hành: tuyến lấy theo báo giá nên không sửa trực tiếp. Ghi nhận lô hàng mới theo báo giá đúng.",
    );
  if (old.tracking_baseline)
    throw new ApiError(409, "Lô hàng có mốc lịch tàu theo tuyến cũ; không thể đổi tuyến.");
  const monitors = (
    await db.query("SELECT id,baseline FROM gfl_monitors WHERE shipment_id=$1 AND target_kind='SHIPMENT' FOR UPDATE", [old.id])
  ).rows;
  const routeOnly = new Set(["polCode", "podCode", "carrierCode", "vesselName"]);
  for (const m of monitors) {
    const itinerary = Object.entries(m.baseline ?? {}).some(
      ([key, value]) => !routeOnly.has(key) && value !== "" && value !== null && value !== undefined,
    );
    if (itinerary || m.baseline?.vesselName)
      throw new ApiError(409, "Mục theo dõi của lô hàng có mốc lịch tàu theo tuyến cũ; xử lý mục theo dõi trước khi đổi tuyến.");
  }
  for (const m of monitors)
    await db.query(
      "UPDATE gfl_monitors SET baseline=baseline||$1::jsonb,version=version+1 WHERE id=$2",
      [JSON.stringify({ polCode, podCode }), m.id],
    );
  return { monitors: monitors.length };
}
export function baselineOf(
  s: ScheduleOption,
): Omit<MonitoredItinerary, "recordId"> {
  return {
    scheduleId: s.id,
    carrierCode: s.carrierCode,
    carrierServiceCode: getMotherServiceCode(s),
    vesselName: s.vesselName || s.motherVessel,
    vesselIMONumber:
      s.legs?.find((l) => l.vesselName === (s.motherVessel || s.vesselName))
        ?.imoNumber || undefined,
    voyage: s.voyageNumber || s.motherVoyage,
    polCode: s.pol.unlocode,
    podCode: s.pod.unlocode,
    baselineEtd: s.etd,
    baselineEta: s.eta,
    baselineEtdTimezone: s.etdTimezone,
    baselineEtaTimezone: s.etaTimezone,
    ...(s.demoShiftDays ? { demoShiftDays: s.demoShiftDays } : {}),
    ...(s.routingKey ? { routingKey: s.routingKey } : {}),
  };
}
export async function shippingEvent(
  db: PoolClient,
  row: any,
  actor: string | null,
  action: string,
  note: string,
) {
  await db.query(
    "INSERT INTO gfl_shipment_events(shipment_id,version,actor_id,action,snapshot,note,source) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [
      row.id,
      row.version,
      actor,
      action,
      row,
      note,
      actor ? "USER_ACTION" : "TEST_SEED",
    ],
  );
}
export async function createShipment(
  pool: Pool | PoolClient,
  input: z.infer<typeof createInput>,
  actor: string | null,
  fixture: string | null = null,
  /** True from a confirmed GFL AI proposal: the audit note says so, action/history are unchanged. */
  confirmedByAi = false,
) {
  return transaction(pool, async (db) => {
    if (
      !(
        await db.query(
          "SELECT id FROM gfl_customers WHERE id=$1 AND data_kind=$2 FOR KEY SHARE",
          [input.customerId, dataKind()],
        )
      ).rowCount
    )
      throw new ApiError(422, "Khách hàng không hợp lệ.");
    let quote: any = null,
      baseline: any = input.baseline || null;
    if (input.quoteRevisionId) {
      quote = (
        await db.query(
          "SELECT r.*,q.customer_id,q.data_kind,q.evidence,q.id quotation_id FROM gfl_quote_revisions r JOIN gfl_quotes q ON q.id=r.quote_id WHERE r.id=$1",
          [input.quoteRevisionId],
        )
      ).rows[0];
      if (
        !quote?.issued_at ||
        quote.customer_id !== input.customerId ||
        quote.data_kind !== dataKind()
      )
        throw new ApiError(
          422,
          "Chọn đúng phiên bản báo giá đã phát hành của khách hàng.",
        );
      if (
        quote.evidence.schedule.pol.unlocode !== input.polCode ||
        quote.evidence.schedule.pod.unlocode !== input.podCode
      )
        throw new ApiError(422, "Tuyến không khớp báo giá nguồn.");
      if (dataKind() === "TEST" && quote.evidence.sourceMode === "LIVE")
        throw new ApiError(422, "Không thể trộn TEST/LIVE.");
      if (!baseline) baseline = baselineOf(quote.evidence.schedule);
    }
    if (
      baseline &&
      (baseline.polCode !== input.polCode || baseline.podCode !== input.podCode)
    )
      throw new ApiError(422, "Mốc theo dõi không khớp tuyến.");
    const bookingId = input.bookingReference ? randomUUID() : null;
    if (bookingId)
      await db.query(
        "INSERT INTO gfl_bookings(id,customer_id,reference,quote_revision_id,quote_snapshot,data_kind,created_by,fixture_origin) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          bookingId,
          input.customerId,
          input.bookingReference,
          input.quoteRevisionId,
          quote ? {} : null,
          dataKind(),
          actor,
          fixture ? fixture + ":booking" : null,
        ],
      );
    const shipment = (
      await db.query(
        "INSERT INTO gfl_shipments(id,customer_id,booking_id,reference,quote_revision_id,quote_snapshot,pol_code,pod_code,cargo,data_kind,created_by,fixture_origin) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *",
        [
          randomUUID(),
          input.customerId,
          bookingId,
          input.reference,
          input.quoteRevisionId,
          quote ? {} : null,
          input.polCode,
          input.podCode,
          input.cargo,
          dataKind(),
          actor,
          fixture,
        ],
      )
    ).rows[0];
    shipment.booking_reference = input.bookingReference || null;
    if (input.expectedEquipmentCount != null) Object.assign(shipment, (await db.query(
      "UPDATE gfl_shipments SET expected_equipment_count=$2,expected_equipment_source='STAFF_INPUT',expected_equipment_confirmed_by=$3,expected_equipment_confirmed_at=now() WHERE id=$1 RETURNING *",
      [shipment.id,input.expectedEquipmentCount,actor])).rows[0]);
    shipment.booking_version = bookingId ? 1 : null;
    await shippingEvent(
      db,
      shipment,
      actor,
      "CREATED",
      confirmedByAi
        ? "Ghi nhận qua đề xuất GFL AI, đã được nhân viên xác nhận; không gửi booking đến hãng."
        : "Ghi nhận thủ công; không gửi booking đến hãng.",
    );
    // Every shipment can be monitored even without usable vessel/ETA data; uncertainty stays explicit.
    await db.query(
      "INSERT INTO gfl_monitors(id,shipment_id,baseline,data_kind,source,created_by,fixture_origin,target_kind,customer_id) VALUES($1,$2,$3,$4,$5,$6,$7,'SHIPMENT',$8)",
      [
        randomUUID(),
        shipment.id,
        baseline || {
          carrierCode: "",
          vesselName: "",
          polCode: input.polCode,
          podCode: input.podCode,
        },
        dataKind(),
        quote ? "SAVED_EVIDENCE" : fixture ? "TEST_FIXTURE" : "STAFF_INPUT",
        actor,
        fixture ? fixture + ":monitor" : null,
        input.customerId,
      ],
    );
    return shipment;
  });
}
export async function enqueueMonitor(
  pool: Pool,
  id: string,
  requestKey: string,
  /** When given, the caller must have an ACTIVE subscription to the shared monitor. */
  userId?: string,
) {
  return transaction(pool, async (db) => {
    const m = (
      await db.query(
        "SELECT m.*,s.status,w.state sub_state FROM gfl_monitors m LEFT JOIN gfl_shipments s ON s.id=m.shipment_id LEFT JOIN gfl_watch_subscriptions w ON w.monitor_id=m.id AND w.user_id=$3 WHERE m.id=$1 AND m.data_kind=$2 AND ($3::uuid IS NULL OR w.user_id IS NOT NULL) FOR SHARE OF m",
        [id, dataKind(), userId ?? null],
      )
    ).rows[0];
    if (userId && !m) throw new ApiError(404, "Không tìm thấy mục theo dõi.");
    if (userId && m && m.sub_state !== "ACTIVE")
      throw new ApiError(422, "Mục theo dõi không hoạt động.");
    if (
      !m ||
      m.state !== "ACTIVE" ||
      (m.status && getLifecycleStatusMeta(m.status).isTerminal)
    )
      throw new ApiError(422, "Mục theo dõi không hoạt động.");
    if (m.data_kind !== "TEST")
      throw new ApiError(422, "Theo dõi nền LIVE chưa được cho phép.");
    return (
      await db.query(
        "INSERT INTO gfl_monitor_jobs(id,monitor_id,baseline_version,request_key) VALUES($1,$2,$3,$4) ON CONFLICT(monitor_id,request_key) DO UPDATE SET request_key=excluded.request_key RETURNING *",
        [randomUUID(), m.id, m.version, requestKey],
      )
    ).rows[0];
  });
}

const lifecycleFilter = z.enum([
  ...SHIPMENT_LIFECYCLE_GROUPS,
  ...shippingStatuses,
]);
const indexQuery = z
  .object({
    q: text(SHIPMENT_INDEX_MAX_QUERY_LENGTH).default(""),
    lifecycle: lifecycleFilter.default("ALL"),
    attention: z.enum(["0", "1"]).default("0"),
    visibility: z.enum(['visible','hidden']).default('visible'),
    pol: port.optional(),
    pod: port.optional(),
    sort: z.enum(SHIPMENT_SORTS).default("created_desc"),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(SHIPMENT_INDEX_MAX_LIMIT)
      .default(SHIPMENT_INDEX_DEFAULT_LIMIT),
    cursor: z.string().max(400).optional(),
  })
  .strict();

function timestampSort(column: string, desc: boolean) {
  return {
    column,
    cast: "timestamptz",
    desc,
    key: `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    keyShape: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/,
  };
}
/**
 * Keyset order per sort: SQL column, direction and the cursor key's exact text form.
 * Timestamps travel as microsecond text, never as a JS Date, so rows created in the
 * same millisecond are neither skipped nor repeated. `s.id` is the stable tie-breaker.
 */
const sortSpec: Record<
  ShipmentSort,
  { column: string; cast: string; desc: boolean; key: string; keyShape: RegExp }
> = {
  created_desc: timestampSort("s.created_at", true),
  created_asc: timestampSort("s.created_at", false),
  updated_desc: timestampSort("s.updated_at", true),
  reference_asc: {
    column: "s.reference",
    cast: "text",
    desc: false,
    key: "s.reference",
    keyShape: /^[\s\S]{1,200}$/,
  },
};
const cursorShape = z.object({
  sort: z.enum(SHIPMENT_SORTS),
  k: z.string(),
  id: z.uuid(),
});
const encodeCursor = (c: z.infer<typeof cursorShape>) =>
  Buffer.from(JSON.stringify(c)).toString("base64url");
function decodeCursor(raw: string, sort: ShipmentSort) {
  try {
    const c = cursorShape.parse(
      JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
    );
    if (c.sort === sort && sortSpec[sort].keyShape.test(c.k)) return c;
  } catch {
    /* fall through */
  }
  throw new ApiError(400, "Con trỏ trang không hợp lệ. Hãy tải lại danh sách.");
}
const escapeLike = (v: string) => v.replace(/[\\%_]/g, "\\$&");
const statusesWhere = (terminal: boolean) =>
  shippingStatuses.filter(
    (s) => getLifecycleStatusMeta(s).isTerminal === terminal,
  );
/** Lifecycle statuses whose open schedule alerts still count, by the shared alert rule. */
const alertableStatuses = shippingStatuses.filter((status) =>
  isAlertApplicableToRecord("ETA_CHANGED", {
    lifecycleStatus: status,
    activeStatus: "ACTIVE",
  } as never),
);

/**
 * Stored facts only, mirroring what the card's T&T situation reports: an unresolved
 * tracking alert (observation of this tracking mode, whatever the monitor state, as in
 * readShipmentTracking); an unresolved schedule alert on an active monitor while the
 * lifecycle still allows it (shared alert rule, same as the Monitoring counters); or an
 * attached tracking reference whose latest refresh attempt in this mode is not a complete
 * observation (TRACKING_REFRESH_UNCERTAIN: 204/404 and non-COMPLETE outcomes); or an
 * exception the card derives from the stored events and itinerary (late ETA, rolled
 * over, vessel change, missed/unverified cutoff, ambiguous reference), kept by the T&T
 * write paths in gfl_shipment_tracking_attention so the filter never evaluates events.
 * Terminal shipments never need attention.
 * Arguments are the SQL placeholders of: non-terminal statuses, alertable statuses, tracking mode.
 */
const attentionSql = (live: string, alertable: string, mode: string) => `(s.status=ANY(${live}::text[]) AND (
  EXISTS(SELECT 1 FROM gfl_monitors m JOIN gfl_alerts a ON a.monitor_id=m.id
    WHERE m.shipment_id=s.id AND a.state<>'RESOLVED' AND (
      (a.result->>'kind'='TRACKING' AND EXISTS(SELECT 1 FROM gfl_observations o WHERE o.id=a.observation_id AND o.source_mode=${mode}::text))
      OR (a.result->>'kind' IS DISTINCT FROM 'TRACKING' AND m.state='ACTIVE' AND a.baseline_version=m.version AND s.status=ANY(${alertable}::text[]))))
  OR EXISTS(SELECT 1 FROM gfl_tracking_refreshes r
    WHERE r.shipment_id=s.id AND r.source_mode=${mode}::text
      AND s.tracking_references @> jsonb_build_array(r.reference)
      AND r.id=(SELECT max(l.id) FROM gfl_tracking_refreshes l WHERE l.shipment_id=s.id AND l.source_mode=${mode}::text AND l.reference=r.reference)
      AND (r.outcome<>'COMPLETE' OR r.http_status IS DISTINCT FROM 200))
  OR s.id IN (SELECT t.shipment_id FROM gfl_shipment_tracking_attention t
    WHERE t.source_mode=${mode}::text
      AND (cardinality(t.exceptions)>0 OR t.attention_at<now()))))`;

/** One bounded, deterministic page of shipments of the current data kind. */
export async function listShipmentIndex(
  pool: Pool | PoolClient,
  rawQuery: unknown,
  trackingMode: TrackingMode,
  userId?: string,
): Promise<ShipmentIndexPage> {
  const input = indexQuery.parse(rawQuery);
  const spec = sortSpec[input.sort];
  const values: unknown[] = [];
  const param = (v: unknown) => `$${values.push(v)}`;
  const kind = param(dataKind());
  let liveParam: string | null = null;
  const live = () => (liveParam ??= param(statusesWhere(false)));
  const where = [`s.data_kind=${kind}`];
  const visibility = userId ? visibilitySql('SHIPMENT','s.id',param(userId),kind,input.visibility) : 'true';
  where.push(visibility);
  for (const term of input.q.split(/\s+/).filter(Boolean).slice(0, 6)) {
    const p = param(`%${escapeLike(term)}%`);
    where.push(
      `(s.reference ILIKE ${p} OR b.reference ILIKE ${p} OR c.name ILIKE ${p} OR s.pol_code ILIKE ${p} OR s.pod_code ILIKE ${p})`,
    );
  }
  if (input.lifecycle === "ACTIVE") where.push(`s.status=ANY(${live()}::text[])`);
  else if (input.lifecycle === "CLOSED")
    where.push(`s.status=ANY(${param(statusesWhere(true))}::text[])`);
  else if (input.lifecycle !== "ALL")
    where.push(`s.status=${param(input.lifecycle)}`);
  if (input.pol) where.push(`s.pol_code=${param(input.pol)}`);
  if (input.pod) where.push(`s.pod_code=${param(input.pod)}`);
  // Placeholders are added only when the fact is used, so the count query never
  // carries parameters it does not reference.
  let attention: string | null = null;
  const attentionFact = () =>
    (attention ??= attentionSql(
      live(),
      param(alertableStatuses),
      param(trackingMode),
    ));
  if (input.attention === "1") where.push(attentionFact());
  const from =
    "FROM gfl_shipments s JOIN gfl_customers c ON c.id=s.customer_id LEFT JOIN gfl_bookings b ON b.id=s.booking_id";
  const countValues = values.length;
  const countFilters = where.join(" AND ");
  if (input.cursor) {
    const c = decodeCursor(input.cursor, input.sort);
    where.push(
      `(${spec.column},s.id) ${spec.desc ? "<" : ">"} (${param(c.k)}::${spec.cast},${param(c.id)}::uuid)`,
    );
  }
  const dir = spec.desc ? "DESC" : "ASC";
  const limit = input.limit;
  // The page is cut first; the attention fact is then computed for its rows only.
  const rows = (
    await pool.query(
      `WITH page AS (
         SELECT s.*,c.name customer_name,b.reference booking_reference,${spec.key} cursor_key
         ${from} WHERE ${where.join(" AND ")}
         ORDER BY ${spec.column} ${dir},s.id ${dir} LIMIT ${limit + 1})
       SELECT s.id,s.reference,s.customer_id,s.customer_name,s.booking_reference,s.pol_code,s.pod_code,s.status,
         s.data_kind,s.version,s.created_at,s.updated_at,s.cursor_key,
         jsonb_array_length(s.tracking_references) tracking_reference_count,${attentionFact()} needs_attention
       FROM page s ORDER BY ${spec.column} ${dir},s.id ${dir}`,
      values,
    )
  ).rows;
  const more = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  let total: number | null = null,
    overall: number | null = null;
  if (!input.cursor) {
    const counts = (
      await pool.query(
        `SELECT (SELECT count(*) ${from} WHERE ${countFilters})::int total,
                (SELECT count(*) FROM gfl_shipments s WHERE s.data_kind=${kind} AND ${visibility})::int overall`,
        values.slice(0, countValues),
      )
    ).rows[0];
    total = counts.total;
    overall = counts.overall;
  }
  return {
    items: pageRows.map(
      ({ cursor_key: _key, ...item }) => item as ShipmentIndexItem,
    ),
    nextCursor:
      more && last
        ? encodeCursor({ sort: input.sort, k: last.cursor_key, id: last.id })
        : null,
    total,
    overall,
  };
}

/**
 * Edits a shipment (staff form or a confirmed GFL AI card). `version` is optimistic
 * concurrency, same as a staff save.
 */
export async function updateShipment(
  db: PoolClient,
  shipmentId: string,
  input: z.infer<typeof updateInput>,
  actorId: string,
  trackingMode: () => TrackingMode,
  rederiveAttention: (db: PoolClient, shipmentId: string, kind: string, mode: TrackingMode) => Promise<void>,
) {
  const old = (await db.query("SELECT * FROM gfl_shipments WHERE id=$1 AND data_kind=$2 FOR UPDATE", [shipmentId, dataKind()])).rows[0];
  if (!old || old.version !== input.version) throw new ApiError(409, "Lô hàng đã thay đổi. Tải lại trước khi sửa.");
  if (getLifecycleStatusMeta(old.status).isTerminal && !getLifecycleStatusMeta(input.status).isTerminal && !input.reopen)
    throw new ApiError(422, "Cần xác nhận mở lại lô hàng.");
  let booking: { reference: string; version: number } | undefined;
  let previousBooking: { reference: string; version: number } | undefined;
  if (input.bookingReference !== undefined || input.bookingVersion !== undefined) {
    if (!old.booking_id || input.bookingReference === undefined || input.bookingVersion === undefined)
      throw new ApiError(422, "Cần booking hiện có và phiên bản booking khi sửa mã.");
    previousBooking = (await db.query("SELECT reference,version FROM gfl_bookings WHERE id=$1 FOR UPDATE", [old.booking_id])).rows[0];
    booking = (
      await db.query("UPDATE gfl_bookings SET reference=$1,version=version+1,updated_at=now() WHERE id=$2 AND version=$3 RETURNING reference,version", [
        input.bookingReference,
        old.booking_id,
        input.bookingVersion,
      ])
    ).rows[0];
    if (!booking) throw new ApiError(409, "Booking đã thay đổi. Tải lại trước khi sửa.");
  } else if (old.booking_id) {
    booking = (await db.query("SELECT reference,version FROM gfl_bookings WHERE id=$1 FOR SHARE", [old.booking_id])).rows[0];
  }
  const corrected = input.polCode !== undefined ? await applyRouteCorrection(db, old, input.polCode, input.podCode!) : null;
  const row = (
    await db.query("UPDATE gfl_shipments SET reference=$1,cargo=$2,status=$3,pol_code=$5,pod_code=$6,version=version+1,updated_at=now() WHERE id=$4 RETURNING *", [
      input.reference,
      input.cargo,
      input.status,
      old.id,
      input.polCode ?? old.pol_code,
      input.podCode ?? old.pod_code,
    ])
  ).rows[0];
  // The form always submits the current total. Only a GENUINE change (new value or explicit clearing) is a
  // new staff attestation; resubmitting the stored value leaves actor/time and the event type untouched.
  const quantityChanged = input.expectedEquipmentCount !== undefined && input.expectedEquipmentCount !== (old.expected_equipment_count ?? null);
  if (quantityChanged)
    Object.assign(
      row,
      (
        await db.query(
          `UPDATE gfl_shipments SET expected_equipment_count=$2,expected_equipment_source=CASE WHEN $2::integer IS NULL THEN NULL ELSE 'STAFF_INPUT' END,expected_equipment_confirmed_by=$3,expected_equipment_confirmed_at=$4 WHERE id=$1 RETURNING *`,
          [old.id, input.expectedEquipmentCount, input.expectedEquipmentCount === null ? null : actorId, input.expectedEquipmentCount === null ? null : new Date()],
        )
      ).rows[0],
    );
  if (corrected || quantityChanged) {
    if (corrected) {
      row.previous_pol_code = old.pol_code;
      row.previous_pod_code = old.pod_code;
    }
    // Stored attention depends on the shipment's POD and expected total: re-evaluate it from stored evidence only.
    await rederiveAttention(db, old.id, old.data_kind, trackingMode());
  }
  row.booking_reference = booking?.reference || null;
  row.booking_version = booking?.version || null;
  if (previousBooking) {
    row.previous_booking_reference = previousBooking.reference;
    row.previous_booking_version = previousBooking.version;
  }
  await shippingEvent(
    db,
    row,
    actorId,
    // One event per version. Route/reopen/status keep precedence (the snapshot also records a changed total);
    // a total changed on its own is logged as that.
    corrected
      ? "ROUTE_CORRECTED"
      : input.reopen
        ? "REOPENED"
        : input.status !== old.status || !quantityChanged
          ? "STATUS_CHANGED"
          : input.expectedEquipmentCount === null
            ? "EXPECTED_EQUIPMENT_CLEARED"
            : "EXPECTED_EQUIPMENT_CONFIRMED",
    input.note,
  );
  return row;
}

export function shippingRouter(
  pool: Pool,
  trackingMode: () => TrackingMode,
  /** Injected (tracking.ts imports this file): re-derives stored T&T attention after a route change. */
  rederiveAttention: (db: PoolClient, shipmentId: string, kind: string, mode: TrackingMode) => Promise<void> = async () => {},
) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  const route =
    (
      fn: (req: express.Request, res: express.Response) => Promise<unknown>,
    ): express.RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };
  const id = (value: unknown) => z.uuid().parse(value);
  router.get(
    "/shipments",
    route(async (req, res) =>
      res.json(
        (
          await pool.query(
            `SELECT s.*,c.name customer_name,b.reference booking_reference,b.version booking_version FROM gfl_shipments s JOIN gfl_customers c ON c.id=s.customer_id LEFT JOIN gfl_bookings b ON b.id=s.booking_id WHERE s.data_kind=$1 AND ${visibilitySql('SHIPMENT','s.id','$2','$1',req.query.visibility)} ORDER BY s.created_at DESC`,
            [dataKind(),res.locals.staff.id],
          )
        ).rows,
      ),
    ),
  );
  // Search/filter/sort + keyset pages for the Shipment Index UI. GET /shipments keeps its
  // unbounded array for existing API consumers; screens must use this bounded read.
  router.get(
    "/shipments/index",
    route(async (req, res) =>
      res.json(await listShipmentIndex(pool, req.query, trackingMode(), res.locals.staff.id)),
    ),
  );
  router.post(
    "/shipments",
    route(async (req, res) => {
      const input=createInput.parse(req.body);
      const shipment=await transaction(pool,async db=>{
        const created=await createShipment(db,input,res.locals.staff.id);
        await rederiveAttention(db,created.id,created.data_kind,trackingMode());
        return created;
      });
      res.status(201).json(shipment);
    }),
  );
  router.get(
    "/shipments/:id",
    route(async (req, res) => {
      const s = (
        await pool.query(
          `SELECT s.*,c.name customer_name,b.reference booking_reference,b.version booking_version,
             ${visibilitySql('SHIPMENT','s.id','$3','s.data_kind','hidden')} hidden
           FROM gfl_shipments s JOIN gfl_customers c ON c.id=s.customer_id LEFT JOIN gfl_bookings b ON b.id=s.booking_id WHERE s.id=$1 AND s.data_kind=$2`,
          [id(req.params.id), dataKind(), res.locals.staff.id],
        )
      ).rows[0];
      if (!s) throw new ApiError(404, "Không tìm thấy lô hàng.");
      res.json({
        ...s,
        events: (
          await pool.query(
            "SELECT e.*,u.email actor FROM gfl_shipment_events e LEFT JOIN gfl_users u ON u.id=e.actor_id WHERE shipment_id=$1 ORDER BY version DESC",
            [s.id],
          )
        ).rows,
      });
    }),
  );
  router.put(
    "/shipments/:id",
    route(async (req, res) => {
      res.json(await transaction(pool, (db) => updateShipment(db, id(req.params.id), updateInput.parse(req.body), res.locals.staff.id, trackingMode, rederiveAttention)));
    }),
  );
  return router;
}
