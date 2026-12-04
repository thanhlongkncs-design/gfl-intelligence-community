import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import {
  importDemo,
  readDemoManifest,
  readLegacyBrowserExport,
} from "../backend/importDemo.ts";
import {
  PostgresCarrierCatalog,
  insertCarrierEvidence,
  contentHash,
} from "../backend/carrierCatalog.ts";
import { createQuote, saveSearch } from "../backend/quotations.ts";
import { claimJob, processJob, runOnce } from "../backend/monitorWorker.ts";
import { detectScheduleChange } from "../shared/scheduleMonitoring.ts";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";
import { commercialDecisionFixture } from "../tests/fixtures/core.ts";
import { demoShiftDaysFor, shiftDateText } from "../backend/carriers/demoPlannerData.ts";

const catalogTables = [
  "schedule_snapshots",
  "vessel_publications",
  "rate_offers",
  "carrier_quotations",
];
test("Database-first migration, reconciliation and authenticated database authority", async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  const location = new URL(url);
  assert.ok(
    location.pathname.endsWith("_test") &&
      ["localhost", "127.0.0.1"].includes(location.hostname),
  );
  Object.assign(process.env, {
    DATABASE_URL: url,
    NODE_ENV: "test",
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    SESSION_SECRET: "conversion-test-session-secret-32-characters",
    APP_ORIGIN: "http://127.0.0.1",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false",
    OPENAI_API_KEY: "",
    GEMINI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url),
    other = openDatabase(url),
    m = await readDemoManifest();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gfl-baseline-"));
  let application: any,
    server: any,
    base = "";
  t.after(async () => {
    if (server) {
      await new Promise<void>((r) => server.close(() => r()));
      await application.close();
    }
    await other.end();
    await pool.end();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  for (const name of (await fs.readdir("backend/migrations")).filter(
    (n) => n < "006",
  ))
    await fs.copyFile(
      path.join("backend/migrations", name),
      path.join(directory, name),
    );
  await migrate(pool, pathToFileURL(directory + "/"));
  const user = randomUUID(),
    customer = randomUUID(),
    rfq = randomUUID(),
    search = randomUUID();
  await pool.query(
    "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
    [
      user,
      "conversion@gfl.test",
      await bcrypt.hash("conversion-test-password", 12),
    ],
  );
  const original = m.rfqs.find((r: any) => r.id === "REQ-2026-104");
  await pool.query(
    "INSERT INTO gfl_customers(id,name,notes,data_kind,fixture_origin,version) VALUES($1,'staff-renamed customer','staff note','TEST',$2,3)",
    [customer, `smart-requests:customer:${original.companyName}`],
  );
  await pool.query(
    "INSERT INTO gfl_rfqs(id,customer_id,subject,original_text,status,extracted,data_kind,fixture_origin,version) VALUES($1,$2,'staff-preserved RFQ',$3,'SAVED',$4,'TEST','smart-requests:rfq:REQ-2026-104',3)",
    [rfq, customer, original.emailBody, original.extracted],
  );
  // The seeded demo window follows the MOCK demo timeline (demoPlannerData.ts).
  const demoShift = demoShiftDaysFor();
  const filters = {
    ...buildInitialPlannerSearchFilters(),
    ...Object.fromEntries(
      Object.entries(m.plannerPreset).map(([k, v]) => [k, typeof v === "string" ? shiftDateText(v, demoShift) : v]),
    ),
    polCode: original.extracted.originLocode,
    podCode: original.extracted.destinationLocode,
    equipmentType: original.extracted.equipment,
    containerQuantity: Number(original.extracted.quantity),
  };
  const snapshot = (
    await pool.query("SELECT * FROM gfl_rfqs WHERE id=$1", [rfq])
  ).rows[0];
  await pool.query(
    "INSERT INTO gfl_searches(id,rfq_id,rfq_version,rfq_snapshot,filters,context,schedules,offers,data_kind,fixture_origin) VALUES($1,$2,3,$3,$4,$5,$6,$7,'TEST','b2:search:sample')",
    [
      search,
      rfq,
      snapshot,
      filters,
      {
        configFingerprint: "historic",
        pol: filters.polCode,
        pod: filters.podCode,
      },
      JSON.stringify(m.scheduleSets.normalized),
      JSON.stringify(m.normalizedOffers),
    ],
  );
  const quote = await createQuote(
    pool,
    {
      searchId: search,
      customerId: customer,
      scheduleId: m.scheduleSets.normalized[0].id,
    },
    user,
    "b2:quote:sample",
  );
  await pool.query(
    "UPDATE gfl_quote_revisions SET issued_at=clock_timestamp(),issued_by=$1 WHERE id=$2",
    [user, quote.revision.id],
  );
  const history = async () => {
    const out: any = {};
    for (const table of [
      "gfl_customers",
      "gfl_rfqs",
      "gfl_searches",
      "gfl_quotes",
      "gfl_quote_revisions",
      "gfl_quote_events",
    ])
      out[table] = (
        await pool.query(`SELECT row_to_json(t) v FROM ${table} t ORDER BY id`)
      ).rows;
    return out;
  };
  const baseline = await history();
  await t.test(
    "forward migrations preserve existing IDs, edited records and immutable history",
    async () => {
      await migrate(pool);
      // 019 adds an empty source list to existing RFQs. Every pre-existing
      // column and all immutable snapshots/events must remain byte-for-byte.
      assert.deepEqual(await history(), {
        ...baseline,
        gfl_rfqs: baseline.gfl_rfqs.map(({ v }: { v: object }) => ({
          v: { ...v, attachment_ids: [] },
        })),
      });
      for (const table of ["gfl_chat_threads", "gfl_chat_messages", "gfl_ai_attachments"])
        assert.equal((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count, "0");
      await assert.rejects(
        pool.query(
          "UPDATE gfl_quote_revisions SET notes='tamper' WHERE id=$1",
          [quote.revision.id],
        ),
        (e: any) => e.code === "23514",
      );
    },
  );
  await t.test(
    "dry run and injected failure leave the complete graph unchanged",
    async () => {
      const before = await history();
      const report = await importDemo(pool, { dryRun: true });
      assert.equal(report.scheduleVersions, 47);
      assert.equal(report.dryRun, true);
      await assert.rejects(
        importDemo(pool, { failAfter: "catalog" }),
        /Injected/,
      );
      assert.deepEqual(await history(), before);
      for (const name of catalogTables)
        assert.equal(
          (await pool.query(`SELECT count(*) FROM gfl_${name}`)).rows[0].count,
          "0",
        );
    },
  );
  await t.test(
    "independent concurrent imports reconcile every source representation and preserve staff edits",
    async () => {
      const [a, b] = await Promise.all([importDemo(pool), importDemo(other)]);
      assert.deepEqual(a, b);
      assert.deepEqual(
        (
          await pool.query(
            "SELECT source_archive FROM gfl_import_manifests WHERE version=$1",
            [m.version],
          )
        ).rows[0].source_archive,
        m,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT name,notes,version FROM gfl_customers WHERE id=$1",
            [customer],
          )
        ).rows[0].name,
        "staff-renamed customer",
      );
      for (const [name, count] of [
        ["schedule_snapshots", 47],
        ["vessel_publications", 3],
        ["rate_offers", 16],
        ["carrier_quotations", 5],
      ] as const)
        assert.equal(
          Number(
            (await pool.query(`SELECT count(*) FROM gfl_${name}`)).rows[0]
              .count,
          ),
          count,
        );
      const schedules = (
        await pool.query("SELECT * FROM gfl_schedule_snapshots")
      ).rows;
      for (const [variant, items] of Object.entries(m.scheduleSets) as [
        string,
        any[],
      ][]) {
        for (const item of items) {
          const row = schedules.find(
            (r) =>
              r.origin_key === `${m.version}:schedule:${variant}:${item.id}`,
          );
          assert.ok(row);
          assert.equal(row.original_id, item.id);
          assert.equal(row.source_mode, "MOCK");
          assert.deepEqual(row.raw_payload.original, item);
          assert.deepEqual(
            row.payload,
            variant === "normalized" ? item : { ...item, sourceMode: "MOCK" },
          );
        }
      }
      const rawPtp = schedules
        .filter((r) => r.variant === "current")
        .flatMap((r) =>
          r.raw_payload.provider ? [r.raw_payload.provider] : [],
        );
      assert.deepEqual(
        rawPtp.sort((a, b) => a._fixtureId.localeCompare(b._fixtureId)),
        [...m.pointToPoint].sort((a: any, b: any) =>
          a._fixtureId.localeCompare(b._fixtureId),
        ),
      );
      assert.deepEqual(
        (
          await pool.query(
            "SELECT payload FROM gfl_rate_offers WHERE variant='current' ORDER BY original_id",
          )
        ).rows.map((r) => r.payload),
        [...m.normalizedOffers].sort((a: any, b: any) =>
          a.id.localeCompare(b.id),
        ),
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_monitors WHERE fixture_origin LIKE 'gfl-demo-v1:monitor:%'",
          )
        ).rows[0].count,
        "8",
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_monitors WHERE target_kind='ROUTE_REQUIREMENT'",
          )
        ).rows[0].count,
        "1",
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_alerts WHERE result->>'status'='IMPORTED'",
          )
        ).rows[0].count,
        "5",
      );
      const preserved = await history();
      await importDemo(pool);
      assert.deepEqual(await history(), preserved);
      assert.deepEqual(
        (await history()).gfl_quote_revisions.find(
          (r: any) => r.v.id === quote.revision.id,
        ),
        baseline.gfl_quote_revisions.find(
          (r: any) => r.v.id === quote.revision.id,
        ),
      );
      await assert.rejects(
        importDemo(pool, {
          manifest: { ...m, version: m.version, rfqs: [...m.rfqs].reverse() },
        }),
        /cannot change/,
      );
      await assert.rejects(
        importDemo(pool, {
          manifest: {
            ...m,
            normalizedOffers: [
              { ...m.normalizedOffers[0], sourceMode: "LIVE" },
            ],
          },
        }),
        /LIVE/,
      );
    },
  );
  const staff = (() => {
    let cookie = "",
      csrf = "";
    return async (route: string, method = "GET", body?: any) => {
      const response = await fetch(base + "/api/" + route, {
        method,
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: process.env.APP_ORIGIN!,
          "X-CSRF-Token": csrf,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.headers.get("set-cookie"))
        cookie = response.headers.get("set-cookie")!.split(";")[0];
      const data = await response.json();
      if (data.csrfToken) csrf = data.csrfToken;
      return { status: response.status, data };
    };
  })();
  const start = async () => {
    const { createApplication } = await import("../backend/server.ts");
    application = await createApplication();
    server = createServer(application.app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  };
  const stop = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await application.close();
    server = null;
  };
  await start();
  await staff("auth/session");
  assert.equal(
    (
      await staff("auth/login", "POST", {
        email: "conversion@gfl.test",
        password: "conversion-test-password",
      })
    ).status,
    200,
  );
  await t.test(
    "schedule-only HTTP discovery persists provenance without quantity or prices",
    async () => {
      const result = await staff("carriers/schedules/search", "POST", {
        filters: {
          ...filters,
          maxTransshipments: 2,
          containerQuantity: undefined,
        },
        livePolicy: "CACHE_ONLY",
      });
      assert.equal(result.status, 200);
      assert.ok(result.data.schedules.length);
      assert.ok(result.data.provenanceId);
      const saved = (
        await pool.query("SELECT * FROM gfl_searches WHERE id=$1", [
          result.data.provenanceId,
        ])
      ).rows[0];
      assert.deepEqual(saved.schedules, result.data.schedules);
      assert.deepEqual(saved.offers, []);
      assert.equal(saved.filters.maxTransshipments, 2);
      assert.equal(saved.filters.etdFrom, filters.etdFrom);
      assert.equal(saved.filters.containerQuantity, undefined);
      assert.equal(saved.context.containerQuantity, undefined);
      assert.equal(saved.data_kind, "TEST");
      assert.ok(
        result.data.schedules.every((s: any) => s.sourceMode === "MOCK"),
      );
      const forbiddenQuote = await staff("operations/quotes", "POST", {
        searchId: result.data.provenanceId,
        scheduleId: result.data.schedules[0].id,
        customerId: customer,
      });
      assert.equal(forbiddenQuote.status, 422);
      assert.match(forbiddenQuote.data.error, /Không có giá phù hợp/);
    },
  );
  await t.test(
    "schedule-only evidence retains exact partial RFQ identity and rejects stale or mismatched links",
    async () => {
      const partial = await staff("operations/requests", "POST", {
        customerId: customer,
        subject: "Synthetic route discovery without quantity",
        emailBody: "Synthetic RFQ: route known, quantity not provided.",
        status: "SAVED",
        extracted: { ...original.extracted, quantity: "Not provided" },
      });
      assert.equal(partial.status, 201);
      const input = {
        filters: {
          ...filters,
          maxTransshipments: 2,
          containerQuantity: undefined,
          cargoGrossWeightKg: original.extracted.cargoWeightKg
            ? Number(original.extracted.cargoWeightKg)
            : undefined,
        },
        rfqId: partial.data.id,
        rfqVersion: partial.data.version,
        livePolicy: "CACHE_ONLY",
      };
      const result = await staff("carriers/schedules/search", "POST", input);
      assert.equal(result.status, 200);
      const saved = (
        await pool.query("SELECT * FROM gfl_searches WHERE id=$1", [
          result.data.provenanceId,
        ])
      ).rows[0];
      assert.equal(saved.rfq_id, partial.data.id);
      assert.equal(saved.rfq_version, partial.data.version);
      assert.deepEqual(saved.rfq_snapshot.extracted, partial.data.extracted);
      assert.equal(saved.filters.maxTransshipments, 2);
      assert.equal(saved.filters.containerQuantity, undefined);
      assert.deepEqual(saved.offers, []);
      const count = async () =>
        (await pool.query("SELECT count(*) FROM gfl_searches")).rows[0].count;
      const before = await count();
      assert.equal(
        (
          await staff("carriers/schedules/search", "POST", {
            ...input,
            rfqVersion: 999,
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await staff("carriers/schedules/search", "POST", {
            ...input,
            filters: { ...input.filters, polCode: "VNSGN" },
          })
        ).status,
        422,
      );
      assert.equal(
        (
          await staff("carriers/schedules/search", "POST", {
            ...input,
            rfqId: "invalid",
          })
        ).status,
        400,
      );
      const nonInteger = await staff("operations/requests", "POST", {
        customerId: customer,
        subject: "Synthetic unconfirmed cargo quantity",
        emailBody: "Synthetic RFQ with an unconfirmed fractional count.",
        status: "SAVED",
        extracted: { ...original.extracted, quantity: "1.5" },
      });
      assert.equal(nonInteger.status, 201);
      assert.equal(
        (
          await staff("carriers/schedules/search", "POST", {
            ...input,
            rfqId: nonInteger.data.id,
            rfqVersion: nonInteger.data.version,
            filters: { ...input.filters, containerQuantity: 1 },
          })
        ).status,
        422,
      );
      assert.equal(await count(), before);
    },
  );
  await t.test("customer quotation pins the selected offer and refuses invalid or expired selections", async () => {
    const fixture = commercialDecisionFixture(Date.now() - 2 * 86_400_000);
    const [schedule, otherSchedule] = fixture.schedules;
    const [quick, otherQuick] = fixture.offers;
    const validTo = new Date(Date.now() + 86_400_000).toISOString();
    const liveQuick = { ...quick, offerValidTo: validTo };
    const spot = {
      ...liveQuick, id: `${quick.id}-SPOT`, productType: "QUICK_QUOTES_SPOT" as const,
      productLabel: "Quick Quotes Spot" as const,
    };
    const expiredSpot = { ...spot, id: `${spot.id}-expired`, offerValidTo: quick.offerValidTo };
    const otherSpot = { ...otherQuick, id: `${otherQuick.id}-SPOT`, productType: spot.productType, productLabel: spot.productLabel, offerValidTo: validTo };
    const searchId = randomUUID();
    const criteria = { ...fixture.filters, quoteProductFilter: "ALL" as const };
    const saved = {
      id: searchId, filters: criteria,
      context: { configFingerprint: "test-pick", pol: criteria.polCode, pod: criteria.podCode },
      schedules: [schedule, otherSchedule], offers: [liveQuick, spot, expiredSpot, otherSpot],
    };
    await saveSearch(pool, saved, user);
    const body = { searchId, scheduleId: schedule.id, customerId: customer };
    const quoteCount = async () => Number((await pool.query("SELECT count(*) FROM gfl_quotes WHERE search_id=$1", [searchId])).rows[0].count);
    for (const offerId of [liveQuick.id, expiredSpot.id, otherSpot.id, "unrecognized-offer"]) {
      const result = await staff("operations/quotes", "POST", {
        ...body, offerSelection: { productType: "QUICK_QUOTES_SPOT", offerId },
      });
      assert.equal(result.status, 422, offerId);
    }
    assert.equal(await quoteCount(), 0);

    const defaultDraft = await staff("operations/quotes", "POST", body);
    const spotDraft = await staff("operations/quotes", "POST", { ...body, offerSelection: { productType: "QUICK_QUOTES_SPOT", offerId: spot.id } });
    assert.equal(defaultDraft.status, 201, JSON.stringify(defaultDraft.data));
    assert.equal(spotDraft.status, 201, JSON.stringify(spotDraft.data));
    assert.equal((await staff(`operations/quotes/${defaultDraft.data.id}`)).data.evidence.offer.id, liveQuick.id);
    assert.equal((await staff(`operations/quotes/${spotDraft.data.id}`)).data.evidence.offer.id, spot.id);
    assert.equal(await quoteCount(), 2);

    const quickOnlyId = randomUUID();
    await saveSearch(pool, { ...saved, id: quickOnlyId, filters: { ...criteria, quoteProductFilter: "QUICK_QUOTES" } }, user);
    const wrongProduct = await staff("operations/quotes", "POST", {
      ...body, searchId: quickOnlyId, offerSelection: { productType: "QUICK_QUOTES_SPOT", offerId: spot.id },
    });
    assert.equal(wrongProduct.status, 422);
  });
  await t.test(
    "SQL publications drive Planner, monitoring and source-bound quotations without rebuild",
    async () => {
      const before = await staff("carriers/search", "POST", {
        filters,
        rfqId: rfq,
        rfqVersion: 3,
      });
      assert.equal(before.status, 200);
      assert.ok(before.data.schedules.length);
      const selected = before.data.schedules.find(
        (s: any) => s.carrierCode === "HLCU",
      );
      const changed = {
        ...selected,
        notes: "Changed by PostgreSQL evidence ingestion",
      };
      await insertCarrierEvidence(other, "schedule_snapshots", {
        key: "conversion:new-publication",
        originalId: changed.id,
        provider: changed.sourceProvider,
        mode: "MOCK",
        dataKind: "TEST",
        payload: changed,
      });
      const next = await staff("carriers/search", "POST", {
        filters,
        rfqId: rfq,
        rfqVersion: 3,
      });
      assert.equal(
        next.data.schedules.find((s: any) => s.id === changed.id).notes,
        changed.notes,
      );
      assert.equal(
        (
          await pool.query("SELECT schedules FROM gfl_searches WHERE id=$1", [
            before.data.provenanceId,
          ])
        ).rows[0].schedules.find((s: any) => s.id === selected.id).notes,
        selected.notes,
      );
      const mon = await staff("operations/monitoring", "POST", {
        searchId: next.data.provenanceId,
        scheduleId: changed.id,
        customerId: customer,
      });
      assert.equal(mon.status, 201);
      assert.equal(mon.data.source_search_id, next.data.provenanceId);
      const wrongCustomer = (
        await pool.query("SELECT id FROM gfl_customers WHERE id<>$1 LIMIT 1", [
          customer,
        ])
      ).rows[0].id;
      assert.equal(
        (
          await staff("operations/monitoring", "POST", {
            searchId: next.data.provenanceId,
            scheduleId: changed.id,
            customerId: wrongCustomer,
          })
        ).status,
        422,
      );
      await assert.rejects(
        pool.query("UPDATE gfl_monitors SET customer_id=$1 WHERE id=$2", [
          wrongCustomer,
          mon.data.id,
        ]),
        (e: any) => e.code === "23514",
      );

      const quick = m.normalizedOffers.find(
        (o: any) =>
          o.carrierCode === "HLCU" && o.productType === "QUICK_QUOTES",
      );
      // Two explicit steps; the account identity is never accepted from the browser.
      assert.equal(
        (
          await staff("carriers/quotations/prepare", "POST", {
            offerId: quick.id,
            customerIdentifier: "synthetic@gfl.test",
          })
        ).status,
        400,
      );
      const prepared = await staff("carriers/quotations/prepare", "POST", {
        offerId: quick.id,
      });
      assert.equal(prepared.status, 200);
      assert.equal(prepared.data.items[0].productType, "QUICK_QUOTES");
      const confirmed = await staff("carriers/quotations/confirm", "POST", {
        confirmationId: prepared.data.confirmation.id,
      });
      assert.equal(confirmed.status, 201);
      assert.equal(confirmed.data.items[0].sourceMode, "MOCK");
      // A used confirmation never replays; a new review of the same offer only warns.
      assert.equal(
        (
          await staff("carriers/quotations/confirm", "POST", {
            confirmationId: prepared.data.confirmation.id,
          })
        ).status,
        409,
      );
      const again = await staff("carriers/quotations/prepare", "POST", {
        offerId: quick.id,
      });
      assert.equal(again.status, 200);
      assert.equal(again.data.previousAttempts[0].status, "CREATED");
      assert.equal(
        again.data.previousAttempts[0].quotation.quotationNumber,
        confirmed.data.items[0].quotationNumber,
      );
      assert.equal(
        (
          await staff("carriers/quotations/prepare", "POST", {
            offerId: quick.carrierOfferRequestReference,
          })
        ).status,
        422,
      );
      assert.equal(
        (await staff("carriers/quotations/create", "POST", {})).status,
        404,
      );
      await stop();
      await start();
      assert.equal((await staff("operations/monitoring")).status, 200);
      assert.equal(
        (
          await staff("carriers/search", "POST", { filters })
        ).data.schedules.find((s: any) => s.id === changed.id).notes,
        changed.notes,
      );
    },
  );
  await t.test(
    "route-only changes create route alerts, deduplicate and never require a vessel",
    async () => {
      const created = await staff("operations/monitoring", "POST", {
        targetKind: "ROUTE_REQUIREMENT",
        customerId: customer,
        criteria: {
          polCode: "VNHPH",
          podCode: "DEHAM",
          latestEta: "2026-12-31",
        },
      });
      assert.equal(created.status, 201);
      const mon = created.data;
      assert.equal("vesselName" in mon.baseline, false);
      await staff(`operations/monitoring/${mon.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      await runOnce(pool);
      let history = (await staff(`operations/monitoring/${mon.id}/history`))
        .data;
      assert.equal(history.observations.length, 1);
      assert.equal(history.alerts.length, 0);
      const source = m.scheduleSets.normalized.find(
        (s: any) => s.pol.unlocode === "VNHPH" && s.pod.unlocode === "DEHAM",
      );
      await insertCarrierEvidence(other, "schedule_snapshots", {
        key: "conversion:new-route-option",
        originalId: "CONVERSION-NEW-ROUTE",
        provider: source.sourceProvider,
        mode: "MOCK",
        dataKind: "TEST",
        payload: { ...source, id: "CONVERSION-NEW-ROUTE" },
      });
      await insertCarrierEvidence(other, "schedule_snapshots", {
        key: "conversion:new-route-option-b",
        originalId: "CONVERSION-NEW-ROUTE-B",
        provider: source.sourceProvider,
        mode: "MOCK",
        dataKind: "TEST",
        payload: { ...source, id: "CONVERSION-NEW-ROUTE-B" },
      });
      await staff(`operations/monitoring/${mon.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      await runOnce(pool);
      history = (await staff(`operations/monitoring/${mon.id}/history`)).data;
      assert.equal(history.alerts.length, 2);
      assert.equal(history.alerts[0].result.status, "NEW_MATCHING_SCHEDULE");
      await staff(`operations/monitoring/${mon.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      await runOnce(pool);
      assert.equal(
        (await staff(`operations/monitoring/${mon.id}/history`)).data.alerts
          .length,
        2,
      );
      assert.ok(
        !(await staff("operations/shipments")).data.some(
          (s: any) => s.id === mon.shipment_id,
        ),
      );
    },
  );
  await t.test(
    "missing vessel baseline remains CHECK_REQUIRED; historical terminal alerts remain retained",
    async () => {
      const created = await staff("operations/monitoring", "POST", {
        baseline: {
          carrierCode: "HLCU",
          vesselName: "",
          polCode: "VNHPH",
          podCode: "DEHAM",
        },
      });
      assert.equal(created.status, 201);
      await staff(`operations/monitoring/${created.data.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      await runOnce(pool);
      assert.equal(
        (await staff(`operations/monitoring/${created.data.id}/history`)).data
          .observations[0].result.status,
        "CHECK_REQUIRED",
      );
      const historical = (
        await pool.query(
          "SELECT a.*,m.state monitor_state,s.status FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id JOIN gfl_shipments s ON s.id=m.shipment_id WHERE a.result->'legacy'->>'id'='ALT-MON-BOOK-03-ETA'",
        )
      ).rows[0];
      assert.equal(historical.status, "COMPLETED");
      assert.equal(historical.monitor_state, "CLOSED");
    },
  );
  await t.test(
    "legacy observation hashes and staff alert history are reused after conversion",
    async () => {
      const s = m.scheduleSets.normalized.find(
        (s: any) =>
          s.carrierCode === "HLCU" &&
          s.vesselName === "EXAMPLE VOYAGER AK" &&
          s.pol.unlocode === "VNHPH",
      );
      const baseline = {
        carrierCode: "HLCU",
        carrierServiceCode: "FE3",
        vesselName: s.vesselName,
        vesselIMONumber: "9801016",
        voyage: s.voyageNumber,
        polCode: s.pol.unlocode,
        podCode: s.pod.unlocode,
        baselineEta: "2026-11-25 15:00",
        baselineEtaTimezone: "UTC+1",
      };
      const created = await staff("operations/monitoring", "POST", {
        baseline,
      });
      assert.equal(created.status, 201);
      const id = created.data.id;
      const result = detectScheduleChange(
        { ...baseline, recordId: id },
        m.vessels,
      );
      assert.ok(["DELAYED", "SCHEDULE_CHANGED"].includes(result.status));
      const observation = randomUUID(),
        alert = randomUUID();
      await pool.query(
        "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) VALUES($1,$2,1,'old-insertion-order-hash',$3,$4,$5,'MOCK')",
        [observation, id, baseline, JSON.stringify(m.vessels), result],
      );
      await pool.query(
        "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result) VALUES($1,$2,$3,1,'old-result-order-hash',$4)",
        [alert, id, observation, result],
      );
      await staff(`operations/monitoring/${id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      await runOnce(pool);
      const h = (await staff(`operations/monitoring/${id}/history`)).data;
      assert.equal(h.observations.length, 1);
      assert.equal(h.observations[0].id, observation);
      assert.equal(h.alerts.length, 1);
      assert.equal(h.alerts[0].id, alert);
    },
  );
  await t.test(
    "browser export import is namespaced, repeatable, archived and never fabricates staff verification",
    async () => {
      const file = path.join(directory, "browser-export.json");
      const archive = {
        exportVersion: "gfl-browser-v1",
        storage: {
          gfl_ocean_smart_requests_v2: JSON.stringify(m.rfqs),
          gfl_ocean_monitoring_records_v4: JSON.stringify(m.monitors),
          gfl_ocean_operational_alerts_v4: JSON.stringify(m.alerts),
          "gfl.customerQuote.markupPerContainer": "50",
        },
      };
      await fs.writeFile(file, JSON.stringify(archive));
      const legacy = await readLegacyBrowserExport(pathToFileURL(file));
      const dry = await importDemo(pool, { manifest: legacy, dryRun: true });
      assert.equal(dry.requiresReconciliation, true);
      const before = (
        await pool.query("SELECT name FROM gfl_customers WHERE id=$1", [
          customer,
        ])
      ).rows[0];
      const catalogBefore = await new PostgresCarrierCatalog(
        pool,
        "TEST",
      ).schedules();
      await importDemo(pool, { manifest: legacy });
      assert.deepEqual(
        await new PostgresCarrierCatalog(pool, "TEST").schedules(),
        catalogBefore,
      );
      const ids = (
        await pool.query(
          "SELECT id FROM gfl_rfqs WHERE fixture_origin LIKE $1 ORDER BY id",
          [legacy.version + ":%"],
        )
      ).rows;
      assert.equal(ids.length, 4);
      await importDemo(other, { manifest: legacy });
      assert.deepEqual(
        (
          await pool.query(
            "SELECT id FROM gfl_rfqs WHERE fixture_origin LIKE $1 ORDER BY id",
            [legacy.version + ":%"],
          )
        ).rows,
        ids,
      );
      assert.deepEqual(
        (
          await pool.query("SELECT name FROM gfl_customers WHERE id=$1", [
            customer,
          ])
        ).rows[0],
        before,
      );
      assert.deepEqual(
        (
          await pool.query(
            "SELECT source_archive FROM gfl_import_manifests WHERE version=$1",
            [legacy.version],
          )
        ).rows[0].source_archive,
        archive,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_rfqs WHERE fixture_origin LIKE $1 AND confirmations<>'{}'::jsonb",
            [legacy.version + ":%"],
          )
        ).rows[0].count,
        "0",
      );
      await fs.writeFile(
        file,
        JSON.stringify({
          ...archive,
          storage: { ...archive.storage, SESSION_SECRET: "do-not-import" },
        }),
      );
      await assert.rejects(
        readLegacyBrowserExport(pathToFileURL(file)),
        /Unexpected/,
      );
    },
  );
  await t.test(
    "catalog lock/outage returns errors without embedded fallback and recovers",
    async () => {
      const blocker = await other.connect();
      await blocker.query(
        "BEGIN;LOCK TABLE gfl_schedule_snapshots IN ACCESS EXCLUSIVE MODE",
      );
      try {
        const before = Date.now();
        const failed = await staff("carriers/search", "POST", { filters });
        assert.equal(failed.data.schedules.length, 0);
        assert.equal(failed.data.hasPartialFailure, true);
        assert.ok(Date.now() - before < 10000);
        assert.ok(
          failed.data.scheduleDiagnostics.some(
            (d: any) => d.status === "ERROR",
          ),
        );
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
      }
      assert.ok(
        (await staff("carriers/search", "POST", { filters })).data.schedules
          .length,
      );
    },
  );

  await t.test(
    "empty PostgreSQL application has authenticated empty workflows and cannot borrow another database",
    async () => {
      const adminUrl = new URL(url);
      adminUrl.pathname = "/postgres";
      const admin = openDatabase(adminUrl.toString());
      const name =
        "gfl_conversion_empty_" +
        randomUUID().replaceAll("-", "").slice(0, 10) +
        "_test";
      const emptyUrl = new URL(url);
      emptyUrl.pathname = "/" + name;
      await admin.query("CREATE DATABASE " + name);
      const emptyPool = openDatabase(emptyUrl.toString());
      let emptyApp: any, emptyServer: any;
      try {
        await migrate(emptyPool);
        await emptyPool.query(
          "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
          [
            randomUUID(),
            "empty@gfl.test",
            await bcrypt.hash("empty-test-password", 12),
          ],
        );
        const previous = process.env.DATABASE_URL;
        process.env.DATABASE_URL = emptyUrl.toString();
        try {
          const { createApplication } = await import("../backend/server.ts");
          emptyApp = await createApplication();
        } finally {
          process.env.DATABASE_URL = previous;
        }
        emptyServer = createServer(emptyApp.app);
        await new Promise<void>((r) => emptyServer.listen(0, "127.0.0.1", r));
        const origin = `http://127.0.0.1:${emptyServer.address().port}`;
        let cookie = "",
          csrf = "";
        const call = async (route: string, method = "GET", body?: any) => {
          const r = await fetch(origin + "/api/" + route, {
            method,
            headers: {
              Cookie: cookie,
              Origin: process.env.APP_ORIGIN!,
              "Content-Type": "application/json",
              "X-CSRF-Token": csrf,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          if (r.headers.get("set-cookie"))
            cookie = r.headers.get("set-cookie")!.split(";")[0];
          const data = await r.json();
          if (data.csrfToken) csrf = data.csrfToken;
          return { status: r.status, data };
        };
        assert.equal((await call("operations/requests")).status, 401);
        await call("auth/session");
        assert.equal(
          (
            await call("auth/login", "POST", {
              email: "empty@gfl.test",
              password: "empty-test-password",
            })
          ).status,
          200,
        );
        for (const collection of [
          "customers",
          "requests",
          "quotes",
          "shipments",
          "monitoring",
          "alerts",
        ]) {
          const response = await call("operations/" + collection);
          assert.equal(response.status, 200);
          assert.deepEqual(response.data, []);
        }
        const response = await call("carriers/search", "POST", { filters });
        assert.equal(response.status, 200);
        assert.deepEqual(response.data.schedules, []);
        assert.deepEqual(response.data.offers, []);
        assert.equal(
          (await call("operations/copilot/context", "POST", { rfqId: rfq }))
            .status,
          404,
        );
        for (const name of catalogTables)
          assert.equal(
            (await emptyPool.query(`SELECT count(*) FROM gfl_${name}`)).rows[0]
              .count,
            "0",
          );
        assert.ok(
          (await staff("carriers/search", "POST", { filters })).data.schedules
            .length,
        );
      } finally {
        if (emptyServer)
          await new Promise<void>((r) => emptyServer.close(() => r()));
        await emptyApp?.close();
        await emptyPool.end();
        await admin.query("DROP DATABASE " + name);
        await admin.end();
      }
    },
  );
});
