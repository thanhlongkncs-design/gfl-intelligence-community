/** Explicit operator-only synthetic adapter. Never imported by web/worker runtime. */
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction } from "./db.ts";
import { contentHash, insertCarrierEvidence } from "./carrierCatalog.ts";
import { recordHistory } from "./operations.ts";
import { baselineOf } from "./shipping.ts";
import { PORT_MAP } from "../shared/oceanDomain.ts";
import type {
  ScheduleOption,
  DemoFreightRateOffer,
  NormalizedVesselSchedule,
} from "../shared/types.ts";

const text = z.string().trim().min(1).max(500);
const port = z.string().refine((p) => Boolean(PORT_MAP[p]), "Unknown port");
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (d) =>
      Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d),
  );
const local = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  .refine(
    (d) =>
      Number.isFinite(Date.parse(d.replace(" ", "T") + ":00Z")) &&
      new Date(d.replace(" ", "T") + ":00Z")
        .toISOString()
        .slice(0, 16)
        .replace("T", " ") === d,
  );
const instant = z.iso.datetime({ offset: true });
const carrier = z.enum(["HLCU", "MAEU"]);
const equipment = z.enum(["20GP", "40GP", "40HC", "45HC"]);
const source = {
  sourceKey: text,
  providerReference: text,
  carrierCode: carrier,
  sourceMode: z.literal("MOCK"),
  sourceProvider: z
    .string()
    .regex(/^SIMULATED_(HLCU|MAEU)_(SCHEDULES|PRICES)$/),
};
const scheduleSchema = z
  .object({
    ...source,
    polCode: port,
    podCode: port,
    equipmentType: equipment,
    etdLocal: local,
    etaLocal: local,
    transitDays: z.number().int().positive(),
    vesselName: text.nullable(),
    voyageNumber: text,
    transshipmentCount: z.number().int().min(0).max(10),
    cutoffLocal: local.nullable(),
  })
  .strict();
const offerSchema = z
  .object({
    ...source,
    scheduleSourceKey: text,
    equipmentType: equipment,
    containerQuantity: z.number().int().positive(),
    unitPrice: z.number().finite().positive().max(1e12).multipleOf(0.01),
    currency: z.enum(["USD", "EUR"]),
    chargeScope: z.enum(["OCEAN_PLUS_MANDATORY_ORIGIN", "OCEAN_ONLY"]),
    validUntil: date,
  })
  .strict();
const eventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("ETA_CHANGED"),
      oldEtaLocal: local,
      newEtaLocal: local,
      observedAt: instant,
    })
    .strict(),
  z
    .object({
      type: z.literal("HISTORICAL_ALERT"),
      state: z.literal("RESOLVED"),
      observedAt: instant,
    })
    .strict(),
  z
    .object({
      type: z.literal("PROVIDER_ERROR"),
      status: z.literal(503),
      observedAt: instant,
    })
    .strict(),
]);
const scenarioSchema = z
  .object({
    scenarioId: text,
    category: text,
    customer: z
      .object({
        sourceKey: text,
        name: z.string().min(1).max(200),
        email: z.email(),
      })
      .strict(),
    rfq: z
      .object({
        sourceKey: text,
        version: z.number().int().positive(),
        subject: text,
        originalText: z.string().min(1).max(40000),
        extracted: z
          .object({
            originLocode: port,
            destinationLocode: port,
            equipment,
            quantity: z.union([
              z.literal("Not provided"),
              z.string().regex(/^[1-9]\d?$/),
            ]),
          })
          .strict(),
      })
      .strict(),
    adapterEnvelope: z
      .object({
        carrierSchedules: z
          .object({
            request: z.object({ polCode: port, podCode: port }).strict(),
            response: z
              .object({ schedules: z.array(scheduleSchema).max(100) })
              .strict(),
          })
          .strict(),
        carrierPrices: z
          .object({
            request: z
              .object({
                polCode: port,
                podCode: port,
                equipmentType: equipment,
                quantity: z.number().int().positive().nullable(),
              })
              .strict(),
            response: z
              .object({ offers: z.array(offerSchema).max(100) })
              .strict(),
          })
          .strict(),
        monitoringEvents: z.array(eventSchema).max(100),
      })
      .strict(),
    expectedChecks: z.array(text).min(1),
    expectedQuoteAllowed: z.boolean(),
  })
  .strict();
