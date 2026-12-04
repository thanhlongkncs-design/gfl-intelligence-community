/**
 * Local Playwright harness only: the real application in GFL_DATA_MODE=LIVE with
 * HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS=true against a loopback carrier stub (synthetic
 * credentials, disposable `_test` database). It proves the staff confirmation flow end to end
 * without ever contacting Hapag-Lloyd: POST /quotations goes to this stub, which counts and
 * records every request and answers according to a scenario the spec selects.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import { b2PointToPoint, b2PricesResponse } from "../tests/fixtures/b2Live.ts";

const url = new URL(process.env.TEST_DATABASE_URL || "");
if (
  process.env.NODE_ENV !== "test" ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !url.pathname.endsWith("_test")
)
  throw new Error("Disposable loopback TEST_DATABASE_URL required");
const admin = openDatabase(url.toString()),
  name = `gfl_browser_${randomUUID().replaceAll("-", "")}_quotation_test`;
await admin.query(`CREATE DATABASE ${name}`);
url.pathname = "/" + name;

const DAY = 86_400_000;
const departure = new Date(Date.parse(`${new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10)}T20:00:00Z`));
const state = {
  scenario: "created" as "created" | "business409" | "drop" | "slow",
  prices: 0,
  /** EVERY request that reaches the stub: Settings journeys assert this stays unchanged. */
  requests: 0,
  quotations: [] as unknown[],
};
const body = (req: IncomingMessage) =>
  new Promise<string>((r) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => r(raw));
  });
const carrier = createServer(async (req, res) => {
  state.requests += 1;
  const send = (status: number, payload: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  if (req.method === "POST" && req.url?.endsWith("/prices")) {
    state.prices += 1;
    const response = b2PricesResponse(JSON.parse(await body(req)), departure);
    for (const offer of response.offers || []) {
      offer.carrierOfferRequestReference += `-${state.prices}`;
      offer.termsAndConditions = ["Synthetic carrier condition: subject to applicable tariffs."];
      for (const equipment of offer.equipments || []) {
        equipment.valueAddedServices = [{
          vasId: "00000000-0000-4000-8000-000000000101",
          vasCode: "DOC",
          name: "Document service",
          description: "Synthetic carrier description",
          vasGroup: "DOCUMENT_SERVICES",
          vasRates: [
            { amount: 25, currency: "EUR", unitOfMeasure: "BL", rateBaseType: "DOCUMENT" },
            { amount: 5, currency: "USD" },
          ],
        }];
      }
    }
    return send(200, response);
  }
  if (req.method === "POST" && req.url?.endsWith("/quotations")) {
    const quotation = JSON.parse(await body(req));
    state.quotations.push(quotation);
    if (quotation.selectedValueAddedServices?.some((service: object) => Object.keys(service).join() !== "vasId"))
      return send(400, { title: "Unexpected wire fields in VAS selection" });
    if (state.scenario === "drop") return req.socket.destroy();
    if (state.scenario === "business409")
      return send(409, { status: 409, title: "Business error", detail: "Synthetic refusal" });
    if (state.scenario === "slow") await new Promise((r) => setTimeout(r, 1500));
    return send(200, {
      quotationNumber: `QSYN${String(state.quotations.length).padStart(4, "0")}`,
      validFrom: "2026-11-15",
      validTo: "2026-12-15",
    });
  }
  if (req.url?.includes("/point-to-point-routes")) return send(200, b2PointToPoint(departure));
  send(404, { status: 404, title: "Not found" });
});
await new Promise<void>((r) => carrier.listen(0, "127.0.0.1", r));
const stub = `http://127.0.0.1:${(carrier.address() as { port: number }).port}`;

Object.assign(process.env, {
  DATABASE_URL: url.toString(),
  GFL_DATA_MODE: "LIVE",
  GFL_APP_MODE: "operational",
  PORT: "3400",
  APP_ORIGIN: "http://127.0.0.1:3400",
  SESSION_SECRET: "synthetic-quotation-browser-session-secret-only",
  HAPAG_LLOYD_INTEGRATION_MODE: "LIVE",
  HAPAG_LLOYD_SCHEDULES_MODE: "LIVE",
  HAPAG_LLOYD_PRICES_MODE: "LIVE",
  HAPAG_LLOYD_CLIENT_ID: "SYNTHETIC-CLIENT",
  HAPAG_LLOYD_CLIENT_SECRET: "SYNTHETIC-SECRET",
  HAPAG_LLOYD_CUSTOMER_IDENTIFIER: "synthetic-account@example.invalid",
  HAPAG_LLOYD_PRICES_BASE_URL: stub,
  HAPAG_LLOYD_SCHEDULES_BASE_URL: stub,
  HAPAG_LLOYD_TRACKING_BASE_URL: `${stub}/events`,
  HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "true",
  GFL_CARRIER_ADMIN_EMAILS: "quotation@gfl.test",
  // Synthetic 32-byte key so the Settings journey can store (encrypted) credentials.
  GFL_SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  GFL_DATA_DIR: path.join(os.tmpdir(), `gfl-quotation-browser-${randomUUID()}`),
  GEMINI_API_KEY: "",
  OPENAI_API_KEY: "",
  ANTHROPIC_API_KEY: "",
});
const pool = openDatabase();
await migrate(pool);
await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,'quotation@gfl.test',$2)", [
  randomUUID(),
  await bcrypt.hash("quotation-browser-password", 12),
]);

await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,'colleague@gfl.test',$2)", [
  randomUUID(), await bcrypt.hash("quotation-browser-password", 12),
]);
await pool.query("INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Synthetic customer','LIVE')", [randomUUID()]);
// Explicit synthetic operator consent for the existing quotation journeys, never a runtime default.
const { saveCarrierSetting, readCarrierSetting } = await import("../backend/carrierSettings.ts");
const operator = (await pool.query("SELECT id,email FROM gfl_users WHERE email='quotation@gfl.test'")).rows[0];
await saveCarrierSetting(pool, operator, "LIVE", { enabled: true, version: 0 });

const application = await (await import("../backend/server.ts")).createApplication();
const harness = express();
harness.use(express.json());
// TEST-only observability/control of the stub; never part of the application.
harness.get("/__stub/state", (_req, res) => res.json(state));
harness.post("/__stub/scenario", (req, res) => {
  state.scenario = req.body.scenario;
  res.json({ ok: true });
});
harness.post("/__stub/reset", async (_req, res) => {
  // Each isolated journey starts with explicit synthetic consent; reloads within a journey do not reset it.
  const current = await readCarrierSetting(pool, "LIVE");
  if (!current.storedEnabled) await saveCarrierSetting(pool, operator, "LIVE", { enabled: true, version: current.version });
  state.scenario = "created";
  state.quotations = [];
  res.json({ ok: true });
});
// Stand-in for the authorized 60 s Prices gap (GFL's own guard is never loosened).
harness.post("/__stub/elapse-gap", async (_req, res) => {
  await pool.query("DELETE FROM gfl_quota_calls");
  res.json({ ok: true });
});
harness.use(application.app);
const web = harness.listen(3400, "127.0.0.1");
console.log(JSON.stringify({ event: "quotation.ready", database: name, classification: "stubbed LIVE (synthetic)" }));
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
