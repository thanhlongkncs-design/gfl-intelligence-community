import { expectedEquipment } from '../shared/tracking.ts';
/** Manual Track & Trace service and staff routes; no background/provider writes. */
import express from "express";
import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.ts";
import { ApiError, dataKind } from "./operations.ts";
import { getLifecycleStatusMeta } from "../shared/oceanDomain.ts";
import type { ScheduleOption } from "../shared/types.ts";
import { shippingEvent } from "./shipping.ts";
import {
  HapagLloydTrackingAdapter,
  validateTrackingReference,
  TrackingRefreshFailure,
} from "./carriers/hapagLloydTrackingAdapter.ts";
import type { HapagLloydCarrierAdapter } from "./carriers/hapagLloydCarrierAdapter.ts";
import { recordMonitorObservation } from "./monitorWorker.ts";
import {
  canonicalTrackingJson,
  aggregateTrackingReferences,
  trackingTransportCorroboration,
  type TrackingReferenceEvidence,
  plannedTrackingBaseline,
  plannedInstant,
  mergeTrackingEvents,
  forwardTrackingStatus,
  changedActualEvidence,
  compareItinerary,
  trackingMovements,
  shipmentSituation,
  trackingAttentionInstant,
  type TrackingEvent,
  type TrackingMode,
  type TrackingReference,
  type TrackingScheduleEstimate,
  type PlannedTrackingLeg,
} from "../shared/tracking.ts";
import { matchTrackingMovement } from "../shared/sourceMatching.ts";
import { SHIPMENT_SUMMARY_MAX_IDS } from "../shared/shipmentIndex.ts";

// B4a is deliberately manual: no jobs/timers and no quotation/booking writes.
type ShipmentTrackingRead = ReturnType<
  typeof buildShipmentTracking
>["tracking"];
/**
 * What the card derives from stored evidence alone (itinerary comparison, cutoffs,
 * reference ambiguity; not alerts, not the refresh outcome): the "needs attention"
 * index filter reads it. `at` is the instant a pending cutoff turns into an exception.
 */
export type TrackingAttention = { exceptions: string[]; at: string | null };

/**
 * Stored tracking evidence for several shipments with a fixed number of queries
 * (never one round trip per shipment). Ids that do not exist in `kind` are simply
 * absent from the result. Reads only; never calls a carrier.
 */
export async function readShipmentTrackingMany(
  db: Pool | PoolClient,
  shipmentIds: string[],
  mode: TrackingMode,
  kind = dataKind(),
  options: { includeHistory?: boolean } = {},
): Promise<Map<string, ShipmentTrackingRead>> {
  return new Map(
    [
      ...(await evaluateShipmentTracking(db, shipmentIds, mode, kind, options)),
    ].map(([id, evaluated]) => [id, evaluated.tracking]),
  );
}

/** The same read, also returning each shipment's evidence-derived attention fact. */
export async function evaluateShipmentTracking(
  db: Pool | PoolClient,
  shipmentIds: string[],
  mode: TrackingMode,
  kind = dataKind(),
  options: { includeHistory?: boolean } = {},
) {
  const ids = [...new Set(shipmentIds)];
  const result = new Map<
    string,
    { tracking: ShipmentTrackingRead; attention: TrackingAttention }
  >();
  if (!ids.length) return result;
  const shipments = (
    await db.query(
      "SELECT * FROM gfl_shipments WHERE id=ANY($1::uuid[]) AND data_kind=$2",
      [ids, kind],
    )
  ).rows;
  const found = shipments.map((s) => s.id as string);
  if (!found.length) return result;
  // Per-shipment rows keep their `id DESC` order (grouped below).
  const group = <T extends { shipment_id: string }>(rows: T[]) => {
    const by = new Map<string, T[]>();
    for (const row of rows) {
      const list = by.get(row.shipment_id);
      if (list) list.push(row);
      else by.set(row.shipment_id, [row]);
    }
    return by;
  };
  const refreshes = group(
    (
      await db.query(
        "SELECT * FROM gfl_tracking_refreshes WHERE shipment_id=ANY($1::uuid[]) AND source_mode=$2 ORDER BY id DESC",
        [found, mode],
      )
    ).rows,
  );
  // Immutable accepted revisions (timeline details). Summaries skip this read.
  const history =
    options.includeHistory === false
      ? new Map<string, { shipment_id: string; normalized: unknown }[]>()
      : group(
          (
            await db.query(
              "SELECT shipment_id,normalized FROM gfl_tracking_events WHERE shipment_id=ANY($1::uuid[]) AND source_mode=$2 ORDER BY id",
              [found, mode],
            )
          ).rows,
        );
  const alerts = group(
    (
      await db.query(
        "SELECT m.shipment_id,a.id,a.result,a.state FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id JOIN gfl_observations o ON o.id=a.observation_id WHERE m.shipment_id=ANY($1::uuid[]) AND o.source_mode=$2 AND a.state<>'RESOLVED' AND a.result->>'kind'='TRACKING'",
        [found, mode],
      )
    ).rows,
  );
  for (const shipment of shipments)
    result.set(
      shipment.id,
      buildShipmentTracking(
        shipment,
        refreshes.get(shipment.id) || [],
        (history.get(shipment.id) || []).map((r) => r.normalized),
        (alerts.get(shipment.id) || []).map(({ id, result, state }) => ({
          id,
          result,
          state,
        })),
        mode,
      ),
    );
  return result;
}