const manifestSchema = z
  .object({
    version: z.literal("gfl-api-simulation-scenarios-v1"),
    classification: z.literal(
      "SIMULATED_ADAPTER_CONTRACT_NOT_DIRECT_DB_IMPORT",
    ),
    asOf: instant,
    dataKind: z.literal("TEST"),
    sourceMode: z.literal("MOCK"),
    disclaimer: text,
    scenarios: z.array(scenarioSchema).min(1).max(100),
  })
  .strict();
export type SimulationManifest = z.infer<typeof manifestSchema>;
export function validateSimulation(value: unknown): SimulationManifest {
  const m = manifestSchema.parse(value);
  const keys = new Set<string>();
  const reserve = (key: string) => {
    if (keys.has(key)) throw new Error("Duplicate simulation source identity");
    keys.add(key);
  };
  for (const s of m.scenarios) {
    [s.scenarioId, s.customer.sourceKey, s.rfq.sourceKey].forEach(reserve);
    const e = s.rfq.extracted,
      envelope = s.adapterEnvelope;
    for (const request of [
      envelope.carrierSchedules.request,
      envelope.carrierPrices.request,
    ])
      if (
        request.polCode !== e.originLocode ||
        request.podCode !== e.destinationLocode
      )
        throw new Error("RFQ/request route mismatch");
    if (
      envelope.carrierPrices.request.equipmentType !== e.equipment ||
      envelope.carrierPrices.request.quantity !==
        (e.quantity === "Not provided" ? null : Number(e.quantity))
    )
      throw new Error("RFQ/request cargo mismatch");
    for (const row of envelope.carrierSchedules.response.schedules) {
      reserve(row.sourceKey);
      if (
        row.polCode !== e.originLocode ||
        row.podCode !== e.destinationLocode ||
        row.equipmentType !== e.equipment ||
        row.etdLocal >= row.etaLocal ||
        (row.cutoffLocal !== null && row.cutoffLocal > row.etdLocal) ||
        !row.sourceProvider.includes(row.carrierCode) ||
        !row.sourceProvider.endsWith("SCHEDULES")
      )
        throw new Error("Invalid schedule relationship");
    }
    for (const offer of envelope.carrierPrices.response.offers) {
      reserve(offer.sourceKey);
      const schedule = envelope.carrierSchedules.response.schedules.find(
        (r) => r.sourceKey === offer.scheduleSourceKey,
      );
      if (
        !schedule ||
        schedule.carrierCode !== offer.carrierCode ||
        offer.equipmentType !== e.equipment ||
        offer.containerQuantity !== envelope.carrierPrices.request.quantity ||
        !offer.sourceProvider.includes(offer.carrierCode) ||
        !offer.sourceProvider.endsWith("PRICES")
      )
        throw new Error("Invalid offer relationship");
    }
    for (const event of envelope.monitoringEvents) {
      if (
        event.type === "ETA_CHANGED" &&
        !envelope.carrierSchedules.response.schedules.some(
          (r) =>
            r.etaLocal === event.oldEtaLocal && event.newEtaLocal > r.etdLocal,
        )
      )
        throw new Error("ETA event has no matching baseline");
      if (
        event.type === "PROVIDER_ERROR" &&
        (envelope.carrierSchedules.response.schedules.length ||
          envelope.carrierPrices.response.offers.length)
      )
        throw new Error("Failed provider must not publish results");
    }
  }
  return m;
}
export async function readSimulation(
  file = new URL(
    "../seed-data/simulation/gfl_api_simulation_scenarios_v1.json",
    import.meta.url,
  ),
) {
  return validateSimulation(JSON.parse(await fs.readFile(file, "utf8")));
}
const label =
  "TEST/MOCK · mô phỏng adapter nội bộ; không phải dữ liệu hãng LIVE";
