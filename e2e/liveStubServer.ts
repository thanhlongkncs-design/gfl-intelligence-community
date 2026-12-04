/**
 * Local Playwright harness only (B2): the real application in GFL_DATA_MODE=LIVE
 * against a loopback carrier stub with synthetic credentials. No Hapag-Lloyd
 * host is ever contacted; the database is a disposable `_test` copy.
 * A second route uses Community fixture responses with times relative to the test run.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import { insertCarrierEvidence } from "../backend/carrierCatalog.ts";
import { normalizeHapagOfferResponse } from "../backend/carriers/hapagLloydPricesAdapter.ts";
import { b2PointToPoint, b2PricesResponse, syntheticCarrierFixture, rebasePilot } from "../tests/fixtures/b2Live.ts";

const url = new URL(process.env.TEST_DATABASE_URL || "");
if (
  process.env.NODE_ENV !== "test" ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !url.pathname.endsWith("_test")
)
  throw new Error("Disposable loopback TEST_DATABASE_URL required");
const admin = openDatabase(url.toString()),
  name = `gfl_browser_${randomUUID().replaceAll("-", "")}_b2live_test`;
await admin.query(`CREATE DATABASE ${name}`);
url.pathname = "/" + name;

const DAY = 86_400_000;
const departure = new Date(Date.parse(`${new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10)}T20:00:00Z`));
const calls = { prices: 0, routes: 0, vessels: 0 };
// B4b: Track & Trace calls are counted separately so B2 call assertions stay exact.
const trackingCalls = { tracking: 0, references: [] as string[] };
const body = (req: IncomingMessage) =>
  new Promise<string>((r) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => r(raw));
  });
const meta = syntheticCarrierFixture<Record<string, Record<string, string>>>("response-meta.json");
const pilotPricesRemaining = { n: 39 };
const carrier = createServer(async (req, res) => {
  const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(payload));
  };
  if (req.method === "POST" && req.url?.endsWith("/prices")) {
    calls.prices += 1;
    const request = JSON.parse(await body(req));
    // Real contract: commodityTypeGroup and commodityTypeGroupNumber together or both absent (else HTTP 400).
    const commodity = request?.commodity ?? {};
    if (("commodityTypeGroup" in commodity) !== ("commodityTypeGroupNumber" in commodity))
      return send(400, { status: 400, title: "Bad Request", detail: "commodityTypeGroup and commodityTypeGroupNumber must be provided together" });
    if (request?.placeOfDelivery?.locode === "SAJED") {
      // Fixture: HTTP 200 (spec 201), no Location/Expires, x-ratelimit-* present.
      const remaining = pilotPricesRemaining.n--;
      // Spot-only, non-DG request → synthetic copy of the real Spot-only shape (every routing refused).
      const spotOnly =
        request.productIdentifiers?.length === 1 && request.productIdentifiers[0] === "QUICK_QUOTES_SPOT" && !request.commodity?.isHazardous;
      return send(200, rebasePilot(syntheticCarrierFixture(spotOnly ? "synthetic-qqs-only-nondg.json" : "prices-qq-qqs-dg.json")), {
        "x-ratelimit-limit": meta.prices["x-ratelimit-limit"],
        "x-ratelimit-remaining": `name=rate-limit-1,0;name=rate-limit-2,9;name=rate-limit-3,${remaining};`,
      });
    }
    return send(200, b2PricesResponse(request, departure));
  }
  if (req.url?.startsWith("/tracking/events")) {
    trackingCalls.tracking += 1;
    const params = new URL(req.url, "http://stub").searchParams;
    const reference = params.get("carrierBookingReference") || params.get("equipmentReference") || params.get("transportDocumentReference") || "";
    trackingCalls.references.push(reference);
    // Synthetic "unknown to the carrier" reference → the carrier's 404.
    if (reference === "UNKNOWN404") return send(404, { status: 404, title: "Not found" });
    return send(200, rebasePilot(syntheticCarrierFixture("track-trace-booking.json")));
  }
  if (req.url?.includes("/point-to-point-routes")) {
    calls.routes += 1;
    if (new URL(req.url, "http://stub").searchParams.get("placeOfDelivery") === "SAJED")
      return send(200, rebasePilot(syntheticCarrierFixture("point-to-point.json")), {
        "x-ratelimit-limit": meta.schedules["x-ratelimit-limit"],
        "x-ratelimit-remaining": meta.schedules["x-ratelimit-remaining"],
      });
    return send(200, b2PointToPoint(departure));
  }
  if (req.url?.includes("/vessel-schedules")) {
    calls.vessels += 1;
    return send(200, rebasePilot(syntheticCarrierFixture("vessel-schedules.json")), {
      "x-ratelimit-limit": meta.schedules["x-ratelimit-limit"],
      "x-ratelimit-remaining": meta.schedules["x-ratelimit-remaining"],
    });
  }
  send(404, { status: 404, title: "Not found" });
});
await new Promise<void>((r) => carrier.listen(0, "127.0.0.1", r));
const stub = `http://127.0.0.1:${(carrier.address() as { port: number }).port}`;

Object.assign(process.env, {
  DATABASE_URL: url.toString(),
  GFL_DATA_MODE: "LIVE",
  GFL_APP_MODE: "operational",
  PORT: "3300",
  HAPAG_LLOYD_TRACKING_MODE: "LIVE",
  HAPAG_LLOYD_TRACKING_BASE_URL: `${stub}/tracking/events`,
  APP_ORIGIN: "http://127.0.0.1:3300",
  SESSION_SECRET: "synthetic-b2-live-browser-session-secret-only",
  HAPAG_LLOYD_INTEGRATION_MODE: "LIVE",
  HAPAG_LLOYD_SCHEDULES_MODE: "LIVE",
  HAPAG_LLOYD_PRICES_MODE: "LIVE",
  HAPAG_LLOYD_CLIENT_ID: "SYNTHETIC-CLIENT",
  HAPAG_LLOYD_CLIENT_SECRET: "SYNTHETIC-SECRET",
  HAPAG_LLOYD_CUSTOMER_IDENTIFIER: "contact-18@example.test",
  HAPAG_LLOYD_PRICES_BASE_URL: stub,
  HAPAG_LLOYD_SCHEDULES_BASE_URL: stub,
  HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false",
  GFL_DATA_DIR: path.join(os.tmpdir(), `gfl-b2-live-browser-${randomUUID()}`),
  GEMINI_API_KEY: "",
  OPENAI_API_KEY: "",
  ANTHROPIC_API_KEY: "",
});
const pool = openDatabase();
await migrate(pool);
await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,'live@gfl.test',$2)", [
  randomUUID(),
  await bcrypt.hash("b2-live-browser-password", 12),
]);
// One earlier stored LIVE Quick Quotes offer on the same lane (SEA 7,500) for "so với lần tra trước".
const previous = normalizeHapagOfferResponse(
  b2PricesResponse(
    {
      placeOfReceipt: { locode: "VNHPH" },
      placeOfDelivery: { locode: "DEHAM" },
      requestedEquipment: { requestedEquipmentSizeType: "45GP", requestedEquipmentUnits: 1, isNonOperatingReefer: false, shippersOwnedContainer: false },
      commodity: { cargoGrossWeight: 28000, cargoGrossWeightUnit: "KG" },
      receiptTypeAtOrigin: "CY",
      deliveryTypeAtDestination: "CY",
      earliestDepartureDate: departure.toISOString().slice(0, 10),
      productIdentifiers: ["QUICK_QUOTES"],
      customerIdentifier: "contact-18@example.test",
    },
    new Date(departure.getTime() - 7 * DAY),
  ),
  "LIVE",
).offers[0];
const bd = previous.equipmentRates["40HC"]!;
await insertCarrierEvidence(pool, "rate_offers", {
  key: "b2-browser-previous",
  originalId: "PREVIOUS-QQ",
  provider: "HAPAG_LLOYD_PRICES_LIVE",
  mode: "LIVE",
  dataKind: "LIVE",
  payload: {
    ...previous,
    id: "PREVIOUS-QQ",
    equipmentRates: { "40HC": { ...bd, charges: bd.charges.map((c) => (c.code === "SEA" ? { ...c, amount: 4362 } : c)) } },
  },
});

// Pilot lane: an earlier stored LIVE Quick Quotes offer whose ~6 h validity has
// passed — "so với lần tra trước" must say so.
const pilotPrevious = normalizeHapagOfferResponse(
  rebasePilot(syntheticCarrierFixture("prices-qq-qqs-dg.json"), Date.now() - DAY),
  "LIVE",
).offers.find((o) => o.legs?.[0]?.scheduleVoyageNumber === "426X")!;
const pbd = pilotPrevious.equipmentRates["40HC"]!;
await insertCarrierEvidence(pool, "rate_offers", {
  key: "b2-browser-pilot-previous",
  originalId: "PILOT-PREVIOUS-QQ",
  provider: "HAPAG_LLOYD_PRICES_LIVE",
  mode: "LIVE",
  dataKind: "LIVE",
  payload: {
    ...pilotPrevious,
    id: "PILOT-PREVIOUS-QQ",
    equipmentRates: { "40HC": { ...pbd, charges: pbd.charges.map((c) => (c.code === "SEA" ? { ...c, amount: (c.amount || 0) - 100 } : c)) } },
  },
});

const application = await (await import("../backend/server.ts")).createApplication();
const harness = express();
// TEST-only observability of the stub: how many carrier calls the journey caused.
harness.get("/__stub/calls", (_req, res) => res.json(calls));
harness.get("/__stub/tracking-calls", (_req, res) => res.json(trackingCalls));
harness.use(application.app);
const web = harness.listen(3300, "127.0.0.1");
console.log(JSON.stringify({ event: "b2live.ready", database: name, classification: "stubbed LIVE (synthetic)" }));
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await new Promise<void>((r) => web.close(() => r()));
  await new Promise<void>((r) => carrier.close(() => r()));
  await application.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
  await admin.end();
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
