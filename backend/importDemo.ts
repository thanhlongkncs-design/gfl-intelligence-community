/** Explicit operator import. This module/manifest is never used by request or worker startup. */
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.ts";
import { contentHash, insertCarrierEvidence } from "./carrierCatalog.ts";
import { recordHistory } from "./operations.ts";
import { saveSearch, createQuote } from "./quotations.ts";
import { createShipment, baselineOf } from "./shipping.ts";
import { z } from "zod";
import { extractedSchema } from "./operationsSchema.ts";
import { matchApplicableRateForSchedule } from "../shared/oceanDomain.ts";

export async function readDemoManifest(
  file = new URL("../seed-data/gfl-demo-v1.json", import.meta.url),
) {
  return validateDemoManifest(JSON.parse(await fs.readFile(file, "utf8")));
}
function validateDemoManifest(m: any) {
  if (
    !/^gfl-demo-v1$|^gfl-browser-v1:[a-f0-9]{64}$/.test(m.version) ||
    !m.scheduleSets ||
    !Array.isArray(m.rfqs) ||
    !Array.isArray(m.monitors)
  )
    throw new Error("Unsupported import manifest");
  for (const list of [
    ...Object.values(m.scheduleSets),
    m.offers,
    m.normalizedOffers,
    m.vessels,
    m.quotations,
    m.alerts,
    m.historicalAlerts,
    m.pointToPoint,
    m.vesselResponses,
    m.priceResponses,
  ])
    if (!Array.isArray(list)) throw new Error("Incomplete import manifest");
  const visit = (v: any): void => {
    if (!v || typeof v !== "object") return;
    if (
      v.sourceMode === "LIVE" ||
      v.data_kind === "LIVE" ||
      v.dataKind === "LIVE"
    )
      throw new Error("Synthetic import cannot contain LIVE records");
    for (const x of Object.values(v)) visit(x);
  };
  visit(m);
  for (const list of [
    m.rfqs,
    m.monitors,
    ...Object.values(m.scheduleSets),
    m.offers,
    m.normalizedOffers,
  ] as any[][]) {
    const ids = new Set();
    for (const item of list) {
      if (!item.id || ids.has(item.id))
        throw new Error("Missing or duplicate original identity");
      ids.add(item.id);
    }
  }
  for (const r of m.rfqs) {
    z.string().trim().min(1).max(200).parse(r.companyName);
    z.string().min(1).max(500).parse(r.subject);
    z.string().max(40000).parse(r.emailBody);
    if (r.senderName) z.string().trim().min(1).max(200).parse(r.senderName);
    if (r.senderEmail) z.email().max(254).parse(r.senderEmail);
    z.enum(["UNANALYZED", "ANALYZED", "SAVED"]).parse(r.status);
    extractedSchema.parse(r.extracted);
  }
  for (const x of m.monitors)
    if (
      !["BOOKING_RECORD", "SAVED_ITINERARY", "ROUTE_REQUIREMENT"].includes(
        x.type,
      ) ||
      (x.type === "BOOKING_RECORD" && !x.customerName)
    )
      throw new Error("Invalid legacy target");
  return m;
}
export async function importDemo(
  pool: Pool,
  options: { dryRun?: boolean; manifest?: any; failAfter?: string } = {},
) {
  if (
    process.env.GFL_DATA_MODE !== "TEST" ||
    process.env.NODE_ENV === "production"
  )
    throw new Error("Import requires explicit non-production TEST mode");
  const m = validateDemoManifest(
    options.manifest ?? (await readDemoManifest()),
  );
  const browser = m.version.startsWith("gfl-browser-v1:");
  const checksum = contentHash(m);
  const report = {
    version: m.version,
    checksum,
    requiresReconciliation: browser,
    rfqs: m.rfqs.length,
    customers: new Set(
      [
        ...m.rfqs.map((r: any) => r.companyName),
        ...m.monitors.map((r: any) => r.customerName),
      ].filter(Boolean),
    ).size,
    scheduleVersions: Object.values(m.scheduleSets).reduce(
      (n: number, a: any) => n + a.length,
      0,
    ),
    offers: m.offers.length + m.normalizedOffers.length,
    vessels: m.vessels.length,
    carrierQuotations: m.quotations.length,
    legacyMonitors: m.monitors.length,
    alerts: new Set([...m.alerts, ...m.historicalAlerts].map((a: any) => a.id))
      .size,
  };
  return transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(741032)");
    const previous = (
      await db.query(
        "SELECT checksum FROM gfl_import_manifests WHERE version=$1",
        [m.version],
      )
    ).rows[0];
    if (previous && previous.checksum !== checksum)
      throw new Error("An imported manifest version cannot change");
    if (options.dryRun) return { ...report, dryRun: true };
    const customerIds = new Map<string, string>();
    for (const name of new Set<string>(
      [
        ...m.rfqs.map((r: any) => r.companyName),
        ...m.monitors.map((r: any) => r.customerName),
      ].filter(Boolean),
    )) {
      const origin =
        !browser && m.rfqs.some((r: any) => r.companyName === name)
          ? `smart-requests:customer:${name}`
          : `${m.version}:customer:${name}`;
      await db.query(
        "INSERT INTO gfl_customers(id,name,data_kind,fixture_origin) VALUES($1,$2,'TEST',$3) ON CONFLICT(fixture_origin) DO NOTHING",
        [randomUUID(), name, origin],
      );
      customerIds.set(
        name,
        (
          await db.query(
            "SELECT id FROM gfl_customers WHERE fixture_origin=$1",
            [origin],
          )
        ).rows[0].id,
      );
    }
    for (const r of m.rfqs) {
      const customer = customerIds.get(r.companyName),
        contactOrigin = `${browser ? m.version : "smart-requests"}:contact:${r.id}`;
      let contact: string | null = null;
      if (r.senderName && r.senderName !== "Not provided") {
        await db.query(
          "INSERT INTO gfl_contacts(id,customer_id,name,email,data_kind,fixture_origin) VALUES($1,$2,$3,$4,'TEST',$5) ON CONFLICT(fixture_origin) DO NOTHING",
          [
            randomUUID(),
            customer,
            r.senderName,
            r.senderEmail || "",
            contactOrigin,
          ],
        );
        contact = (
          await db.query(
            "SELECT id FROM gfl_contacts WHERE fixture_origin=$1",
            [contactOrigin],
          )
        ).rows[0].id;
      }
      const row = (
        await db.query(
          "INSERT INTO gfl_rfqs(id,customer_id,contact_id,subject,original_text,status,extracted,data_kind,fixture_origin) VALUES($1,$2,$3,$4,$5,$6,$7,'TEST',$8) ON CONFLICT(fixture_origin) DO NOTHING RETURNING *",
          [
            randomUUID(),
            customer,
            contact,
            r.subject,
            r.emailBody,
            r.status,
            r.extracted,
            `${browser ? m.version : "smart-requests"}:rfq:${r.id}`,
          ],
        )
      ).rows[0];
      if (row) await recordHistory(db, "rfq", row, null);
    }
    for (const [variant, rows] of Object.entries(m.scheduleSets) as [
      string,
      any[],
    ][]) {
      for (const s of rows)
        await insertCarrierEvidence(db, "schedule_snapshots", {
          key: `${m.version}:schedule:${variant}:${s.id}`,
          originalId: s.id,
          provider: s.sourceProvider,
          mode: "MOCK",
          dataKind: "TEST",
          variant:
            variant === "normalized"
              ? browser
                ? "legacy-browser"
                : "current"
              : variant,
          payload: variant === "normalized" ? s : { ...s, sourceMode: "MOCK" },
          raw: {
            original: s,
            provider:
              variant === "normalized"
                ? m.pointToPoint.find((p: any) => p._fixtureId === s.id)
                : undefined,
          },
          context: { dataset: m.version, representation: variant },
        });
    }
    for (const [variant, rows] of [
      ["original", m.offers],
      ["current", m.normalizedOffers],
    ] as [string, any[]][]) {
      for (const o of rows)
        await insertCarrierEvidence(db, "rate_offers", {
          key: `${m.version}:offer:${variant}:${o.id}`,
          originalId: o.id,
          provider: o.sourceProvider,
          mode: "MOCK",
          dataKind: "TEST",
          variant,
          payload: { ...o, sourceMode: "MOCK" },
          raw: {
            original: o,
            provider: m.priceResponses.filter(
              (p: any) =>
                p.request.placeOfReceipt.locode === o.polCode &&
                p.request.placeOfDelivery.locode === o.podCode,
            ),
          },
          context: { dataset: m.version },
        });
    }
    for (const v of m.vessels)
      await insertCarrierEvidence(db, "vessel_publications", {
        key: `${m.version}:vessel:${v.carrierServiceCode}:${v.vesselIMONumber}`,
        originalId: v.id,
        provider: v.sourceProvider || "HLCU",
        mode: "MOCK",
        dataKind: "TEST",
        payload: v,
        raw: m.vesselResponses,
        context: { dataset: m.version },
      });
    for (const q of m.quotations)
      await insertCarrierEvidence(db, "carrier_quotations", {
        key: `${m.version}:carrier-quotation:${q.sourceOfferId}`,
        originalId: q.payload.quotationNumber,
        provider: "HLCU",
        mode: "MOCK",
        dataKind: "TEST",
        payload: q.payload,
        context: {
          dataset: m.version,
          offerId: q.offerId,
          sourceOfferId: q.sourceOfferId,
        },
      });
    if (options.failAfter === "catalog")
      throw new Error("Injected import failure");
    // Keep B2/B3 fixture identities. Creation joins this transaction, never issues a draft.
    if (!browser) {
      const rfq = (
        await db.query(
          "SELECT * FROM gfl_rfqs WHERE fixture_origin='smart-requests:rfq:REQ-2026-104'",
        )
      ).rows[0];
      if (
        rfq &&
        !(
          await db.query(
            "SELECT id FROM gfl_quotes WHERE fixture_origin='b2:quote:sample'",
          )
        ).rowCount
      ) {
        const filters = {
          ...m.plannerPreset,
          polCode: rfq.extracted.originLocode,
          podCode: rfq.extracted.destinationLocode,
          equipmentType: rfq.extracted.equipment,
          containerQuantity: Number(rfq.extracted.quantity),
          maxTransshipments: 1,
          serviceMode: "CY/CY",
          priority: "SHORTEST_TRANSIT",
        };
        let search = (
          await db.query(
            "SELECT * FROM gfl_searches WHERE fixture_origin='b2:search:sample'",
          )
        ).rows[0];
        if (!search) {
          const id = randomUUID();
          await saveSearch(
            db,
            {
              id,
              rfqId: rfq.id,
              rfqVersion: rfq.version,
              filters: filters as any,
              schedules: m.scheduleSets.normalized,
              offers: m.normalizedOffers,
              context: {
                configFingerprint: "TEST-fixture",
                pol: filters.polCode,
                pod: filters.podCode,
                equipmentType: filters.equipmentType,
                containerQuantity: filters.containerQuantity,
              },
            },
            null,
            "b2:search:sample",
          );
          search = (
            await db.query("SELECT * FROM gfl_searches WHERE id=$1", [id])
          ).rows[0];
        }
        const s = search.schedules.find((s: any) =>
          matchApplicableRateForSchedule(
            s,
            search.filters,
            search.offers,
            search.schedules,
          ),
        );
        if (s)
          await createQuote(
            db,
            {
              searchId: search.id,
              scheduleId: s.id,
              customerId: rfq.customer_id,
            },
            null,
            "b2:quote:sample",
          );
      }
      const customer = rfq?.customer_id;
      if (
        customer &&
        !(
          await db.query(
            "SELECT id FROM gfl_shipments WHERE fixture_origin='b3:standalone'",
          )
        ).rowCount
      ) {
        const s = m.scheduleSets.normalized.find(
          (s: any) =>
            s.carrierCode === "HLCU" &&
            s.pol.unlocode === "VNHPH" &&
            s.pod.unlocode === "DEHAM",
        );
        await createShipment(
          db,
          {
            customerId: customer,
            reference: "TEST standalone shipment",
            bookingReference: "TEST-MANUAL-BOOKING",
            quoteRevisionId: null,
            polCode: "VNHPH",
            podCode: "DEHAM",
            cargo: "TEST fixture — no carrier booking submitted",
            baseline: s ? baselineOf(s) : undefined,
          },
          null,
          "b3:standalone",
        );
      }
      const issued = (
        await db.query(
          "SELECT r.id FROM gfl_quote_revisions r JOIN gfl_quotes q ON q.id=r.quote_id WHERE q.fixture_origin='b2:quote:sample' AND r.issued_at IS NOT NULL ORDER BY revision DESC LIMIT 1",
        )
      ).rows[0];
      if (
        issued &&
        !(
          await db.query(
            "SELECT id FROM gfl_shipments WHERE fixture_origin='b3:quote-linked'",
          )
        ).rowCount
      )
        await createShipment(
          db,
          {
            customerId: customer,
            reference: "TEST quote-linked shipment",
            bookingReference: "",
            quoteRevisionId: issued.id,
            polCode: "VNHPH",
            podCode: "DEHAM",
            cargo: "TEST issued quotation link",
          },
          null,
          "b3:quote-linked",
        );
    }
    const monitorIds = new Map<string, string>();
    for (const r of m.monitors) {
      const origin = `${m.version}:monitor:${r.id}`;
      let mon = (
        await db.query("SELECT * FROM gfl_monitors WHERE fixture_origin=$1", [
          origin,
        ])
      ).rows[0];
      if (!mon) {
        const customerId = customerIds.get(r.customerName),
          id = randomUUID();
        let shipmentId = null;
        if (r.type === "BOOKING_RECORD") {
          const bid = randomUUID(),
            sid = randomUUID();
          await db.query(
            "INSERT INTO gfl_bookings(id,customer_id,reference,data_kind,fixture_origin) VALUES($1,$2,$3,'TEST',$4)",
            [
              bid,
              customerId,
              r.bookingReference,
              `${m.version}:booking:${r.id}`,
            ],
          );
          const ship = (
            await db.query(
              "INSERT INTO gfl_shipments(id,customer_id,booking_id,reference,pol_code,pod_code,status,data_kind,fixture_origin) VALUES($1,$2,$3,$4,$5,$6,$7,'TEST',$8) RETURNING *",
              [
                sid,
                customerId,
                bid,
                r.referenceCode || r.id,
                r.polCode,
                r.podCode,
                r.lifecycleStatus,
                `${m.version}:shipment:${r.id}`,
              ],
            )
          ).rows[0];
          await db.query(
            "INSERT INTO gfl_shipment_events(shipment_id,version,action,snapshot,note,source) VALUES($1,1,'LEGACY_IMPORTED',$2,'Imported synthetic history; original timestamps retained in snapshot.','TEST_SEED')",
            [sid, { ...ship, legacy: r }],
          );
          shipmentId = sid;
        }
        const baseline =
          r.type === "ROUTE_REQUIREMENT"
            ? {
                polCode: r.polCode,
                podCode: r.podCode,
                etdFrom: r.etdFrom,
                etdTo: r.etdTo,
                latestEta: r.latestEta,
                maxTransshipments: r.maxTransshipments,
                carrierCode: r.carrierCode,
                initialSchedules: m.scheduleSets.previous,
              }
            : r.schedule
              ? baselineOf(r.schedule)
              : {
                  carrierCode: r.carrierCode || "",
                  vesselName: r.vesselName || "",
                  polCode: r.polCode,
                  podCode: r.podCode,
                  baselineEtd: r.etd,
                  baselineEta: r.eta,
                };
        const state = ["COMPLETED", "CANCELLED", "CLOSED"].includes(
          r.lifecycleStatus,
        )
          ? "CLOSED"
          : r.activeStatus === "PAUSED"
            ? "PAUSED"
            : "ACTIVE";
        mon = (
          await db.query(
            "INSERT INTO gfl_monitors(id,shipment_id,customer_id,baseline,state,data_kind,source,fixture_origin,target_kind,legacy_snapshot) VALUES($1,$2,$3,$4,$5,'TEST',$9,$6,$7,$8) RETURNING *",
            [
              id,
              shipmentId,
              customerId,
              baseline,
              state,
              origin,
              r.type === "BOOKING_RECORD"
                ? "SHIPMENT"
                : r.type === "ROUTE_REQUIREMENT"
                  ? "ROUTE_REQUIREMENT"
                  : "ITINERARY",
              r,
              browser ? "STAFF_INPUT" : "TEST_FIXTURE",
            ],
          )
        ).rows[0];
      }
      monitorIds.set(r.id, mon.id);
    }
    for (const a of new Map(
      [...m.historicalAlerts, ...m.alerts].map((a: any) => [a.id, a]),
    ).values() as Iterable<any>) {
      const mon = monitorIds.get(a.monitoringRecordId);
      if (!mon) throw new Error("Unresolved alert target");
      const key = contentHash({ manifest: m.version, legacyAlertId: a.id });
      const observation =
        (
          await db.query(
            "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) SELECT $1,id,1,$2,baseline,$3,$4,'MOCK' FROM gfl_monitors WHERE id=$5 ON CONFLICT(monitor_id,baseline_version,source_mode,source_hash) DO NOTHING RETURNING *",
            [
              randomUUID(),
              key,
              JSON.stringify(
                m.scheduleSets.updated || m.scheduleSets.normalized,
              ),
              { status: "IMPORTED", legacy: a, summaryVi: a.shortChangeText },
              mon,
            ],
          )
        ).rows[0] ||
        (
          await db.query(
            "SELECT * FROM gfl_observations WHERE monitor_id=$1 AND baseline_version=1 AND source_hash=$2",
            [mon, key],
          )
        ).rows[0];
      await db.query(
        "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result,state) VALUES($1,$2,$3,1,$4,$5,$6) ON CONFLICT(monitor_id,baseline_version,result_hash) DO NOTHING",
        [
          randomUUID(),
          mon,
          observation.id,
          key,
          { status: "IMPORTED", summaryVi: a.shortChangeText, legacy: a },
          a.status === "RESOLVED"
            ? "RESOLVED"
            : a.reviewStatus === "REVIEWED"
              ? "REVIEWED"
              : "OPEN",
        ],
      );
    }
    await db.query(
      "INSERT INTO gfl_import_manifests(version,checksum,reconciliation,source_archive) VALUES($1,$2,$3,$4) ON CONFLICT(version) DO NOTHING",
      [m.version, checksum, report, JSON.stringify(m.sourceArchive ?? m)],
    );
    return { ...report, dryRun: false };
  });
}