export async function readShipmentTracking(
  db: Pool | PoolClient,
  shipmentId: string,
  mode: TrackingMode,
  kind = dataKind(),
  options: { includeHistory?: boolean } = {},
) {
  const read = (
    await readShipmentTrackingMany(db, [shipmentId], mode, kind, options)
  ).get(shipmentId);
  if (!read)
    throw new ApiError(
      404,
      "Không tìm thấy lô hàng trong chế độ dữ liệu hiện tại.",
    );
  return read;
}

function buildShipmentTracking(
  shipment: any,
  refreshes: any[],
  history: unknown[],
  alerts: { id: string; result: any; state: string }[],
  mode: TrackingMode,
) {
  const shipmentId = shipment.id as string;
  const byReference = new Map<string, TrackingReferenceEvidence>();
  const attached = new Set(
    shipment.tracking_references.map(canonicalTrackingJson),
  );
  // Replay immutable accepted memberships so legacy 009 404/204 rows cannot
  // erase an earlier verified 200 observation either.
  for (const row of [...refreshes].reverse()) {
    const key = canonicalTrackingJson(row.reference);
    if (!attached.has(key)) continue;
    const old = byReference.get(key),
      complete = row.http_status === 200 && row.outcome === "COMPLETE";
    const outcome =
      row.http_status === 204 || row.http_status === 404
        ? "NO_NEW_DATA"
        : row.outcome;
    byReference.set(key, {
      reference: row.reference,
      events: complete ? row.current_events : old?.events || [],
      observedAt: complete
        ? new Date(row.evidence_observed_at || row.received_at).toISOString()
        : old?.observedAt || null,
      attemptedAt: new Date(row.received_at).toISOString(),
      outcome,
      message:
        row.message ||
        (outcome !== "COMPLETE"
          ? "Không có dữ liệu mới / chưa xác định; giữ bằng chứng đã ghi nhận."
          : undefined),
      estimates: complete ? row.schedule_estimates : old?.estimates || [],
    });
  }
  const referenceEvidence = [...byReference.values()];
  const aggregate = aggregateTrackingReferences(referenceEvidence, mode);
  const events = aggregate.events;
  const situation = shipmentSituation(
    shipment.tracking_baseline,
    events,
    shipment.tracking_references,
    mode,
    aggregate.observedAt,
    new Date().toISOString(),
    aggregate.estimates,
    {
      expectedCount: expectedEquipment(shipment).count,
      equipmentExpectation: expectedEquipment(shipment),
      pol: shipment.pol_code,
      pod: shipment.pod_code,
      storedStatus: shipment.status,
    },
  );
  const expectation = expectedEquipment(shipment);
  if (expectation.source === 'STAFF_INPUT') situation.uncertainty.push('Tổng container do PIC xác nhận (STAFF_INPUT), không phải tổng do hãng chứng thực.');
  if (aggregate.ambiguous)
    situation.exceptions.push("TRACKING_REFERENCE_AMBIGUOUS");
  // Evidence-derived only: persisted alerts and the latest refresh outcome are separate,
  // live facts of the index filter.
  const attention: TrackingAttention = {
    exceptions: [...situation.exceptions],
    at: trackingAttentionInstant(situation.cutoffs),
  };
  if (referenceEvidence.some((r) => r.outcome !== "COMPLETE"))
    situation.exceptions.push("TRACKING_REFRESH_UNCERTAIN");
  situation.exceptions = [
    ...new Set([
      ...situation.exceptions,
      ...alerts.flatMap((a) => a.result.exceptions || []),
    ]),
  ];
  const tracking = {
    shipmentId,
    sourceMode: mode,
    baseline: shipment.tracking_baseline,
    references: shipment.tracking_references,
    currentEvents: events,
    evidence: aggregate.evidence,
    referenceEvidence,
    ambiguity: aggregate.ambiguous,
    transportCorroboration: trackingTransportCorroboration(
      events,
      shipment.tracking_references,
    ),
    history,
    // Attempt metadata only: each stored row also holds that attempt's full
    // event set, which is replayed above and stays in PostgreSQL (immutable).
    refreshes: refreshes.map((r) => ({
      id: String(r.id),
      reference: r.reference as TrackingReference,
      received_at: r.received_at,
      http_status: r.http_status as number | null,
      outcome: r.outcome as string,
      message: r.message as string | null,
      full_refresh: r.full_refresh as boolean,
      incremental_since: r.incremental_since,
      evidence_observed_at: r.evidence_observed_at,
    })),
    situation,
    alerts,
  };
  return { tracking, attention };
}

