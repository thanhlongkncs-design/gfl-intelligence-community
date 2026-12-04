/**
 * B2 — LIVE readiness across real PostgreSQL + HTTP with a loopback carrier stub
 * (synthetic headers, no keys, never a Hapag-Lloyd host). Covers migration 008,
 * the explicit manual LIVE schedule check, quota/cache/dedup across two staff
 * sessions, the authorized 60 s gap, 0 calls on automatic loads, the explicit
 * connection probe and "so với lần tra trước".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import bcrypt from "bcryptjs";
import os from "node:os";
import path from "node:path";
import { openDatabase, migrate, transaction } from "../backend/db.ts";
import { recordMonitorObservation } from "../backend/monitorWorker.ts";
import { insertCarrierEvidence } from "../backend/carrierCatalog.ts";
import { normalizeHapagOfferResponse } from "../backend/carriers/hapagLloydPricesAdapter.ts";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";
import { b2PointToPoint, b2PricesResponse, b2VesselSchedule, B2_MOTHER, syntheticCarrierFixture, rebasePilot } from "../tests/fixtures/b2Live.ts";

const DAY = 86_400_000;
const departure = new Date(Date.parse(`${new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10)}T20:00:00Z`));

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw));
  });

test("B2 LIVE readiness over PostgreSQL/HTTP with a stubbed carrier", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith("_test"));
  const calls = { prices: 0, routes: 0, vessels: 0 };
  let pricesStatus = 200;
  let vesselDelayHours = 48;
  const carrier = createServer(async (req, res) => {
    // Only synthetic credentials ever reach the stub.
    assert.equal(req.headers["x-ibm-client-id"], "SYNTHETIC-CLIENT");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && req.url?.endsWith("/prices")) {
      calls.prices += 1;
      const body = JSON.parse(await readBody(req));
      return pricesStatus === 200
        ? send(200, b2PricesResponse(body, departure))
        : send(pricesStatus, { status: pricesStatus, title: "Synthetic", detail: "synthetic" });
    }
    if (req.url?.includes("/point-to-point-routes")) {
      calls.routes += 1;
      // Real pilot shape (solutionNumber [1, 2, 2]), time-shifted to now.
      if (new URL(req.url, stubBase()).searchParams.get("placeOfDelivery") === "SAJED")
        return send(200, rebasePilot(syntheticCarrierFixture("point-to-point.json")));
      return send(200, b2PointToPoint(departure));
    }
    if (req.url?.includes("/vessel-schedules")) {
      calls.vessels += 1;
      return send(200, b2VesselSchedule(departure, vesselDelayHours));
    }
    send(404, { status: 404, title: "Not found" });
  });
  await new Promise<void>((r) => carrier.listen(0, "127.0.0.1", r));
  const stub = `http://127.0.0.1:${(carrier.address() as { port: number }).port}`;
  function stubBase() {
    return stub;
  }

  Object.assign(process.env, {
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "LIVE",
    NODE_ENV: "test",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3108",
    HAPAG_LLOYD_INTEGRATION_MODE: "LIVE",
    HAPAG_LLOYD_PRICES_MODE: "LIVE",
    HAPAG_LLOYD_SCHEDULES_MODE: "LIVE",
    HAPAG_LLOYD_CLIENT_ID: "SYNTHETIC-CLIENT",
    HAPAG_LLOYD_CLIENT_SECRET: "SYNTHETIC-SECRET",
    HAPAG_LLOYD_CUSTOMER_IDENTIFIER: "contact-18@example.test",
    HAPAG_LLOYD_PRICES_BASE_URL: stub,
    HAPAG_LLOYD_SCHEDULES_BASE_URL: stub,
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false",
    GFL_DATA_DIR: path.join(os.tmpdir(), `gfl-b2-live-${randomUUID()}`),
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [
    randomUUID(),
    "b2live@gfl.test",
    await bcrypt.hash("b2-live-test-password-only", 12),
  ]);
  const { createApplication } = await import("../backend/server.ts");
  const app = await createApplication();
  const server = createServer(app.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
    await pool.end();
    await new Promise<void>((r) => carrier.close(() => r()));
  });
  const client = () => {
    let cookie = "",
      csrf = "";
    return async (path: string, method = "GET", body?: unknown) => {
      const r = await fetch(`${base}/api/${path}`, {
        method,
        headers: { Cookie: cookie, Origin: process.env.APP_ORIGIN!, "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie")!.split(";")[0];
      const data = r.status === 204 ? null : await r.json();
      if (data?.csrfToken) csrf = data.csrfToken;
      return { status: r.status, data };
    };
  };
  const a = client(),
    b = client();
  for (const c of [a, b]) {
    await c("auth/session");
    assert.equal((await c("auth/login", "POST", { email: "b2live@gfl.test", password: "b2-live-test-password-only" })).status, 200);
  }
  /** Test-only stand-in for "60 s later": clears the shared Postgres call log. */
  const elapseGap = () => pool.query("DELETE FROM gfl_quota_calls");
  const filters = {
    ...buildInitialPlannerSearchFilters("LIVE"),
    polCode: "VNHPH",
    podCode: "DEHAM",
    etdFrom: departure.toISOString().slice(0, 10),
    containerQuantity: 1,
    cargoGrossWeightKg: 28000,
    isHazardous: true,
    imoClass: "4.2",
    unNumber: "1361",
    carrierFilter: "HLCU" as const,
  };

  await t.test("migration 008: LIVE observations only on LIVE monitors", async () => {
    const live = randomUUID(),
      testMonitor = randomUUID();
    await pool.query("INSERT INTO gfl_monitors(id,baseline,data_kind,source) VALUES($1,'{}','LIVE','STAFF_INPUT'),($2,'{}','TEST','STAFF_INPUT')", [live, testMonitor]);
    const insert = (monitor: string, mode: string) =>
      pool.query(
        "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) VALUES($1,$2,1,$3,'{}','[]','{}',$4)",
        [randomUUID(), monitor, randomUUID(), mode],
      );
    await insert(live, "LIVE");
    await insert(live, "MOCK");
    await insert(testMonitor, "MOCK");
    await assert.rejects(insert(testMonitor, "LIVE"), /LIVE observation requires a LIVE monitor/);
    await assert.rejects(insert(live, "OTHER"), /gfl_observations_source_mode_check/);
  });

  await t.test("migration 008: MOCK and LIVE observations are separate provenance (same content, alerts per source)", async () => {
    const id = randomUUID();
    await pool.query("INSERT INTO gfl_monitors(id,baseline,data_kind,source) VALUES($1,'{}','LIVE','STAFF_INPUT')", [id]);
    const m = (await pool.query("SELECT * FROM gfl_monitors WHERE id=$1", [id])).rows[0];
    const result = { status: "DELAYED", summaryVi: "synthetic delay", scheduleIds: [] };
    const record = (vessels: unknown[], mode: "MOCK" | "LIVE") =>
      transaction(pool, (db) => recordMonitorObservation(db, m, null, vessels, result, mode));
    // Existing MOCK observation of an empty list, then a LIVE check publishing the same empty list.
    const mockEmpty = await record([], "MOCK");
    const liveEmpty = await record([], "LIVE");
    assert.equal(mockEmpty.source_mode, "MOCK");
    assert.equal(liveEmpty.source_mode, "LIVE");
    assert.notEqual(liveEmpty.id, mockEmpty.id, "a LIVE check never resolves to the MOCK row");
    // Repeated checks are idempotent per source.
    assert.equal((await record([], "LIVE")).id, liveEmpty.id);
    assert.equal((await record([], "MOCK")).id, mockEmpty.id);
    const obs = (await pool.query("SELECT source_mode, count(*)::int AS n FROM gfl_observations WHERE monitor_id=$1 GROUP BY source_mode ORDER BY source_mode", [id])).rows;
    assert.deepEqual(obs, [{ source_mode: "LIVE", n: 1 }, { source_mode: "MOCK", n: 1 }]);
    // Alert lineage: one alert per source, each linked to its own observation; no duplicates on repeat.
    const alerts = (await pool.query(
      "SELECT a.observation_id, o.source_mode FROM gfl_alerts a JOIN gfl_observations o ON o.id=a.observation_id WHERE a.monitor_id=$1 ORDER BY o.source_mode",
      [id],
    )).rows;
    assert.deepEqual(alerts, [
      { observation_id: liveEmpty.id, source_mode: "LIVE" },
      { observation_id: mockEmpty.id, source_mode: "MOCK" },
    ]);
  });

  await t.test("automatic (CACHE_ONLY) loads spend nothing; the probe shows its cost first", async () => {
    const r = await a("carriers/search", "POST", { filters, livePolicy: "CACHE_ONLY" });
    assert.equal(r.status, 200);
    const plan = await a("carriers/probe", "POST", { api: "PRICES" });
    assert.equal(plan.data.plan.costCalls, 1);
    assert.equal(plan.data.plan.quota.dailyLimit, 40);
    assert.equal(plan.data.plan.quota.minIntervalMs, 60000);
    assert.deepEqual(calls, { prices: 0, routes: 0, vessels: 0 });
  });

  await t.test("explicit probe: one call, then the 60 s gap blocks the next without sending", async () => {
    const ok = await a("carriers/probe", "POST", { api: "SCHEDULES", confirm: true });
    assert.equal(ok.data.classification, "CONNECTED");
    assert.equal(calls.routes, 1);
    const blocked = await b("carriers/probe", "POST", { api: "SCHEDULES", confirm: true });
    assert.equal(blocked.data.classification, "NOT_SENT", "shared quota across staff sessions");
    assert.equal(calls.routes, 1);
    pricesStatus = 403;
    const denied = await a("carriers/probe", "POST", { api: "PRICES", confirm: true });
    assert.equal(denied.data.classification, "ENTITLEMENT");
    assert.equal(denied.data.httpStatus, 403);
    pricesStatus = 409;
    await elapseGap();
    const business = await a("carriers/probe", "POST", { api: "PRICES", confirm: true });
    assert.equal(business.data.classification, "BUSINESS");
    assert.equal(calls.prices, 2);
    pricesStatus = 200;
    await elapseGap();
  });

  await t.test("two staff sessions share quota, cache and in-flight dedup; Δ vs previous stored LIVE offer", async () => {
    // A previous LIVE offer for the same route/product/equipment (SEA 4362) and a MOCK one (ignored).
    const v = normalizeHapagOfferResponse(
      b2PricesResponse(
        {
          placeOfReceipt: { locode: "VNHPH" },
          placeOfDelivery: { locode: "DEHAM" },
          requestedEquipment: { requestedEquipmentSizeType: "45GP", requestedEquipmentUnits: 1, isNonOperatingReefer: false, shippersOwnedContainer: false },
          commodity: { cargoGrossWeight: 28000, cargoGrossWeightUnit: "KG" },
          receiptTypeAtOrigin: "CY",
          deliveryTypeAtDestination: "CY",
          earliestDepartureDate: filters.etdFrom,
          productIdentifiers: ["QUICK_QUOTES"],
          customerIdentifier: "contact-18@example.test",
        },
        departure,
      ),
      "LIVE",
    ).offers[0];
    const previous = (mode: "LIVE" | "MOCK", sea: number) => ({
      ...v,
      id: `PREVIOUS-${mode}`,
      sourceMode: mode,
      equipmentRates: {
        "40HC": { ...v.equipmentRates["40HC"]!, charges: v.equipmentRates["40HC"]!.charges.map((c) => (c.code === "SEA" ? { ...c, amount: sea } : c)) },
      },
    });
    for (const [mode, sea] of [["LIVE", 4362], ["MOCK", 1]] as const)
      await insertCarrierEvidence(pool, "rate_offers", {
        key: `b2-previous-${mode}`,
        originalId: `PREVIOUS-${mode}`,
        provider: "HAPAG_LLOYD_PRICES_LIVE",
        mode,
        dataKind: "LIVE",
        payload: previous(mode, sea),
      });

    const [ra, rb] = await Promise.all([a("carriers/search", "POST", { filters }), b("carriers/search", "POST", { filters })]);
    assert.equal(ra.status, 200);
    assert.equal(rb.status, 200);
    assert.equal(calls.prices, 3, "concurrent identical searches share one Prices call");
    assert.equal(calls.routes, 1, "Schedules served from the probe's cached response (same query)");
    assert.equal(ra.data.offers.length, 2);
    assert.deepEqual(rb.data.offers.map((o: any) => o.id), ra.data.offers.map((o: any) => o.id));
    const qq = ra.data.offers.find((o: any) => o.productType === "QUICK_QUOTES");
    assert.equal(ra.data.offerComparisons[qq.id].deltaOceanFreight, 248);
    assert.equal(ra.data.offerComparisons[qq.id].previousOfferId, "PREVIOUS-LIVE");
    const qqs = ra.data.offers.find((o: any) => o.productType === "QUICK_QUOTES_SPOT");
    assert.equal(ra.data.offerComparisons[qqs.id], undefined, "no QQS history → hidden");
    assert.equal(qq.dangerousGoods.requestMode, "UN_NUMBER");

    const cached = await b("carriers/search", "POST", { filters });
    assert.equal(cached.data.offers.length, 2);
    assert.equal(calls.prices, 3, "second session served from the shared cache");
    const other = await b("carriers/search", "POST", { filters: { ...filters, cargoGrossWeightKg: 20000 } });
    assert.equal(other.data.rateDiagnostics[0].error.code, "PRICES_LOCAL_MIN_INTERVAL_GUARD");
    assert.equal(calls.prices, 3, "60 s gap honoured across sessions");
  });

  await t.test("manual LIVE schedule check stores a LIVE observation and alert; background stays TEST-only", async () => {
    const etaPlan = new Date(departure.getTime() + (132 + 24 * 24) * 3_600_000 + 3_600_000).toISOString().slice(0, 16).replace("T", " ");
    const monitor = (
      await a("operations/monitoring", "POST", {
        targetKind: "ITINERARY",
        baseline: {
          carrierCode: "HLCU",
          carrierServiceCode: "FE4",
          vesselName: B2_MOTHER.name,
          vesselIMONumber: B2_MOTHER.imo,
          voyage: B2_MOTHER.exportVoyage,
          polCode: "MYTPP",
          podCode: "DEHAM",
          baselineEta: etaPlan,
          baselineEtaTimezone: "UTC+1",
        },
      })
    ).data;
    assert.equal(monitor.data_kind, "LIVE");
    assert.equal((await a(`operations/monitoring/${monitor.id}/check`, "POST", { requestKey: randomUUID() })).status, 422);
    const plan = await a(`operations/monitoring/${monitor.id}/live-check`, "POST", { confirm: false });
    assert.equal(plan.data.plan.quotaCost, 1);
    assert.equal(calls.vessels, 0, "the plan sends nothing");
    const run = await a(`operations/monitoring/${monitor.id}/live-check`, "POST", { confirm: true });
    assert.equal(run.status, 200, JSON.stringify(run.data));
    assert.equal(calls.vessels, 1);
    assert.equal(run.data.result.status, "DELAYED");
    const history = (await a(`operations/monitoring/${monitor.id}/history`)).data;
    assert.equal(history.observations[0].source_mode, "LIVE");
    assert.equal(history.alerts.length, 1);
    // Re-running on the same published data is idempotent (no duplicate observation/alert).
    const again = await b(`operations/monitoring/${monitor.id}/live-check`, "POST", { confirm: true });
    assert.equal(again.status, 200);
    assert.equal(calls.vessels, 1, "served from the Schedules cache");
    const after = (await a(`operations/monitoring/${monitor.id}/history`)).data;
    assert.equal(after.observations.length, 1);
    assert.equal(after.alerts.length, 1);
    assert.equal((await pool.query("SELECT count(*)::int n FROM gfl_monitor_jobs WHERE monitor_id=$1", [monitor.id])).rows[0].n, 0);
    // Another service inside the shared 60 s Schedules gap: refused locally (429), nothing sent, nothing stored.
    const other = (await a("operations/monitoring", "POST", { targetKind: "ITINERARY", baseline: { carrierCode: "HLCU", carrierServiceCode: "FE5", vesselName: B2_MOTHER.name, polCode: "MYTPP", podCode: "DEHAM" } })).data;
    const refused = await a(`operations/monitoring/${other.id}/live-check`, "POST", { confirm: true });
    assert.equal(refused.status, 429);
    assert.equal(calls.vessels, 1);
    assert.equal((await a(`operations/monitoring/${other.id}/history`)).data.observations.length, 0);
  });

  await t.test("real p2p shape: repeated solutionNumber → distinct stable ids; persisted search and watchlist bind to the exact routing", async () => {
    await elapseGap();
    const sajed = { ...filters, podCode: "SAJED", isHazardous: false, imoClass: "", unNumber: "" };
    const first = await a("carriers/schedules/search", "POST", { filters: sajed });
    assert.equal(first.status, 200);
    const ids = first.data.schedules.map((s: { id: string }) => s.id);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3, "distinct physical voyages never share an id");
    assert.ok(ids.every((id: string) => !/SOL-/.test(id)), "not derived from solutionNumber");
    const viaSe3 = first.data.schedules.find((s: { legs: Array<{ voyageNumber: string }> }) => s.legs[1].voyageNumber === "425X");
    const stored = await pool.query("SELECT original_id FROM gfl_schedule_snapshots WHERE source_mode='LIVE' AND original_id = ANY($1)", [ids]);
    assert.equal(new Set(stored.rows.map((r) => r.original_id)).size, 3, "persisted as three records");
    const monitor = await a("operations/monitoring", "POST", { searchId: first.data.provenanceId, scheduleId: viaSe3.id });
    assert.equal(monitor.status, 201);
    assert.equal(monitor.data.baseline.scheduleId, viaSe3.id);
    assert.equal(monitor.data.baseline.motherVoyage ?? viaSe3.legs[1].voyageNumber, "425X", "the watched routing, not its same-day twin");
    // The same request again (cache) → the same ids: selection and watchlist stay bound.
    const again = await b("carriers/schedules/search", "POST", { filters: sajed });
    assert.deepEqual(again.data.schedules.map((s: { id: string }) => s.id), ids);
  });
});