export function normalizeSimulation(m: SimulationManifest) {
  return m.scenarios.map((s) => {
    const schedules: ScheduleOption[] =
      s.adapterEnvelope.carrierSchedules.response.schedules.map((r) => {
        const pol = PORT_MAP[r.polCode],
          pod = PORT_MAP[r.podCode];
        return {
          id: r.sourceKey,
          optionLabel: s.scenarioId,
          corridorKey: `${r.polCode}-${r.podCode}`,
          carrierCode: r.carrierCode,
          carrierName: r.carrierCode === "HLCU" ? "Hapag-Lloyd" : "Maersk",
          sourceProvider: r.sourceProvider,
          sourceMode: "MOCK",
          sourceLabelVi: label,
          vesselName: r.vesselName || "",
          voyageNumber: r.voyageNumber,
          dataSource: "HISTORICAL_SNAPSHOT_DEMO",
          snapshotDate: m.asOf,
          pol,
          pod,
          etd: r.etdLocal,
          eta: r.etaLocal,
          etdTimezone: pol.timezone,
          etaTimezone: pod.timezone,
          transitDays: r.transitDays,
          transshipmentCount: r.transshipmentCount,
          motherVessel: r.vesselName || "",
          motherVoyage: r.voyageNumber,
          serviceMode: "CY/CY",
          // One aggregate synthetic itinerary, not invented intermediate calls or a real carrier service.
          legs: [
            {
              legSequence: 1,
              role: "MOTHER",
              vesselName: r.vesselName || "",
              imoNumber: "",
              voyageNumber: r.voyageNumber,
              polCode: r.polCode,
              podCode: r.podCode,
              polName: pol.name,
              podName: pod.name,
              etd: r.etdLocal,
              eta: r.etaLocal,
              etdTimezone: pol.timezone,
              etaTimezone: pod.timezone,
              transitDays: r.transitDays,
              carrierServiceCode: `TEST:${r.sourceKey}`,
              carrierServiceName:
                "Synthetic itinerary grouping (not a carrier service)",
            },
          ],
          cutOffs: [
            {
              code: "FCL",
              name: "Cutoff · synthetic",
              ...(r.cutoffLocal
                ? { timestamp: r.cutoffLocal, timezone: pol.timezone }
                : {}),
              status: r.cutoffLocal
                ? "PROVIDED_IN_SNAPSHOT"
                : "NOT_IN_SNAPSHOT",
              standardDefinition:
                "Synthetic source cutoff; no additional milestones supplied",
            },
          ],
          notes:
            "Synthetic aggregate itinerary; IMO, intermediate ports and terminals were not supplied.",
        };
      });
    const offers: DemoFreightRateOffer[] =
      s.adapterEnvelope.carrierPrices.response.offers.map((r) => {
        const schedule = schedules.find((x) => x.id === r.scheduleSourceKey)!;
        const comparable =
          r.currency === "USD" &&
          r.chargeScope === "OCEAN_PLUS_MANDATORY_ORIGIN";
        const reason = comparable
          ? ""
          : `Different currency or incomplete scope: ${r.currency} / ${r.chargeScope}`;
        return {
          id: r.sourceKey,
          scheduleId: schedule.id,
          carrierCode: r.carrierCode,
          carrierName: schedule.carrierName,
          sourceProvider: r.sourceProvider,
          sourceMode: "MOCK",
          sourceLabelVi: label,
          carrierOfferRequestReference: r.providerReference,
          polCode: schedule.pol.unlocode,
          podCode: schedule.pod.unlocode,
          productType: "QUICK_QUOTES",
          productLabel: "Quick Quotes",
          currency: r.currency,
          rateBasisLabel: "/ container",
          // Exact linked departure scope is separate from the unmodified source price expiry.
          validFrom: schedule.etd.slice(0, 10),
          validTo: schedule.etd.slice(0, 10),
          offerValidTo: r.validUntil,
          minQuantity: r.containerQuantity,
          maxQuantity: r.containerQuantity,
          isCompleteComparable: comparable,
          incomparabilityReason: reason,
          conditionsAndExclusions: [
            label,
            `Source charge scope: ${r.chargeScope}`,
            "Only the lump sum is known; ocean/origin components are not itemized. Legacy oceanFreight=0 is not a verified component price.",
          ],
          equipmentRates: {
            [r.equipmentType]: {
              equipmentType: r.equipmentType,
              currency: r.currency,
              isCompleteComparable: comparable,
              incomparabilityReason: reason,
              oceanFreight: r.chargeScope === "OCEAN_ONLY" ? r.unitPrice : 0,
              comparableUnitRate: r.unitPrice,
              charges: [
                {
                  code: "SIMULATED_LUMP_SUM",
                  name: `Synthetic total · ${r.chargeScope}`,
                  category: "OCEAN_FREIGHT",
                  amount: r.unitPrice,
                  currency: r.currency,
                  basis: "PER_CONTAINER",
                  includedInComparableTotal: true,
                  note: "Aggregate source amount; not an itemized ocean charge",
                },
              ],
            },
          },
        };
      });
    const vessels: {
      payload: NormalizedVesselSchedule;
      observedAt: string;
      raw: unknown;
    }[] = [];
    for (const schedule of schedules) {
      const base: NormalizedVesselSchedule = {
        id: schedule.id,
        carrierCode: schedule.carrierCode,
        carrierName: schedule.carrierName,
        sourceMode: "MOCK",
        sourceLabelVi: label,
        carrierServiceCode: `TEST:${schedule.id}`,
        carrierServiceName:
          "Synthetic itinerary grouping (not a carrier service)",
        isDummyVessel: !schedule.vesselName,
        vesselName: schedule.vesselName,
        transportCalls: [
          {
            transportCallReference: `${schedule.id}:POL`,
            unlocode: schedule.pol.unlocode,
            locationName: schedule.pol.name,
            carrierImportVoyageNumber: schedule.voyageNumber,
            departureDateTime: schedule.etd,
            departureTimezone: schedule.etdTimezone,
            departureClassifierCode: "PLN",
            cutOffs: schedule.cutOffs,
          },
          {
            transportCallReference: `${schedule.id}:POD`,
            unlocode: schedule.pod.unlocode,
            locationName: schedule.pod.name,
            carrierImportVoyageNumber: schedule.voyageNumber,
            arrivalDateTime: schedule.eta,
            arrivalTimezone: schedule.etaTimezone,
            arrivalClassifierCode: "PLN",
            cutOffs: [],
          },
        ],
      };
      vessels.push({
        payload: base,
        observedAt: m.asOf,
        raw: s.adapterEnvelope.carrierSchedules,
      });
      for (const event of s.adapterEnvelope.monitoringEvents)
        if (
          event.type === "ETA_CHANGED" &&
          schedule.eta === event.oldEtaLocal
        ) {
          const updated = structuredClone(base);
          updated.transportCalls[1].arrivalDateTime = event.newEtaLocal;
          updated.transportCalls[1].arrivalClassifierCode = "EST";
          vessels.push({
            payload: updated,
            observedAt: event.observedAt,
            raw: event,
          });
        }
    }
    return { scenario: s, schedules, offers, vessels };
  });
}