/** Browser exports are untrusted TEST inputs, imported under their own namespace, never merged by name. */
export async function readLegacyBrowserExport(file: URL) {
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  if (
    raw.exportVersion !== "gfl-browser-v1" ||
    !raw.storage ||
    typeof raw.storage !== "object"
  )
    throw new Error("Unsupported browser export");
  const allowed = new Set([
    "gfl_ocean_smart_requests_v2",
    "gfl_ocean_monitoring_records_v4",
    "gfl_ocean_operational_alerts_v4",
    "gfl.customerQuote.markupPerContainer",
  ]);
  if (Object.keys(raw.storage).some((k) => !allowed.has(k)))
    throw new Error("Unexpected browser export key");
  const decode = (key: string) => {
    const value = raw.storage[key];
    if (value === undefined || value === null) return [];
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (!Array.isArray(parsed))
      throw new Error("Invalid browser export collection");
    return parsed;
  };
  const rfqs = decode("gfl_ocean_smart_requests_v2"),
    monitors = decode("gfl_ocean_monitoring_records_v4"),
    alerts = decode("gfl_ocean_operational_alerts_v4");
  for (const r of rfqs)
    if (!r.id || !r.companyName || !r.subject || !r.extracted)
      throw new Error(
        "Browser RFQ needs explicit customer/contact reconciliation",
      );
  const schedules = monitors
    .filter((r: any) => r.schedule)
    .map((r: any) => ({
      ...r.schedule,
      sourceMode: r.schedule.sourceMode || "MOCK",
    }));
  const sets: Record<string, any[]> = { normalized: [] };
  for (const r of monitors)
    if (r.schedule)
      sets["legacy-" + r.id] = [
        { ...r.schedule, sourceMode: r.schedule.sourceMode || "MOCK" },
      ];
  const unique = new Map<string, any>();
  for (const s of schedules) {
    if (unique.has(s.id) && contentHash(unique.get(s.id)) !== contentHash(s))
      throw new Error(
        "Ambiguous browser schedule version; reconcile before import",
      );
    unique.set(s.id, s);
  }
  sets.normalized = [...unique.values()];
  return validateDemoManifest({
    version: "gfl-browser-v1:" + contentHash(raw),
    sourceArchive: raw,
    rfqs,
    monitors,
    alerts,
    historicalAlerts: [],
    scheduleSets: sets,
    offers: [],
    normalizedOffers: [],
    vessels: [],
    quotations: [],
    pointToPoint: [],
    vesselResponses: [],
    priceResponses: [],
    plannerPreset: {},
  });
}
