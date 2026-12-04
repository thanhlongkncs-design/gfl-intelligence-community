/**
 * Shared deterministic T&T seed for browser specs: stored MOCK refresh evidence (the rows a manual
 * refresh writes) for a tracked shipment, an untracked one, a finished one and a no-plan one, plus
 * a Monitoring row. Every run seeds its own uniquely tagged records, so specs never depend on the
 * order in which other specs ran.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { openDatabase } from "../backend/db.ts";
import { normalizeTrackingEvents, trackingMovements, type TrackingBaseline } from "../shared/tracking.ts";

export const booking = { carrierCode: "HLCU", kind: "BOOKING", value: "97000003" } as const;
export const container = { carrierCode: "HLCU", kind: "EQUIPMENT", value: "EXREF000013" } as const;

export async function seed(project: string) {
  const pool = openDatabase(process.env.TEST_DATABASE_URL!);
  try {
    const raw = JSON.parse(
      await readFile(new URL("../tests/fixtures/synthetic-carrier/track-trace-booking.json", import.meta.url), "utf8"),
    );
    const observed = new Date().toISOString();
    const events = await normalizeTrackingEvents(raw, "MOCK", observed);
    const baseline: TrackingBaseline = {
      source: "ISSUED_QUOTE_SNAPSHOT",
      recordedAt: observed,
      legs: trackingMovements(events).map((m, index) => ({
        index,
        carrierCode: m.carrierCode,
        sourceMode: m.sourceMode,
        pol: m.pol,
        pod: m.pod,
        vesselName: m.vesselName,
        vesselImo: m.vesselImo,
        exportVoyage: m.exportVoyage,
        etd: m.etd,
        eta: m.eta,
      })),
      cutoffs: [],
    };
    const customer = (await pool.query("SELECT id FROM gfl_customers WHERE data_kind='TEST' ORDER BY name LIMIT 1")).rows[0].id;
    const tracked = randomUUID(),
      untracked = randomUUID(),
      tag = `${project}-${tracked.slice(0, 6)}`;
    // Unique booking per run: the server refuses a reference shared by two shipments.
    const ref = { ...booking, value: `E2E${tracked.slice(0, 8).toUpperCase()}` };
    const docEvents = events.map((e) => ({
      ...e,
      documentReferences: e.documentReferences.map((d) =>
        d.documentReferenceType === "BKG" ? { ...d, documentReferenceValue: ref.value } : d,
      ),
    }));
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,tracking_references,tracking_baseline,tracking_baseline_captured) VALUES($1,$2,$3,'VNHPH','SAJED','IN_TRANSIT','TEST',$4,$5,true),($6,$2,$7,'VNSGN','NLRTM','BOOKED','TEST','[]',NULL,true)",
      [tracked, customer, `T&T ${tag}`, JSON.stringify([ref, { ...container, value: `SYNU${tracked.slice(0, 7).toUpperCase().replace(/[^A-Z0-9]/g, "0")}` }]), JSON.stringify(baseline), untracked, `Chưa gắn mã ${tag}`],
    );
    // A finished shipment with a reference: visible evidence, no refresh, no edits.
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,tracking_references,tracking_baseline_captured) VALUES($1,$2,$3,'VNHPH','DEHAM','COMPLETED','TEST',$4,true)",
      [randomUUID(), customer, `Đã kết thúc ${tag}`, JSON.stringify([{ ...booking, value: `END${tracked.slice(0, 8).toUpperCase()}` }])],
    );
    await pool.query(
      "INSERT INTO gfl_tracking_refreshes(shipment_id,data_kind,source_mode,reference,full_refresh,received_at,http_status,config_fingerprint,current_events,schedule_estimates,outcome,evidence_observed_at) VALUES($1,'TEST','MOCK',$2,true,$3,200,'e2e-seed',$4,'[]','COMPLETE',$3)",
      [tracked, JSON.stringify(ref), observed, JSON.stringify(docEvents)],
    );
    // No verified plan (no baseline), carrier events only: POD plans shown as attributed rows.
    const noPlan = randomUUID();
    const noPlanRef = { ...booking, value: `NP${noPlan.slice(0, 8).toUpperCase()}` };
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,tracking_references,tracking_baseline_captured) VALUES($1,$2,$3,'VNHPH','SAJED','BOOKED','TEST',$4,true)",
      [noPlan, customer, `Chưa có kế hoạch ${tag}`, JSON.stringify([noPlanRef])],
    );
    await pool.query(
      "INSERT INTO gfl_tracking_refreshes(shipment_id,data_kind,source_mode,reference,full_refresh,received_at,http_status,config_fingerprint,current_events,schedule_estimates,outcome,evidence_observed_at) VALUES($1,'TEST','MOCK',$2,true,$3,200,'e2e-seed',$4,'[]','COMPLETE',$3)",
      [
        noPlan,
        JSON.stringify(noPlanRef),
        observed,
        JSON.stringify(
          events.map((e) => ({
            ...e,
            documentReferences: e.documentReferences.map((d) =>
              d.documentReferenceType === "BKG" ? { ...d, documentReferenceValue: noPlanRef.value } : d,
            ),
          })),
        ),
      ],
    );
    // Monitoring row linked to the tracked shipment (Monitoring reuses the compact situation card).
    const monitor = randomUUID();
    await pool.query(
      "INSERT INTO gfl_monitors(id,shipment_id,baseline,data_kind,source,target_kind,customer_id) VALUES($1,$2,$3,'TEST','STAFF_INPUT','SHIPMENT',$4)",
      [monitor, tracked, JSON.stringify({ carrierCode: "", vesselName: "", polCode: "VNHPH", podCode: "SAJED" }), customer],
    );
    return { tracked, untracked, tag, ref, noPlan, monitor };
  } finally {
    await pool.end();
  }
}
