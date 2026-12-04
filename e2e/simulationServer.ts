/** Local Playwright harness only; no application runtime imports this module. */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import {
  importSimulation,
  readSimulation,
} from "../backend/importSimulation.ts";
import { contentHash } from "../backend/carrierCatalog.ts";
import { runOnce } from "../backend/monitorWorker.ts";
import { HapagLloydPricesHttpClient } from "../backend/carriers/hapagLloydPricesAdapter.ts";

const url = new URL(process.env.TEST_DATABASE_URL || "");
if (
  process.env.NODE_ENV !== "test" ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !url.pathname.endsWith("_test")
)
  throw new Error("Disposable loopback TEST_DATABASE_URL required");
const admin = openDatabase(url.toString()),
  name = `gfl_browser_${randomUUID().replaceAll("-", "")}_simulation_test`;
await admin.query(`CREATE DATABASE ${name}`);
await admin.query(
  `COMMENT ON DATABASE ${name} IS 'gfl:disposable-api-simulation-v1'`,
);
url.pathname = "/" + name;
Object.assign(process.env, {
  DATABASE_URL: url.toString(),
  GFL_DATA_MODE: "TEST",
  GFL_APP_MODE: "operational",
  PORT: "3200",
  APP_ORIGIN: "http://127.0.0.1:3200",
  SESSION_SECRET: "synthetic-simulation-browser-session-secret-only",
  HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
  HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
  HAPAG_LLOYD_PRICES_MODE: "MOCK",
  HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false",
  GEMINI_API_KEY: "",
  OPENAI_API_KEY: "",
  ANTHROPIC_API_KEY: "",
});
const pool = openDatabase();
await migrate(pool);
const manifest = await readSimulation();
const dry = await importSimulation(pool, manifest);
if (dry.checksum !== contentHash(manifest))
  throw new Error("Dry run checksum mismatch");
await importSimulation(pool, manifest, { applyChecksum: dry.checksum });
await pool.query(
  "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,'simulation@gfl.test',$2)",
  [randomUUID(), await bcrypt.hash("simulation-test-password", 12)],
);
const failure = createServer((_req, res) => {
  res.writeHead(503, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      status: 503,
      title: "Synthetic provider unavailable",
      detail: "TEST/MOCK provider failure",
    }),
  );
});
await new Promise<void>((r) => failure.listen(0, "127.0.0.1", r));
const client = new HapagLloydPricesHttpClient({
  baseUrl: `http://127.0.0.1:${(failure.address() as { port: number }).port}`,
  clientId: "synthetic-test-client",
  clientSecret: "synthetic-test-secret",
});
const failedRfq = (
  await pool.query("SELECT id FROM gfl_rfqs WHERE fixture_origin=$1", [
    manifest.version + ":SIM-012-R",
  ])
).rows[0].id;
const application = await (
  await import("../backend/server.ts")
).createApplication();
const harness = express();
harness.use(express.json());
// Fault injection is in this TEST-only harness, never a deployed toggle or LIVE connection.
harness.post("/api/carriers/search", async (req, res, next) => {
  if (req.body.rfqId !== failedRfq) return next();
  const result = await client.postPrices(
    manifest.scenarios[11].adapterEnvelope.carrierPrices.request as never,
  );
  if (result.ok) throw new Error("Expected synthetic provider failure");
  res
    .status(503)
    .json({
      error: "TEST/MOCK provider unavailable (503); no fallback data",
      providerError: result.error,
    });
});
harness.use(application.app);
const web = harness.listen(3200, "127.0.0.1");
const interval = setInterval(() => void runOnce(pool).catch(() => console.error("simulation.worker.failed")), 300);
console.log(
  JSON.stringify({
    event: "simulation.ready",
    database: name,
    classification: "TEST/MOCK synthetic replay",
  }),
);
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(interval);
  await new Promise<void>((r) => web.close(() => r()));
  await new Promise<void>((r) => failure.close(() => r()));
  await application.close();
  await pool.end();
  await admin.end();
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