/** Keeps the stored attention fact in step with the evidence; called by every write that changes it. */
async function saveTrackingAttention(
  db: Pool | PoolClient,
  shipmentId: string,
  kind: string,
  mode: TrackingMode,
  attention: TrackingAttention,
) {
  await db.query(
    `INSERT INTO gfl_shipment_tracking_attention(shipment_id,data_kind,source_mode,exceptions,attention_at,evaluated_at)
     VALUES($1,$2,$3,$4,$5,clock_timestamp())
     ON CONFLICT(shipment_id,source_mode) DO UPDATE
       SET exceptions=excluded.exceptions,attention_at=excluded.attention_at,evaluated_at=excluded.evaluated_at`,
    [shipmentId, kind, mode, attention.exceptions, attention.at],
  );
}

/**
 * Re-derives the attention fact of every tracking mode that can hold evidence for the
 * shipment (the current mode, plus any mode with stored refreshes or a stored fact), from
 * stored rows only. References and the saved plan are shared by all modes, so a change
 * made while one adapter mode is configured affects what the other mode's card shows.
 * A TEST shipment only ever holds MOCK facts (table constraint). At most two modes.
 * `skip` leaves a mode the caller has just derived itself.
 */
export async function rederiveTrackingAttention(
  db: Pool | PoolClient,
  shipmentId: string,
  kind: string,
  current: TrackingMode,
  skip?: TrackingMode,
) {
  const modes = new Set<TrackingMode>([current]);
  for (const row of (
    await db.query(
      `SELECT source_mode FROM gfl_tracking_refreshes WHERE shipment_id=$1
       UNION SELECT source_mode FROM gfl_shipment_tracking_attention WHERE shipment_id=$1`,
      [shipmentId],
    )
  ).rows)
    modes.add(row.source_mode as TrackingMode);
  for (const mode of modes) {
    if (mode === skip || (kind === "TEST" && mode !== "MOCK")) continue;
    const evaluated = (
      await evaluateShipmentTracking(db, [shipmentId], mode, kind as "TEST" | "LIVE", {
        includeHistory: false,
      })
    ).get(shipmentId);
    if (evaluated)
      await saveTrackingAttention(db, shipmentId, kind, mode, evaluated.attention);
  }
}

/**
 * One-time catch-up for evidence stored before the attention fact existed: evaluates, in
 * pages of one summary page of shipments, every (shipment, mode) that has refresh rows
 * and no stored fact. Idempotent; bounded by the number of tracked shipments; reads only
 * stored evidence (never a carrier). Run by `db:migrate`.
 */
