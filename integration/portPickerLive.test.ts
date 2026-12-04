/**
 * regression case — carrier search route gate in LIVE mode (loopback stub, synthetic
 * credentials, never a Hapag-Lloyd host): malformed, missing and self-routes are
 * rejected on every search endpoint before any carrier call, quota use or search
 * persistence; normalized variants reach the carrier as canonical codes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import os from "node:os";
import path from "node:path";
import { openDatabase, migrate } from "../backend/db.ts";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";
import { b2PointToPoint } from "../tests/fixtures/b2Live.ts";

const DAY = 86_400_000;
const departure = new Date(Date.parse(`${new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10)}T20:00:00Z`));

test("LIVE search endpoints reject invalid routes before carrier, quota and persistence", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith("_test"));
  const received: URL[] = [];
  const carrier = createServer((req, res) => {
    received.push(new URL(req.url || "/", "http://stub"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url?.includes("/point-to-point-routes") ? b2PointToPoint(departure) : []));
  });
  await new Promise<void>((r) => carrier.listen(0, "127.0.0.1", r));
  const stub = `http://127.0.0.1:${(carrier.address() as { port: number }).port}`;
  Object.assign(process.env, {
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "LIVE",
    NODE_ENV: "test",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3109",
    HAPAG_LLOYD_INTEGRATION_MODE: "LIVE",
    HAPAG_LLOYD_PRICES_MODE: "LIVE",
    HAPAG_LLOYD_SCHEDULES_MODE: "LIVE",
    HAPAG_LLOYD_CLIENT_ID: "SYNTHETIC-CLIENT",
    HAPAG_LLOYD_CLIENT_SECRET: "SYNTHETIC-SECRET",
    HAPAG_LLOYD_CUSTOMER_IDENTIFIER: "contact-18@example.test",
    HAPAG_LLOYD_PRICES_BASE_URL: stub,
    HAPAG_LLOYD_SCHEDULES_BASE_URL: stub,
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false",
    GFL_DATA_DIR: path.join(os.tmpdir(), `gfl-ports-live-${randomUUID()}`),
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [
    randomUUID(),
    "ports-live@gfl.test",
    await bcrypt.hash("ports-live-test-password-only", 4),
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
  let cookie = "",
    csrf = "";
  const call = async (p: string, method = "GET", body?: unknown) => {
    const r = await fetch(`${base}/api/${p}`, {
      method,
      headers: { Cookie: cookie, Origin: process.env.APP_ORIGIN!, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie")!.split(";")[0];
    const data = r.status === 204 ? null : await r.json();
    if (data?.csrfToken) csrf = data.csrfToken;
    return { status: r.status, data };
  };
  await call("auth/session");
  assert.equal((await call("auth/login", "POST", { email: "ports-live@gfl.test", password: "ports-live-test-password-only" })).status, 200);
  const count = async (table: string) => Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);

  const filters = {
    ...buildInitialPlannerSearchFilters("LIVE"),
    etdFrom: departure.toISOString().slice(0, 10),
    containerQuantity: 1,
    cargoGrossWeightKg: 28000,
  };
  const badRoutes = [
    { polCode: "VNHPH", podCode: "VN1PH" }, // malformed (digit 1)
    { polCode: "VNHPHX", podCode: "DEHAM" },
    { polCode: "VNXQDL", podCode: "DEHAM" },
    { polCode: "VNHPH", podCode: "VNXQBL" }, // wrong length
    { polCode: "VNHPH", podCode: " vnhph " }, // self-route via normalized variant
    { polCode: "", podCode: "DEHAM" }, // missing
  ];

  await t.test("every search endpoint returns 400 and spends nothing", async () => {
    const reference = await call("reference/locations?q=VNXQDL");
    assert.equal(reference.status, 200);
    assert.deepEqual(reference.data.items[0], { code: "VNXQDL", displayName: "Bến Mẫu Đông" });
    for (const code of ["VNXQDL", "VNXQBL", "VNXQCl"])
      assert.equal((await call("carriers/schedules/vessel", "POST", { carrierServiceCode: "VS1", UNLocationCode: code, livePolicy: "REFRESH" })).status, 400);

    for (const route of badRoutes) {
      const direct = { placeOfReceipt: route.polCode, placeOfDelivery: route.podCode, livePolicy: "REFRESH" };
      for (const [endpoint, body] of [
        ["carriers/schedules/search", { filters: { ...filters, ...route }, livePolicy: "REFRESH" }],
        ["carriers/schedules/search", direct],
        ["carriers/rates/search", { filters: { ...filters, ...route }, livePolicy: "REFRESH" }],
        ["carriers/rates/search", { ...direct, quantity: 1, cargoGrossWeight: 28000, earliestDepartureDate: filters.etdFrom }],
        ["carriers/search", { filters: { ...filters, ...route }, livePolicy: "REFRESH" }],
      ] as const) {
        const r = await call(endpoint, "POST", body);
        assert.equal(r.status, 400, `${endpoint} ${JSON.stringify(route)}`);
        assert.match(r.data.error, /cảng|Cảng/);
      }
    }
    // A supplied non-text location must not disappear into an unfiltered search.
    for (const code of [123, false, { code: "DEHAM" }, ["DEHAM"], "VNXQDL", "VNXQBL"]) {
      const vessel = await call("carriers/schedules/vessel", "POST", {
        carrierServiceCode: "VS1", UNLocationCode: code, livePolicy: "REFRESH",
      });
      assert.equal(vessel.status, 400, "non-string optional port must fail before a carrier call");
      for (const field of ["portOfLoading", "portOfDischarge"]) {
        const prices = await call("carriers/rates/search", "POST", {
          placeOfReceipt: "VNHPH", placeOfDelivery: "DEHAM", [field]: code,
          quantity: 1, cargoGrossWeight: 28000, earliestDepartureDate: filters.etdFrom,
          livePolicy: "REFRESH",
        });
        assert.equal(prices.status, 400, field);
      }
    }
    // Optional Prices overrides and the vessel-schedule port follow the same syntax rule.
    assert.equal(
      (
        await call("carriers/rates/search", "POST", {
          placeOfReceipt: "VNHPH",
          placeOfDelivery: "DEHAM",
          portOfLoading: "VN0PH",
          quantity: 1,
          cargoGrossWeight: 28000,
          earliestDepartureDate: filters.etdFrom,
        })
      ).status,
      400,
    );
    assert.equal((await call("carriers/schedules/vessel", "POST", { UNLocationCode: "VN1PH" })).status, 400);
    assert.deepEqual(received, [], "no carrier request was sent");
    assert.equal(await count("gfl_quota_calls"), 0, "no LIVE quota was used");
    assert.equal(await count("gfl_searches"), 0, "no search evidence was persisted");
  });

  await t.test("normalized variants reach the carrier and provenance as canonical codes", async () => {
    const r = await call("carriers/schedules/search", "POST", {
      filters: { ...filters, polCode: " vnhph", podCode: "de-ham" },
      livePolicy: "CACHE_FIRST",
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(received.length, 1);
    assert.equal(received[0].searchParams.get("placeOfReceipt"), "VNHPH");
    assert.equal(received[0].searchParams.get("placeOfDelivery"), "DEHAM");
    assert.equal(await count("gfl_quota_calls"), 1);
    const saved = (
      await pool.query("SELECT filters->>'polCode' pol, filters->>'podCode' pod FROM gfl_searches WHERE id=$1", [
        r.data.provenanceId,
      ])
    ).rows[0];
    assert.deepEqual(saved, { pol: "VNHPH", pod: "DEHAM" });
  });
});
