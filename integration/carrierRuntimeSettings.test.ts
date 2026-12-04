/**
 * Admin-managed Hapag-Lloyd runtime settings over real PostgreSQL + HTTP, with a loopback carrier stub that
 * counts EVERY request (synthetic credentials; no Hapag-Lloyd host is ever contacted).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import bcrypt from "bcryptjs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openDatabase, migrate } from "../backend/db.ts";

const PASSWORD = "runtime-settings-test-password-only";
const SECRET = "SYNTHETIC-STORED-SECRET-123";
const CLIENT = "SYNTHETIC-STORED-CLIENT";

test("carrier runtime settings: admin only, versioned, write-only credentials, durable, no outbound requests", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && ["127.0.0.1", "localhost"].includes(new URL(url).hostname) && new URL(url).pathname.endsWith("_test"));
  const seen: Array<{ url?: string; client?: string; pairMatches?: boolean }> = [];
  let echoProblem = false;
  const carrier = createServer((req, res) => {
    seen.push({ url: req.url, client: String(req.headers["x-ibm-client-id"] ?? "") });
    if (echoProblem) {
      const client = String(req.headers["x-ibm-client-id"] ?? "");
      const secret = String(req.headers["x-ibm-client-secret"] ?? "");
      seen.at(-1)!.pairMatches = client === "ENV-SHARED-ID" && secret === "ENV-SHARED-SECRET";
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ title: "Synthetic carrier refusal", detail: `Synthetic carrier refusal ${client} ${secret} ACCT@EXAMPLE.INVALID`, globalTransactionId: secret }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ offers: [] }));
  });
  await new Promise<void>((r) => carrier.listen(0, "127.0.0.1", r));
  const stub = `http://127.0.0.1:${(carrier.address() as { port: number }).port}`;
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  Object.assign(process.env, {
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "LIVE",
    NODE_ENV: "test",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3111",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_BASE_URL: stub,
    HAPAG_LLOYD_SCHEDULES_BASE_URL: stub,
    HAPAG_LLOYD_TRACKING_BASE_URL: `${stub}/events`,
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false",
    GFL_CARRIER_ADMIN_EMAILS: "admin@gfl.test",
    GFL_SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    GFL_DATA_DIR: path.join(os.tmpdir(), `gfl-runtime-settings-${randomUUID()}`),
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  for (const key of [
    "HAPAG_LLOYD_CLIENT_ID", "HAPAG_LLOYD_CLIENT_SECRET", "HAPAG_LLOYD_CUSTOMER_IDENTIFIER", "HAPAG_LLOYD_PRICES_MODE",
    "HAPAG_LLOYD_SCHEDULES_MODE", "HAPAG_LLOYD_TRACKING_MODE", "HAPAG_LLOYD_PRICES_CLIENT_ID", "HAPAG_LLOYD_PRICES_CLIENT_SECRET",
  ])
    delete process.env[key];
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  for (const email of ["admin@gfl.test", "colleague@gfl.test"])
    await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [randomUUID(), email, await bcrypt.hash(PASSWORD, 12)]);
  const runtime = await import("../backend/carrierRuntime.ts");
  const { createApplication } = await import("../backend/server.ts");
  runtime.resetRuntimeOverridesForTests();
  let app = await createApplication();
  let server = createServer(app.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  let base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
    await pool.end();
    await new Promise<void>((r) => carrier.close(() => r()));
  });
  const client = (options: { csrf?: boolean } = {}) => {
    // `options` is read on every call so a test can switch to a wrong token after logging in.
    let cookie = "",
      csrf = "";
    const call = async (route: string, method = "GET", body?: unknown) => {
      const r = await fetch(`${base}/api/${route}`, {
        method,
        headers: {
          Cookie: cookie,
          Origin: process.env.APP_ORIGIN!,
          "Content-Type": "application/json",
          "X-CSRF-Token": options.csrf === false ? "wrong-token" : csrf,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie")!.split(";")[0];
      const text = await r.text();
      const data = text ? JSON.parse(text) : null;
      if (data?.csrfToken) csrf = data.csrfToken;
      return { status: r.status, data, text };
    };
    return {
      call,
      async login(email: string) {
        await call("auth/session");
        assert.equal((await call("auth/login", "POST", { email, password: PASSWORD })).status, 200);
        return call;
      },
    };
  };
  const admin = await client().login("admin@gfl.test");
  const settingsOf = async (call = admin) => (await call("carriers/status")).data.hapagLloyd.settings;
  const put = (route: string, body: unknown, call = admin) => call(`carriers/HLCU/${route}`, "PUT", body);
  const runtimeBody = (over: Record<string, unknown> = {}) => ({
    version: 0, schedulesMode: null, pricesMode: null, trackingMode: null, accountEmail: null, ...over,
  });

  await t.test("default view: environment values, nothing configured, nothing sent, no secret in the response", async () => {
    const s = await settingsOf();
    assert.equal(s.quotation.canManage, true);
    assert.equal(s.runtime.locked, false);
    assert.equal(s.runtime.encryptionAvailable, true);
    assert.equal(s.runtime.liveAllowed, true);
    for (const mode of s.runtime.modes) assert.deepEqual([mode.stored, mode.effective, mode.source], [null, "MOCK", "ENVIRONMENT"]);
    assert.ok(s.runtime.credentials.every((c: any) => !c.configured && c.source === "NONE"));
    assert.equal(s.runtime.account.effective, null);
    assert.equal(seen.length, 0, "viewing Settings never reaches a carrier");
  });

  await t.test("permission denial: anonymous, non-admin and bad CSRF are refused; bodies are strict", async () => {
    assert.equal((await client().call("carriers/HLCU/runtime", "PUT", runtimeBody())).status, 401);
    assert.equal((await client().call("carriers/HLCU/credentials", "PUT", {})).status, 401);
    const colleague = await client().login("colleague@gfl.test");
    assert.equal((await settingsOf(colleague)).quotation.canManage, false);
    assert.equal((await put("runtime", runtimeBody({ pricesMode: "MOCK" }), colleague)).status, 403);
    assert.equal((await put("credentials", { scope: "SHARED", version: 0, clientId: "a", clientSecret: "b" }, colleague)).status, 403);
    const csrfOptions = { csrf: true };
    const badCsrf = await client(csrfOptions).login("admin@gfl.test");
    csrfOptions.csrf = false;
    assert.equal((await put("runtime", runtimeBody(), badCsrf)).status, 403);
    assert.equal((await put("credentials", { scope: "SHARED", version: 0, clientId: "a", clientSecret: "b" }, badCsrf)).status, 403);
    for (const bad of [
      runtimeBody({ extra: true }), runtimeBody({ pricesMode: "live" }), runtimeBody({ accountEmail: "not-an-email" }), { version: 0 },
    ])
      assert.equal((await put("runtime", bad)).status, 400, JSON.stringify(bad));
    for (const bad of [
      { scope: "OTHER", version: 0, clientId: "a", clientSecret: "b" },
      { scope: "SHARED", version: 0, clientId: "a b", clientSecret: "b" },
      { scope: "SHARED", version: 0, clientId: "a", clientSecret: "line\nbreak" },
      { scope: "SHARED", version: 0, clientId: "", clientSecret: "b" },
      { scope: "SHARED", version: 0, clientId: "a", clientSecret: "b", extra: 1 },
    ])
      assert.equal((await put("credentials", bad)).status, 400, JSON.stringify(bad));
    assert.equal((await settingsOf()).runtime.version, 0, "refused writes changed nothing");
    assert.equal(seen.length, 0);
  });

  await t.test("disabled LIVE gates: no credentials, no account, TEST data and non-LIVE environments cannot go LIVE", async () => {
    const noCredentials = await put("runtime", runtimeBody({ pricesMode: "LIVE", accountEmail: "acct@example.invalid" }));
    assert.equal(noCredentials.status, 409);
    assert.match(noCredentials.data.error, /credentials/i);
    // Credentials exist now, but Prices still needs a valid account.
    assert.equal((await put("credentials", { scope: "SHARED", version: 0, clientId: CLIENT, clientSecret: SECRET })).status, 200);
    const noAccount = await put("runtime", runtimeBody({ pricesMode: "LIVE" }));
    assert.equal(noAccount.status, 409);
    assert.match(noAccount.data.error, /email/i);
    assert.equal((await put("runtime", runtimeBody({ accountEmail: ["fixture", "sandbox.demo"].join("@"), pricesMode: "LIVE" }))).status, 409);
    // A non-LIVE environment (TEST data) refuses LIVE even for the allowlisted admin.
    process.env.GFL_DATA_MODE = "TEST";
    assert.equal((await put("runtime", runtimeBody({ schedulesMode: "LIVE" }))).status, 409);
    process.env.GFL_DATA_MODE = "LIVE";
    await assert.rejects(runtime.saveRuntimeSettings(pool, (await pool.query("SELECT id,email FROM gfl_users WHERE email='admin@gfl.test'")).rows[0], "TEST", runtimeBody({ pricesMode: "LIVE" })), { status: 409 });
    await assert.rejects(pool.query("INSERT INTO gfl_carrier_runtime_settings(carrier_code,data_kind,prices_mode,version,updated_by) SELECT 'HLCU','TEST','LIVE',1,id FROM gfl_users LIMIT 1"), { code: "23514" });
    await assert.rejects(runtime.saveCredentials(pool, (await pool.query("SELECT id,email FROM gfl_users WHERE email='admin@gfl.test'")).rows[0], "TEST", { scope: "SHARED", version: 0, clientId: "a", clientSecret: "b" }), { status: 409 });
    assert.equal(seen.length, 0, "refusals reach no carrier");
  });

  await t.test("credentials are write-only: ciphertext at rest, never in a response, audit trail or log text", async () => {
    const after = await settingsOf();
    const shared = after.runtime.credentials.find((c: any) => c.scope === "SHARED");
    assert.deepEqual([shared.configured, shared.source, shared.version], [true, "SETTINGS", 1]);
    const everything = JSON.stringify(after) + JSON.stringify((await admin("carriers/status")).data);
    assert.ok(!everything.includes(SECRET) && !everything.includes(CLIENT));
    const stored = (await pool.query("SELECT client_id_enc,client_secret_enc FROM gfl_carrier_credentials")).rows[0];
    for (const column of [stored.client_id_enc, stored.client_secret_enc]) {
      assert.ok(Buffer.isBuffer(column) && column.length > 29);
      assert.ok(!column.toString("utf8").includes(SECRET) && !column.toString("utf8").includes(CLIENT));
    }
    const trail = JSON.stringify((await pool.query("SELECT detail FROM gfl_carrier_setting_events")).rows);
    assert.ok(!trail.includes(SECRET) && !trail.includes(CLIENT));
    assert.ok(trail.includes("SHARED"));
    // Without the server-side key nothing can be stored (and nothing is stored in plaintext as a fallback).
    const key = process.env.GFL_SETTINGS_ENCRYPTION_KEY;
    delete process.env.GFL_SETTINGS_ENCRYPTION_KEY;
    const noKey = await put("credentials", { scope: "PRICES", version: 0, clientId: "x", clientSecret: "y" });
    process.env.GFL_SETTINGS_ENCRYPTION_KEY = key;
    assert.equal(noKey.status, 409);
    assert.equal((await pool.query("SELECT count(*) FROM gfl_carrier_credentials")).rows[0].count, "1");
    // The authenticated, row-bound ciphertext cannot be moved to another scope.
    await pool.query("UPDATE gfl_carrier_credentials SET scope='PRICES' WHERE scope='SHARED'");
    runtime.resetRuntimeOverridesForTests();
    await runtime.refreshRuntimeOverrides(pool, "LIVE", 0, true);
    assert.equal(runtime.runtimeEnv("HAPAG_LLOYD_CLIENT_SECRET"), undefined, "swapped ciphertext is rejected, not decrypted");
    await pool.query("UPDATE gfl_carrier_credentials SET scope='SHARED' WHERE scope='PRICES'");
    await runtime.refreshRuntimeOverrides(pool, "LIVE", 0, true);
    assert.equal(runtime.runtimeEnv("HAPAG_LLOYD_CLIENT_SECRET"), SECRET);
  });

  await t.test("modes and account persist; configured is not verified; quotation consent stays separate and off", async () => {
    const ok = await put("runtime", runtimeBody({ accountEmail: "Acct@Example.Invalid", pricesMode: "LIVE", schedulesMode: "LIVE", trackingMode: "LIVE" }));
    assert.equal(ok.status, 200, ok.text);
    const s = ok.data;
    for (const mode of s.runtime.modes) assert.deepEqual([mode.stored, mode.effective, mode.source], ["LIVE", "LIVE", "SETTINGS"]);
    assert.equal(s.runtime.account.stored, "acct@example.invalid");
    assert.equal(s.account.identifier, "acct@example.invalid");
    const colleague = await client().login("colleague@gfl.test");
    const staffStatus = await colleague("carriers/status");
    const staffSettings = staffStatus.data.hapagLloyd.settings;
    assert.equal(staffSettings.account.configured, true);
    assert.equal(staffSettings.account.identifier, null);
    assert.equal(staffSettings.runtime.account.stored, null);
    assert.equal(staffSettings.runtime.account.effective, null);
    assert.doesNotMatch(staffStatus.text, /acct@example.invalid/i);
    for (const product of s.products) {
      assert.equal(product.mode, "LIVE");
      assert.equal(product.credentialsConfigured, true);
      assert.equal(product.state, "UNVERIFIED", `${product.id}: configured is not verified`);
    }
    const status = (await admin("carriers/status")).data.hapagLloyd;
    assert.deepEqual([status.pricesMode, status.schedulesMode, status.liveQuotationsEnabled], ["LIVE", "LIVE", false]);
    assert.equal(s.quotation.storedEnabled, false);
    assert.equal(s.quotation.effectiveEnabled, false);
    assert.equal(seen.length, 0, "saving Settings (even LIVE) sends nothing");
  });

  await t.test("stale concurrent updates are refused for settings and for credentials", async () => {
    const v = (await settingsOf()).runtime.version;
    const [a, b] = await Promise.all([
      put("runtime", runtimeBody({ version: v, pricesMode: "LIVE", schedulesMode: "LIVE", trackingMode: "MOCK", accountEmail: "acct@example.invalid" })),
      put("runtime", runtimeBody({ version: v, pricesMode: "LIVE", schedulesMode: "MOCK", trackingMode: "MOCK", accountEmail: "acct@example.invalid" })),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    const credentialVersion = (await settingsOf()).runtime.credentials.find((c: any) => c.scope === "SHARED").version;
    assert.equal((await put("credentials", { scope: "SHARED", version: credentialVersion - 1, clientId: "z", clientSecret: "z" })).status, 409);
    assert.equal(runtime.runtimeEnv("HAPAG_LLOYD_CLIENT_SECRET"), SECRET, "a refused credential write changes nothing");
    // Return to a known state for the next steps.
    const latest = (await settingsOf()).runtime.version;
    assert.equal((await put("runtime", runtimeBody({ version: latest, pricesMode: "LIVE", schedulesMode: "LIVE", trackingMode: "LIVE", accountEmail: "acct@example.invalid" }))).status, 200);
  });

  await t.test("restart persistence: a fresh process reads the same settings and uses the stored credentials", async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
    runtime.resetRuntimeOverridesForTests();
    app = await createApplication();
    server = createServer(app.app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const again = await client().login("admin@gfl.test");
    const s = (await again("carriers/status")).data.hapagLloyd.settings;
    for (const mode of s.runtime.modes) assert.equal(mode.effective, "LIVE");
    assert.equal(s.runtime.account.effective, "acct@example.invalid");
    assert.equal(seen.length, 0, "a restart and a status read send nothing");
    // One explicit, reviewed action: the loopback stub receives the STORED client id, never a browser value.
    const probe = await again("carriers/probe", "POST", { api: "PRICES", confirm: true });
    assert.equal(probe.status, 200, probe.text);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].client, CLIENT);
    // A product-specific pair wins over the shared pair, and replaces it without mixing.
    assert.equal((await put("credentials", { scope: "PRICES", version: 0, clientId: "ONLY-PRICES", clientSecret: "ONLY-PRICES-SECRET" }, again)).status, 200);
    assert.equal(runtime.runtimeEnv("HAPAG_LLOYD_PRICES_CLIENT_ID"), "ONLY-PRICES");
    assert.equal(runtime.runtimeEnv("HAPAG_LLOYD_SCHEDULES_CLIENT_ID"), CLIENT);
  });

  await t.test("a warm process refreshes a replaced credential pair and never exposes either value", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { openDatabase } from "./backend/db.ts";
      import { refreshRuntimeOverrides, resolveCarrierCredentials } from "./backend/carrierRuntime.ts";
      const pool = openDatabase();
      await refreshRuntimeOverrides(pool, "LIVE");
      process.send(resolveCarrierCredentials("PRICES")?.id === "ONLY-PRICES");
      process.once("message", async () => {
        await refreshRuntimeOverrides(pool, "LIVE");
        const pair = resolveCarrierCredentials("PRICES");
        process.send(pair?.id === "REPLACED-PRICES" && pair?.secret === "REPLACED-PRICES-SECRET");
        await pool.end();
        process.disconnect();
      });
    `], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exited = once(child, "exit");
    const nextReport = () => Promise.race([
      once(child, "message").then(([value]) => value),
      exited.then(() => { throw new Error("Runtime reader exited before reporting"); }),
    ]);
    try {
      assert.equal(await nextReport(), true);
      const again = await client().login("admin@gfl.test");
      const before = seen.length;
      const changed = await put("credentials", {
        scope: "PRICES", version: 1, clientId: "REPLACED-PRICES", clientSecret: "REPLACED-PRICES-SECRET",
      }, again);
      assert.equal(changed.status, 200);
      assert.doesNotMatch(changed.text, /REPLACED-PRICES/);
      assert.equal(seen.length, before);
      const reported = nextReport();
      await delay(1050); // Exercise the default one-second cache, without a forced refresh in the reader.
      child.send("refresh");
      assert.equal(await reported, true);
      assert.deepEqual(await exited, [0, null]);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });

  await t.test("wrong or missing keys cannot authorize LIVE with unreadable rows; fallback requires one complete pair", async () => {
    const adminNow = await client().login("admin@gfl.test");
    const staffNow = await client().login("colleague@gfl.test");
    const key = process.env.GFL_SETTINGS_ENCRYPTION_KEY;
    const config = runtimeBody({ version: (await settingsOf(adminNow)).runtime.version, pricesMode: "LIVE", accountEmail: "acct@example.invalid" });
    const before = seen.length;
    try {
      for (const invalidKey of [undefined, randomBytes(32).toString("base64")]) {
        if (invalidKey) process.env.GFL_SETTINGS_ENCRYPTION_KEY = invalidKey;
        else delete process.env.GFL_SETTINGS_ENCRYPTION_KEY;
        await runtime.refreshRuntimeOverrides(pool, "LIVE", 0, true);
        assert.equal(runtime.resolveCarrierCredentials("PRICES"), undefined);
        const status = await settingsOf(adminNow);
        assert.equal(status.runtime.credentialProblem, true);
        assert.equal(status.products.find((p: any) => p.id === "PRICES").credentialsConfigured, false);
        assert.equal((await put("runtime", config, adminNow)).status, 409);
      }
      process.env.HAPAG_LLOYD_PRICES_CLIENT_ID = "PARTIAL-PRICES-ID";
      process.env.HAPAG_LLOYD_CLIENT_SECRET = "ENV-SHARED-SECRET";
      assert.equal(runtime.resolveCarrierCredentials("PRICES"), undefined);
      assert.equal((await put("runtime", config, adminNow)).status, 409);
      assert.equal(seen.length, before);
      process.env.HAPAG_LLOYD_CLIENT_ID = "ENV-SHARED-ID";
      assert.equal((await put("runtime", config, adminNow)).status, 200);
      assert.equal(seen.length, before);
      await pool.query("DELETE FROM gfl_quota_calls");
      echoProblem = true;
      const probe = await staffNow("carriers/probe", "POST", { api: "PRICES", confirm: true });
      assert.equal(probe.status, 200);
      assert.equal(seen.length, before + 1);
      assert.equal(seen.at(-1)?.pairMatches, true);
      assert.match(probe.data.labelVi, /Synthetic carrier refusal/);
      assert.doesNotMatch(probe.text, /ENV-SHARED-(?:ID|SECRET)|acct@example.invalid/i);
    } finally {
      echoProblem = false;
      delete process.env.HAPAG_LLOYD_PRICES_CLIENT_ID;
      delete process.env.HAPAG_LLOYD_CLIENT_ID;
      delete process.env.HAPAG_LLOYD_CLIENT_SECRET;
      process.env.GFL_SETTINGS_ENCRYPTION_KEY = key;
      await runtime.refreshRuntimeOverrides(pool, "LIVE", 0, true);
    }
    assert.equal(runtime.resolveCarrierCredentials("PRICES")?.id, "REPLACED-PRICES");
  });

  await t.test("background monitoring: admin-only switch over the environment; TEST can never enable LIVE background", async () => {
    const colleague = await client().login("colleague@gfl.test");
    const view = async () => (await settingsOf()).runtime;
    const before = await view();
    assert.deepEqual(before.backgroundMonitoring, { stored: null, environment: false, effective: false, source: "ENVIRONMENT" });
    const body = (over: Record<string, unknown>) => runtimeBody({
      version: before.version, pricesMode: "LIVE", schedulesMode: "LIVE", trackingMode: "LIVE", accountEmail: "acct@example.invalid", ...over,
    });
    assert.equal((await put("runtime", body({ backgroundMonitoring: true }), colleague)).status, 403);
    const on = await put("runtime", body({ backgroundMonitoring: true }));
    assert.equal(on.status, 200, on.text);
    assert.deepEqual(on.data.runtime.backgroundMonitoring, { stored: true, environment: false, effective: true, source: "SETTINGS" });
    assert.equal((await colleague("runtime")).data.monitoring.liveEnabled, true, "every process reads the admin switch");
    // Omitting the field keeps the stored choice; null returns control to the environment.
    const kept = await put("runtime", body({ version: on.data.runtime.version }));
    assert.equal(kept.data.runtime.backgroundMonitoring.stored, true);
    const off = await put("runtime", body({ version: kept.data.runtime.version, backgroundMonitoring: null }));
    assert.equal(off.data.runtime.backgroundMonitoring.effective, false);
    assert.equal((await colleague("runtime")).data.monitoring.liveEnabled, false);
    const actor = (await pool.query("SELECT id,email FROM gfl_users WHERE email='admin@gfl.test'")).rows[0];
    await assert.rejects(runtime.saveRuntimeSettings(pool, actor, "TEST", runtimeBody({ backgroundMonitoring: true })), { status: 409 });
    await assert.rejects(
      pool.query("INSERT INTO gfl_carrier_runtime_settings(carrier_code,data_kind,background_monitoring,version,updated_by) VALUES('HLCU','TEST',true,1,$1)", [actor.id]),
      { code: "23514" },
    );
    const events = (await pool.query("SELECT detail FROM gfl_carrier_setting_events WHERE action='RUNTIME' ORDER BY id")).rows;
    assert.ok(events.some((e) => e.detail.backgroundMonitoring?.after === true), "the switch is audited");
  });

  await t.test("settings history is append-only and records actions without values", async () => {
    const rows = (await pool.query("SELECT action,detail,actor_id FROM gfl_carrier_setting_events ORDER BY id")).rows;
    assert.ok(rows.length >= 4);
    assert.ok(rows.every((r) => r.action === "RUNTIME" || r.action === "CREDENTIALS"));
    assert.ok(!JSON.stringify(rows).includes("ONLY-PRICES-SECRET"));
    await assert.rejects(pool.query("UPDATE gfl_carrier_setting_events SET action='RUNTIME'"), { code: "23514" });
    await assert.rejects(pool.query("DELETE FROM gfl_carrier_setting_events"), { code: "23514" });
  });

  await t.test("production keeps environment-only control: stored settings are ignored and cannot be written", async () => {
    process.env.NODE_ENV = "production";
    try {
      runtime.resetRuntimeOverridesForTests();
      await runtime.refreshRuntimeOverrides(pool, "LIVE", 0, true);
      assert.equal(runtime.runtimeEnv("HAPAG_LLOYD_PRICES_MODE"), undefined, "the overlay is not applied in production");
      assert.equal((await runtime.runtimeSettingsView(pool, "LIVE")).locked, true);
      const actor = (await pool.query("SELECT id,email FROM gfl_users WHERE email='admin@gfl.test'")).rows[0];
      await assert.rejects(runtime.saveRuntimeSettings(pool, actor, "LIVE", runtimeBody({ version: 99 })), { status: 409 });
      await assert.rejects(runtime.saveCredentials(pool, actor, "LIVE", { scope: "SHARED", version: 9, clientId: "a", clientSecret: "b" }), { status: 409 });
    } finally {
      process.env.NODE_ENV = "test";
      await runtime.refreshRuntimeOverrides(pool, "LIVE", 0, true);
    }
  });
});