export async function backfillTrackingAttention(pool: Pool): Promise<number> {
  let total = 0;
  for (;;) {
    const pending = (
      await pool.query(
        `SELECT DISTINCT r.shipment_id,r.data_kind,r.source_mode FROM gfl_tracking_refreshes r
         WHERE NOT EXISTS(SELECT 1 FROM gfl_shipment_tracking_attention a
                          WHERE a.shipment_id=r.shipment_id AND a.source_mode=r.source_mode)
         LIMIT $1`,
        [SHIPMENT_SUMMARY_MAX_IDS],
      )
    ).rows as { shipment_id: string; data_kind: string; source_mode: TrackingMode }[];
    if (!pending.length) return total;
    const groups = new Map<string, typeof pending>();
    for (const row of pending) {
      const key = `${row.data_kind}/${row.source_mode}`;
      groups.set(key, [...(groups.get(key) || []), row]);
    }
    for (const rows of groups.values())
      await transaction(pool, async (db) => {
        const evaluated = await evaluateShipmentTracking(
          db,
          rows.map((r) => r.shipment_id),
          rows[0].source_mode,
          rows[0].data_kind as "TEST" | "LIVE",
          { includeHistory: false },
        );
        for (const r of rows) {
          const e = evaluated.get(r.shipment_id);
          if (e)
            await saveTrackingAttention(db, r.shipment_id, r.data_kind, r.source_mode, e.attention);
        }
      });
    total += pending.length;
  }
}

async function captureTrackingBaseline(db: PoolClient, shipment: any) {
  if (shipment.tracking_baseline_captured) return shipment.tracking_baseline;
  const monitor = (
    await db.query(
      "SELECT m.*,sc.payload schedule_payload FROM gfl_monitors m LEFT JOIN gfl_schedule_snapshots sc ON sc.id=m.source_schedule_id AND sc.data_kind=m.data_kind WHERE m.shipment_id=$1 ORDER BY m.created_at,m.id LIMIT 1",
      [shipment.id],
    )
  ).rows[0];
  const evidence = shipment.quote_snapshot?.evidence;
  let schedule =
    evidence?.schedule ||
    monitor?.schedule_payload ||
    monitor?.legacy_snapshot?.schedule;
  let source = evidence?.schedule
    ? "ISSUED_QUOTE_SNAPSHOT"
    : "SAVED_MONITOR_EVIDENCE";
  if (!schedule && monitor?.source_search_id) {
    const search = (
      await db.query(
        "SELECT schedules FROM gfl_searches WHERE id=$1 AND data_kind=$2",
        [monitor.source_search_id, shipment.data_kind],
      )
    ).rows[0];
    const matches =
      search?.schedules.filter(
        (s: ScheduleOption) => s.id === monitor.baseline?.scheduleId,
      ) || [];
    if (matches.length === 1) {
      schedule = matches[0];
      source = "SAVED_SEARCH";
    }
  }
  let baseline = plannedTrackingBaseline(
    schedule,
    source,
    new Date(shipment.created_at).toISOString(),
  );
  // A saved single-leg monitoring baseline is a plan, never carrier confirmation.
  const m = monitor?.baseline;
  if (
    !baseline &&
    ["MOCK", "LIVE"].includes(m?.sourceMode) &&
    m?.carrierCode &&
    m.polCode === shipment.pol_code &&
    m.podCode === shipment.pod_code &&
    (m.baselineEtd || m.baselineEta)
  ) {
    baseline = {
      source: "MONITOR_BASELINE",
      recordedAt: new Date(monitor.created_at).toISOString(),
      legs: [
        {
          index: 0,
          carrierCode: m.carrierCode,
          sourceMode: m.sourceMode,
          pol: m.polCode,
          pod: m.podCode,
          vesselName: m.vesselName,
          vesselImo: m.vesselIMONumber,
          exportVoyage: m.voyage,
          service: m.carrierServiceCode,
          etd: plannedInstant(m.baselineEtd, m.baselineEtdTimezone),
          eta: plannedInstant(m.baselineEta, m.baselineEtaTimezone),
        },
      ],
      cutoffs: [],
    };
  }
  await db.query(
    "UPDATE gfl_shipments SET tracking_baseline=$2,tracking_baseline_captured=true WHERE id=$1",
    [shipment.id, baseline],
  );
  return baseline;
}