/** Fail closed: an explicit, local disposable simulation database and TEST process are mandatory. */
export async function assertSimulationDatabase(pool: Pool) {
  const url = new URL(pool.options.connectionString || "");
  if (
    process.env.NODE_ENV !== "test" ||
    process.env.GFL_DATA_MODE !== "TEST" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !/^\/[a-z0-9_]+_simulation_test$/.test(url.pathname) ||
    [
      "HAPAG_LLOYD_INTEGRATION_MODE",
      "HAPAG_LLOYD_SCHEDULES_MODE",
      "HAPAG_LLOYD_PRICES_MODE",
    ].some((k) => process.env[k]?.trim().toUpperCase() === "LIVE")
  )
    throw new Error(
      "Simulation requires NODE_ENV=test, TEST/MOCK and a loopback *_simulation_test database",
    );
  const actual = (await pool.query("SELECT current_database() name")).rows[0]
    .name;
  if (actual !== url.pathname.slice(1))
    throw new Error("Simulation database identity mismatch");
  const marker = (
    await pool.query(
      "SELECT shobj_description(oid,'pg_database') marker FROM pg_database WHERE datname=current_database()",
    )
  ).rows[0]?.marker;
  if (marker !== "gfl:disposable-api-simulation-v1")
    throw new Error(
      "Simulation requires an explicitly marked disposable database",
    );
  for (const table of [
    "customers",
    "rfqs",
    "shipments",
    "schedule_snapshots",
    "rate_offers",
    "contacts",
    "bookings",
    "monitors",
    "searches",
    "quotes",
    "vessel_publications",
    "carrier_quotations",
  ])
    if (
      (
        await pool.query(
          `SELECT 1 FROM gfl_${table} WHERE data_kind='LIVE' LIMIT 1`,
        )
      ).rowCount
    )
      throw new Error("Simulation database contains LIVE records");
}
export async function importSimulation(
  pool: Pool,
  value: unknown,
  options: { applyChecksum?: string; failAfterCatalog?: boolean } = {},
) {
  const m = validateSimulation(value),
    normalized = normalizeSimulation(m),
    checksum = contentHash(m);
  await assertSimulationDatabase(pool);
  const report = {
    version: m.version,
    normalizerVersion: "gfl-api-simulation-import-v1",
    normalizedChecksum: contentHash(normalized),
    checksum,
    scenarios: m.scenarios.length,
    schedules: normalized.reduce((n, x) => n + x.schedules.length, 0),
    offers: normalized.reduce((n, x) => n + x.offers.length, 0),
  };
  return transaction(pool, async (db) => {
    // Same lock as the existing importer; imports never race with a different fixture family.
    await db.query("SELECT pg_advisory_xact_lock(741032)");
    const previous = (
      await db.query("SELECT * FROM gfl_import_manifests WHERE version=$1", [
        m.version,
      ])
    ).rows[0];
    if (
      previous &&
      (previous.checksum !== checksum ||
        contentHash(previous.source_archive) !== checksum ||
        previous.reconciliation.normalizerVersion !==
          report.normalizerVersion ||
        previous.reconciliation.normalizedChecksum !==
          report.normalizedChecksum)
    )
      throw new Error(
        "Imported simulation version cannot change (source or normalization drift)",
      );
    if (!options.applyChecksum)
      return { ...report, dryRun: true, alreadyImported: Boolean(previous) };
    if (options.applyChecksum !== checksum)
      throw new Error("Apply requires the checksum from a reviewed dry run");
    if (previous) return { ...report, dryRun: false, alreadyImported: true };
    const identities: Record<string, { customerId: string; rfqId: string }> =
      {};
    for (const { scenario: s, schedules, offers, vessels } of normalized) {
      const customerId = randomUUID(),
        rfqId = randomUUID(),
        contactId = randomUUID();
      identities[s.scenarioId] = { customerId, rfqId };
      const origin = (key: string) => `${m.version}:${key}`;
      const customer = (
        await db.query(
          "INSERT INTO gfl_customers(id,name,notes,data_kind,fixture_origin) VALUES($1,$2,$3,'TEST',$4) RETURNING *",
          [customerId, s.customer.name, label, origin(s.customer.sourceKey)],
        )
      ).rows[0];
      await recordHistory(db, "customer", customer, null);
      await db.query(
        "INSERT INTO gfl_contacts(id,customer_id,name,email,data_kind,fixture_origin) VALUES($1,$2,$3,$4,'TEST',$5)",
        [
          contactId,
          customerId,
          s.customer.name,
          s.customer.email,
          origin(s.customer.sourceKey) + ":contact",
        ],
      );
      const e = s.rfq.extracted;
      const extracted = {
        ...e,
        customerName: s.customer.name,
        originRaw: e.originLocode,
        destinationRaw: e.destinationLocode,
        commodity: "Not provided",
        cargoReadyDate: "Not provided",
        etdFrom: "Not provided",
        etdTo: "Not provided",
        latestEta: "Not provided",
        maxTransshipments: "Not provided",
        priority: "Not provided",
        serviceMode: "Not provided",
      };
      const rfq = (
        await db.query(
          "INSERT INTO gfl_rfqs(id,customer_id,contact_id,subject,original_text,status,extracted,version,data_kind,fixture_origin) VALUES($1,$2,$3,$4,$5,'SAVED',$6,$7,'TEST',$8) RETURNING *",
          [
            rfqId,
            customerId,
            contactId,
            s.rfq.subject,
            s.rfq.originalText,
            extracted,
            s.rfq.version,
            origin(s.rfq.sourceKey),
          ],
        )
      ).rows[0];
      // Only the supplied version exists; do not fabricate a prior revision snapshot.
      await recordHistory(db, "rfq", rfq, null);
      for (const item of schedules)
        await insertCarrierEvidence(db, "schedule_snapshots", {
          key: origin(item.id),
          originalId: item.id,
          provider: item.sourceProvider,
          mode: "MOCK",
          dataKind: "TEST",
          payload: item,
          raw: s.adapterEnvelope.carrierSchedules,
          context: {
            dataset: m.version,
            scenarioId: s.scenarioId,
            providerReference:
              s.adapterEnvelope.carrierSchedules.response.schedules.find(
                (r) => r.sourceKey === item.id,
              )!.providerReference,
          },
          publishedAt: m.asOf,
        });
      for (const item of offers)
        await insertCarrierEvidence(db, "rate_offers", {
          key: origin(item.id),
          originalId: item.id,
          provider: item.sourceProvider,
          mode: "MOCK",
          dataKind: "TEST",
          payload: item,
          raw: s.adapterEnvelope.carrierPrices,
          context: {
            dataset: m.version,
            scenarioId: s.scenarioId,
            sourceScheduleKey: item.scheduleId,
          },
          publishedAt: m.asOf,
        });
      for (const [i, v] of vessels.entries())
        await insertCarrierEvidence(db, "vessel_publications", {
          key: origin(`${v.payload.id}:publication:${i}`),
          originalId: v.payload.id,
          provider: schedules.find((r) => r.id === v.payload.id)!
            .sourceProvider,
          mode: "MOCK",
          dataKind: "TEST",
          payload: v.payload,
          raw: v.raw,
          context: {
            dataset: m.version,
            scenarioId: s.scenarioId,
            syntheticServiceGrouping: true,
          },
          publishedAt: v.observedAt,
        });
      for (const event of s.adapterEnvelope.monitoringEvents)
        if (event.type === "HISTORICAL_ALERT") {
          const baseline = baselineOf(schedules[0]),
            monitorId = randomUUID(),
            observationId = randomUUID();
          const result = {
            recordId: monitorId,
            status: "CHECK_REQUIRED",
            tone: "warning",
            summaryVi:
              "Imported resolved synthetic historical alert; original change details were not supplied.",
            legacy: event,
          };
          await db.query(
            "INSERT INTO gfl_monitors(id,customer_id,rfq_id,baseline,state,data_kind,source,fixture_origin,target_kind,legacy_snapshot) VALUES($1,$2,$3,$4,'CLOSED','TEST','TEST_FIXTURE',$5,'ITINERARY',$6)",
            [
              monitorId,
              customerId,
              rfqId,
              baseline,
              origin(s.scenarioId) + ":history",
              event,
            ],
          );
          await db.query(
            "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode,created_at) VALUES($1,$2,1,$3,$4,$5,$6,'MOCK',$7)",
            [
              observationId,
              monitorId,
              contentHash(event),
              baseline,
              JSON.stringify([]),
              result,
              event.observedAt,
            ],
          );
          await db.query(
            "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result,state,created_at) VALUES($1,$2,$3,1,$4,$5,'RESOLVED',$6)",
            [
              randomUUID(),
              monitorId,
              observationId,
              contentHash(result),
              result,
              event.observedAt,
            ],
          );
        }
    }
    if (options.failAfterCatalog)
      throw new Error("Injected simulation transaction failure");
    await db.query(
      "INSERT INTO gfl_import_manifests(version,checksum,reconciliation,source_archive) VALUES($1,$2,$3,$4)",
      [m.version, checksum, { ...report, identities }, m],
    );
    return { ...report, dryRun: false, alreadyImported: false };
  });
}