export async function refreshShipmentTracking(
  pool: Pool,
  shipmentId: string,
  actor: string,
  adapter: HapagLloydTrackingAdapter,
  options: {
    full?: boolean;
    reference?: TrackingReference;
    includeScheduleEstimates?: boolean;
  } = {},
  schedules?: HapagLloydCarrierAdapter,
) {
  const result = await transaction(pool, async (db) => {
    // Serialize manual refresh/reference/status updates on this shipment. The
    // carrier guard additionally reserves its own shared PostgreSQL quota bucket.
    const shipment = (
      await db.query(
        "SELECT * FROM gfl_shipments WHERE id=$1 AND data_kind=$2 FOR UPDATE",
        [shipmentId, dataKind()],
      )
    ).rows[0];
    if (!shipment) throw new ApiError(404, "Không tìm thấy lô hàng.");
    if (getLifecycleStatusMeta(shipment.status).isTerminal)
      throw new ApiError(
        409,
        "Lô hàng đã kết thúc; không gọi hãng để làm mới.",
      );
    if (shipment.data_kind === "TEST" && adapter.mode === "LIVE")
      throw new ApiError(409, "Dữ liệu TEST không được gọi API theo dõi LIVE.");
    const reference = validateTrackingReference(
      options.reference || shipment.tracking_references[0],
    );
    if (
      !shipment.tracking_references.some(
        (r: TrackingReference) =>
          canonicalTrackingJson(r) === canonicalTrackingJson(reference),
      )
    )
      throw new ApiError(422, "Mã theo dõi chưa được gắn vào lô hàng.");
    const duplicate = (
      await db.query(
        "SELECT id FROM gfl_shipments WHERE id<>$1 AND data_kind=$2 AND tracking_references @> $3::jsonb LIMIT 1",
        [shipmentId, shipment.data_kind, JSON.stringify([reference])],
      )
    ).rows[0];
    if (duplicate)
      throw new ApiError(
        409,
        "Mã theo dõi trùng nhiều lô hàng; cần kiểm tra trước khi liên kết.",
      );
    const before = await readShipmentTracking(db, shipmentId, adapter.mode);
    const prior = before.referenceEvidence.find(
      (r) =>
        canonicalTrackingJson(r.reference) === canonicalTrackingJson(reference),
    );
    const previous = prior?.events || [];
    const since = options.full
      ? undefined
      : previous
          .map((e) => e.createdAt)
          .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    let failure: TrackingRefreshFailure | undefined;
    let response: Omit<
      Awaited<ReturnType<HapagLloydTrackingAdapter["refresh"]>>,
      "status"
    > & { status: number | null };
    try {
      response = await adapter.refresh(reference, since);
    } catch (error) {
      if (!(error instanceof TrackingRefreshFailure)) throw error;
      failure = error;
      response = {
        raw: [],
        events: [],
        status: error.observation.httpStatus,
        receivedAt: error.observation.receivedAt,
        sourceMode: adapter.mode,
        cost: error.observation.cost,
        quota: adapter.getUsage(),
        since: since || null,
        outcome: error.observation.outcome,
        message: error.message,
      };
    }
    const accepted = response.status === 200 && response.outcome === "COMPLETE";
    const full = !since;
    const current = accepted
      ? mergeTrackingEvents(previous, response.events, full)
      : previous;
    const observedAt = accepted
      ? response.receivedAt
      : prior?.observedAt || null;
    const baseline = accepted
      ? await captureTrackingBaseline(db, shipment)
      : shipment.tracking_baseline;
    for (const e of response.events)
      await db.query(
        `INSERT INTO gfl_tracking_events(shipment_id,data_kind,source_mode,carrier_code,identity_key,provider_event_id,content_hash,milestone_key,classifier,event_time,event_offset,event_created_at,received_at,normalized,raw_payload)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(shipment_id,source_mode,carrier_code,identity_key,content_hash) DO NOTHING`,
        [
          shipmentId,
          shipment.data_kind,
          adapter.mode,
          e.carrierCode,
          e.identity,
          e.providerEventId || null,
          e.contentHash,
          e.milestoneKey,
          e.classifier,
          e.eventTime,
          e.offset,
          e.createdAt,
          e.receivedAt,
          e,
          e.raw,
        ],
      );
    const reportedMovements = trackingMovements(current);
    let estimates: TrackingScheduleEstimate[] = (prior?.estimates || []).filter(
      (estimate: TrackingScheduleEstimate) =>
        reportedMovements.filter(
          (m) => matchTrackingMovement(estimate.movement, m).matched,
        ).length === 1,
    );
    let scheduleCost: number | null = 0;
    const warnings: string[] = response.message ? [response.message] : [];
    const provisional = aggregateTrackingReferences(
      [
        ...before.referenceEvidence.filter(
          (r) =>
            canonicalTrackingJson(r.reference) !==
            canonicalTrackingJson(reference),
        ),
        {
          reference,
          events: current,
          observedAt,
          attemptedAt: response.receivedAt,
          outcome: response.outcome,
          message: response.message,
          estimates,
        },
      ],
      adapter.mode,
    );
    // Separate explicit opt-in, separate Schedules quota, at most ONE call. Its
    // failure never discards valid T&T evidence. No MOCK/LIVE cross-source link.
    if (
      accepted &&
      !provisional.ambiguous &&
      options.includeScheduleEstimates
    ) {
      try {
        const legs = compareItinerary(baseline, provisional.events),
          movements = trackingMovements(provisional.events);
        const target = legs.find(
          (l) => l.eta?.source === "TNT_PLN" && l.status !== "NOT_YET_KNOWN",
        );
        const planned = baseline?.legs.find(
          (l: PlannedTrackingLeg) => l.index === target?.legIndex,
        );
        const candidates = planned
          ? movements.filter((m) => matchTrackingMovement(planned, m).matched)
          : [];
        if (
          schedules?.getSchedulesMode() !== adapter.mode ||
          candidates.length !== 1
        )
          warnings.push(
            "Chưa đủ bằng chứng duy nhất để tra lịch tàu cùng nguồn.",
          );
        else {
          const movement = candidates[0];
          scheduleCost = adapter.mode === "LIVE" ? null : 0;
          const result = await schedules.searchVesselSchedules(
            {
              vesselIMONumber: movement.vesselImo,
              vesselName: movement.vesselName,
              carrierVoyageNumber: movement.exportVoyage,
              UNLocationCode: movement.pol,
              startDate: movement.etd?.slice(0, 10),
              endDate: movement.eta?.slice(0, 10),
            },
            { livePolicy: "REFRESH", purpose: "MANUAL" },
          );
          if (result.freshness)
            scheduleCost =
              result.freshness.origin === "NETWORK" ||
              result.freshness.refreshAttempt
                ? 1
                : 0;
          if (
            result.status === "SUCCESS" &&
            result.sourceMode === adapter.mode &&
            !result.nextPageCursor
          ) {
            const matches = result.items.flatMap((v) =>
              v.transportCalls.flatMap((d) =>
                v.transportCalls.flatMap((a) => {
                  const etd = plannedInstant(
                      d.departureDateTime,
                      d.departureTimezone,
                    ),
                    eta = plannedInstant(a.arrivalDateTime, a.arrivalTimezone);
                  const candidate = {
                    ...movement,
                    vesselName: v.vesselName,
                    vesselImo: v.vesselIMONumber,
                    pol: d.unlocode,
                    pod: a.unlocode,
                    exportVoyage: d.carrierExportVoyageNumber,
                    etd,
                    eta,
                  };
                  return a.arrivalClassifierCode === "EST" &&
                    eta &&
                    matchTrackingMovement(movement, candidate).matched
                    ? [
                        {
                          legIndex: planned!.index,
                          eta,
                          observedAt:
                            result.freshness?.fetchedAt || response.receivedAt,
                          movement: candidate,
                        },
                      ]
                    : [];
                }),
              ),
            );
            if (matches.length === 1) estimates = matches;
            else warnings.push("Lịch tàu chưa có ETA EST khớp duy nhất.");
          } else
            warnings.push("Chưa lấy được lịch tàu mới; giữ nguồn ETA hiện có.");
        }
      } catch {
        warnings.push(
          "Tra lịch tàu không thành công; giữ bằng chứng Track & Trace đã nhận.",
        );
      }
    }
    await db.query(
      "INSERT INTO gfl_tracking_refreshes(shipment_id,data_kind,source_mode,reference,full_refresh,incremental_since,received_at,http_status,config_fingerprint,current_events,schedule_estimates,outcome,message,evidence_observed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
      [
        shipmentId,
        shipment.data_kind,
        adapter.mode,
        reference,
        full,
        since || null,
        response.receivedAt,
        response.status,
        adapter.fingerprint,
        JSON.stringify(current),
        JSON.stringify(estimates),
        response.outcome,
        response.message || null,
        observedAt,
      ],
    );
    const evaluated = (
      await evaluateShipmentTracking(db, [shipmentId], adapter.mode)
    ).get(shipmentId)!;
    const assembled = evaluated.tracking;
    await saveTrackingAttention(
      db,
      shipmentId,
      shipment.data_kind,
      adapter.mode,
      evaluated.attention,
    );
    // The saved plan is captured once, by the first accepted refresh of any mode, and is
    // shared by every mode: another mode's stored fact (e.g. a cutoff that is now known
    // and past due) must follow it.
    if (!shipment.tracking_baseline_captured && baseline)
      await rederiveTrackingAttention(
        db,
        shipmentId,
        shipment.data_kind,
        adapter.mode,
        adapter.mode,
      );
    const derived = forwardTrackingStatus(
      shipment.status,
      assembled.currentEvents,
      shipment.pol_code,
      shipment.pod_code,
      shipment.tracking_references,
      expectedEquipment(shipment).count,
    );
    // DEMO observations on a LIVE record remain evidence only, never operational status.
    if (
      accepted &&
      !assembled.ambiguity &&
      derived !== shipment.status &&
      (adapter.mode === "LIVE" || shipment.data_kind === "TEST")
    ) {
      const updated = (
        await db.query(
          "UPDATE gfl_shipments SET status=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",
          [shipmentId, derived],
        )
      ).rows[0];
      await db.query(
        "INSERT INTO gfl_shipment_events(shipment_id,version,actor_id,action,snapshot,note,source) VALUES($1,$2,$3,'TRACKING_STATUS',$4,$5,'CARRIER_TNT')",
        [
          shipmentId,
          updated.version,
          actor,
          updated,
          "Trạng thái tiến lên từ sự kiện ACT của hãng; không gửi booking.",
        ],
      );
    }
    const situation = assembled.situation;
    if (accepted && changedActualEvidence(previous, current))
      situation.exceptions.push("CARRIER_DATA_CHANGED");
    const monitor = (
      await db.query(
        "SELECT * FROM gfl_monitors WHERE shipment_id=$1 ORDER BY created_at,id LIMIT 1 FOR UPDATE",
        [shipmentId],
      )
    ).rows[0];
    // PIC/quote disagreement is a derived operational attention fact, never carrier evidence.
    const carrierExceptions = situation.exceptions.filter(e=>!e.startsWith('EXPECTED_EQUIPMENT_COUNT_MISMATCH:'));
    if (accepted && monitor && carrierExceptions.length)
      await recordMonitorObservation(
        db,
        monitor,
        { status: shipment.status },
        [
          {
            tracking: current.map((e) => ({
              identity: e.identity,
              contentHash: e.contentHash,
            })),
            exceptions: carrierExceptions,
          },
        ],
        {
          kind: "TRACKING",
          status: "SCHEDULE_CHANGED",
          exceptions: carrierExceptions,
          summaryVi: situation.exceptions.includes("CARRIER_DATA_CHANGED")
            ? "dữ liệu hãng thay đổi — cần kiểm tra"
            : "Cần kiểm tra hành trình hoặc hạn hạ bãi.",
        },
        adapter.mode,
      );
    const data = {
      ...(await readShipmentTracking(db, shipmentId, adapter.mode)),
      refresh: {
        reference,
        httpStatus: response.status,
        outcome: response.outcome,
        message: response.message,
        receivedAt: response.receivedAt,
        evidenceObservedAt: observedAt,
      },
      cost: {
        tracking: response.cost,
        schedules: scheduleCost,
      },
      quota: response.quota,
      warnings,
    };
    return { data, failure };
  });
  if (result.failure)
    throw Object.assign(result.failure, { tracking: result.data });
  return result.data;
}

/** Comma-separated shipment ids of one screen; deduplicated and bounded. */
const situationIds = z
  .string()
  .transform((v) => [...new Set(v.split(",").filter(Boolean))])
  .pipe(z.array(z.uuid()).min(1).max(SHIPMENT_SUMMARY_MAX_IDS));

export function trackingRouter(
  pool: Pool,
  adapter: () => HapagLloydTrackingAdapter,
  schedules?: () => HapagLloydCarrierAdapter | undefined,
) {
  const router = express.Router();
  const id = (v: unknown) => z.uuid().parse(v);
  router.get("/shipments/:id/tracking", (req, res, next) => {
    const tracking = adapter();
    readShipmentTracking(pool, id(req.params.id), tracking.mode)
      .then((data) =>
        res
          .set("Cache-Control", "no-store")
          .json({ ...data, quota: tracking.getUsage() }),
      )
      .catch(next);
  });
  // Situations for exactly the shipments a screen shows (a list page, one monitor):
  // stored evidence only, a fixed number of queries, never a carrier call. Every id
  // must exist in the current data kind, so a hidden or foreign id is a 404.
  router.get("/shipments/tracking/situations", (req, res, next) => {
    const tracking = adapter();
    (async () => {
      const ids = situationIds.parse(req.query.ids);
      const reads = await readShipmentTrackingMany(
        pool,
        ids,
        tracking.mode,
        dataKind(),
        { includeHistory: false },
      );
      if (ids.some((shipmentId) => !reads.has(shipmentId)))
        throw new ApiError(
          404,
          "Không tìm thấy lô hàng trong chế độ dữ liệu hiện tại.",
        );
      res.set("Cache-Control", "no-store").json(
        Object.fromEntries(
          ids.map((shipmentId) => {
            const data = reads.get(shipmentId)!;
            return [
              shipmentId,
              { situation: data.situation, references: data.references },
            ];
          }),
        ),
      );
    })().catch(next);
  });
  router.put("/shipments/:id/tracking/references", async (req, res, next) => {
    try {
      const input = z
        .object({
          version: z.number().int().positive(),
          references: z
            .array(
              z
                .object({
                  carrierCode: z.literal("HLCU"),
                  kind: z.enum(["BOOKING", "BL", "EQUIPMENT"]),
                  value: z.string(),
                })
                .strict(),
            )
            .max(20),
        })
        .strict()
        .parse(req.body);
      const references = input.references.map(validateTrackingReference);
      const mode = adapter().mode;
      if (
        new Set(references.map(canonicalTrackingJson)).size !==
        references.length
      )
        throw new ApiError(422, "Mã theo dõi bị lặp.");
      const row = await transaction(pool, async (db) => {
        // Same lock ordering on all attaches prevents duplicate-reference races.
        await db.query("SELECT pg_advisory_xact_lock(741039)");
        const old = (
          await db.query(
            "SELECT * FROM gfl_shipments WHERE id=$1 AND data_kind=$2 FOR UPDATE",
            [id(req.params.id), dataKind()],
          )
        ).rows[0];
        if (!old) throw new ApiError(404, "Không tìm thấy lô hàng.");
        if (old.version !== input.version)
          throw new ApiError(
            409,
            "Lô hàng đã thay đổi; tải lại trước khi sửa.",
          );
        if (getLifecycleStatusMeta(old.status).isTerminal)
          throw new ApiError(409, "Lô hàng đã kết thúc.");
        for (const ref of references)
          if (
            (
              await db.query(
                "SELECT id FROM gfl_shipments WHERE id<>$1 AND data_kind=$2 AND tracking_references @> $3::jsonb LIMIT 1",
                [old.id, old.data_kind, JSON.stringify([ref])],
              )
            ).rowCount
          )
            throw new ApiError(409, "Mã theo dõi đã gắn với lô hàng khác.");
        const updated = (
          await db.query(
            "UPDATE gfl_shipments SET tracking_references=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",
            [old.id, JSON.stringify(references)],
          )
        ).rows[0];
        await shippingEvent(
          db,
          updated,
          res.locals.staff.id,
          "TRACKING_REFERENCES",
          "PIC gắn mã theo dõi; chưa xác nhận booking tại hãng.",
        );
        // Attached references decide which stored events count in every mode: re-derive the
        // attention fact of each mode that holds evidence, not only the adapter's mode.
        await rederiveTrackingAttention(db, old.id, old.data_kind, mode);
        return updated;
      });
      res.json(row);
    } catch (error) {
      next(error);
    }
  });
  router.post("/shipments/:id/tracking/refresh", (req, res, next) => {
    try {
      const input = z
        .object({
          full: z.boolean().default(false),
          reference: z
            .object({
              carrierCode: z.literal("HLCU"),
              kind: z.enum(["BOOKING", "BL", "EQUIPMENT"]),
              value: z.string(),
            })
            .strict()
            .optional(),
          includeScheduleEstimates: z.boolean().default(false),
        })
        .strict()
        .parse(req.body || {});
      refreshShipmentTracking(
        pool,
        id(req.params.id),
        res.locals.staff.id,
        adapter(),
        input,
        schedules?.(),
      )
        .then((data) => res.set("Cache-Control", "no-store").json(data))
        .catch((error) => {
          if (error instanceof TrackingRefreshFailure && "tracking" in error)
            res
              .set("Cache-Control", "no-store")
              .status(error.status)
              .json({
                ...(error.tracking as object),
                error: error.message,
                code: error.code,
              });
          else next(error);
        });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
