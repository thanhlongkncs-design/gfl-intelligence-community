import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import bcrypt from "bcryptjs";
import { openDatabase, migrate, transaction } from "../backend/db.ts";
import {
  applyWatchChecks,
  collectEvidence,
  enqueueDueMonitors,
  liveSources,
  planWatchChecks,
  runWatchChecks,
  sendDeadlineReminders,
  sendOfferExpiryNotices,
  type WatchSources,
} from "../backend/watchEngine.ts";
import { claimJob, failJob, processJob } from "../backend/monitorWorker.ts";
import { CarrierRegistry, RateService, ScheduleService } from "../backend/carriers/carrierServices.ts";
import { offerRoutingKey } from "../shared/offerPricePresentation.ts";
import { monitoringCounts } from "../shared/operationalPresentation.ts";
import { Sessions } from "./pgSessions.ts";

const iso = (s: string) => Date.parse(s);
const baselineOf = (over: Record<string, unknown> = {}) => ({
  carrierCode: "HLCU",
  vesselName: "Engine Vessel",
  voyage: "100E",
  polCode: "VNHPH",
  podCode: "DEHAM",
  baselineEtd: "2026-12-01 10:00",
  baselineEta: "2027-01-01 10:00",
  ...over,
});
const request = { equipmentType: "40HC", quantity: 1, productType: "QUICK_QUOTES", cargoGrossWeightKg: 20000 };

/** A Prices offer for the watched sailing: SEA + THC, same currency per container. */
const offer = (subtotal: number, over: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  scheduleId: "S1",
  carrierCode: "HLCU",
  carrierName: "Hapag-Lloyd",
  sourceMode: "MOCK",
  polCode: "VNHPH",
  podCode: "DEHAM",
  productType: "QUICK_QUOTES",
  placeOfReceiptDate: "2026-12-01",
  placeOfDeliveryDateTime: "2027-01-01 10:00",
  legs: [{ vesselName: "Engine Vessel", modeOfTransport: "VESSEL", carrierServiceName: "FE3", scheduleVoyageNumber: "100E", departureDateTime: "2026-12-01T10:00:00" }],
  equipmentRates: {
    "40HC": {
      equipmentType: "40HC",
      currency: "USD",
      oceanFreight: subtotal - 100,
      comparableUnitRate: subtotal,
      charges: [
        { code: "SEA", name: "Ocean", category: "OCEAN_FREIGHT", amount: subtotal - 100, currency: "USD", basis: "PER_CONTAINER", includedInComparableTotal: true, unitOfMeasure: "CONTAINER" },
        { code: "THD", name: "THC", category: "SURCHARGE_EXCLUDED", amount: 100, currency: "USD", basis: "PER_CONTAINER", includedInComparableTotal: true, unitOfMeasure: "CONTAINER" },
      ],
    },
  },
  ...over,
});

test("watch engine: scheduler, price/deadline checks, per-user thresholds, health and notifications", async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith("_test"));
  Object.assign(process.env, {
    DATABASE_URL: url,
    NODE_ENV: "test",
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    SESSION_SECRET: "watch-engine-session-secret-32-chars!!",
    APP_ORIGIN: "http://127.0.0.1",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  const ids = [randomUUID(), randomUUID(), randomUUID()],
    password = "engine-test-password";
  for (const id of ids)
    await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [id, `${id}@gfl.test`, await bcrypt.hash(password, 4)]);
  const { createApplication } = await import("../backend/server.ts");
  const app = await createApplication();
  const server = createServer(app.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
    await pool.end();
  });
  const client = () => {
    let cookie = "",
      csrf = "";
    return async (path: string, method = "GET", body?: unknown) => {
      const r = await fetch(base + path, {
        method,
        headers: { "Content-Type": "application/json", Cookie: cookie, Origin: "http://127.0.0.1", "X-CSRF-Token": csrf },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie")!.split(";")[0];
      const data = r.status === 204 ? null : await r.json();
      if (data?.csrfToken) csrf = data.csrfToken;
      return { status: r.status, data };
    };
  };
  const [a, b, c] = [client(), client(), client()];
  for (const [i, cl] of [a, b, c].entries()) {
    await cl("auth/session");
    assert.equal((await cl("auth/login", "POST", { email: `${ids[i]}@gfl.test`, password })).status, 200);
  }
  const customer = (await a("operations/customers", "POST", { name: "Engine Customer", notes: "" })).data;
  const watch = (cl: typeof a, body: Record<string, unknown> = {}) =>
    cl("operations/monitoring", "POST", { customerId: customer.id, baseline: baselineOf({ request }), ...body });

  /** Stub carrier side: every call is observable and nothing leaves the process. */
  let offers: any[] = [];
  let complete = true;
  let schedule: any = null;
  let priceCalls = 0;
  let throwCode: string | null = null;
  const sources: WatchSources = {
    async currentSchedule() {
      return { complete: true, schedule };
    },
    async priceObservation() {
      priceCalls++;
      if (throwCode) throw Object.assign(new Error("boom"), { code: throwCode });
      return { complete, offers, ...(complete ? {} : { errorCode: "RATE_LIMIT" }) };
    },
  };
  const monitorRow = async (id: string) => (await pool.query("SELECT * FROM gfl_monitors WHERE id=$1", [id])).rows[0];
  const tick = async (id: string, now: number) =>
    transaction(pool, async (db) => runWatchChecks(db, await monitorRow(id), sources, now));
  const inbox = async (cl: typeof a, filter = "all") => (await cl(`operations/notifications?filter=${filter}`)).data;
  const titles = async (cl: typeof a) => ((await inbox(cl)).items as any[]).map((n) => n.type).sort();

  await t.test("a price request is part of the watch identity; settings are per user and validated", async () => {
    const plain = await a("operations/monitoring", "POST", { customerId: customer.id, baseline: baselineOf() });
    const priced = await watch(a);
    assert.equal(priced.status, 201, JSON.stringify(priced.data));
    assert.notEqual(priced.data.id, plain.data.id, "the same sailing priced for a request is another watch");
    assert.deepEqual(priced.data.baseline.request, { equipmentType: "40HC", productType: "QUICK_QUOTES", quantity: 1, cargoGrossWeightKg: 20000, receiptType: "CY", deliveryType: "CY" });
    assert.equal((await watch(a)).data.id, priced.data.id, "idempotent");
    // The watched sailing's id (what a saved-from-search watch carries).
    await pool.query("UPDATE gfl_monitors SET baseline=baseline||'{\"scheduleId\":\"S1\"}'::jsonb WHERE id=$1", [priced.data.id]);
    const dg = await watch(a, { baseline: baselineOf({ request: { ...request, imoClass: "4.2", unNumber: "1361", isHazardous: true } }) });
    assert.notEqual(dg.data.id, priced.data.id, "a DG declaration is another watch");
    assert.equal((await watch(a, { baseline: baselineOf({ request: { equipmentType: "40HC" } }) })).status, 422);
    assert.equal((await watch(a, { settings: { intervalMinutes: 7 } })).status, 422);
    // Independent settings on one shared monitor.
    const joinedA = await watch(a, { settings: { intervalMinutes: 720, priceThresholdPct: 2 } });
    const joinedB = await watch(b, { settings: { intervalMinutes: 180, priceThresholdPct: 10, deadlineOffsetsHours: [2] } });
    assert.equal(joinedB.data.id, priced.data.id);
    assert.equal(joinedB.data.settings.intervalMinutes, 180);
    assert.equal((await a(`operations/monitoring/${priced.data.id}`)).data.settings.intervalMinutes, 720);
    const patched = await a(`operations/monitoring/${priced.data.id}/subscription`, "PATCH", { settings: { alerts: { schedule: false } } });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.data.settings.alerts, { schedule: false, price: true, deadlines: true });
    assert.equal((await a(`operations/monitoring/${priced.data.id}/subscription`, "PATCH", { settings: { junk: 1 } })).status, 422);
    assert.equal((await a(`operations/monitoring/${priced.data.id}/subscription`, "PATCH", {})).status, 400);
    assert.deepEqual((await b(`operations/monitoring/${priced.data.id}`)).data.settings.alerts, { schedule: true, price: true, deadlines: true }, "B's settings untouched");
    // C watches and then pauses: receives nothing below.
    await watch(c);
    await c(`operations/monitoring/${priced.data.id}/subscription`, "PATCH", { state: "PAUSED" });
  });

  const target = async () =>
    ((await a("operations/monitoring")).data as any[]).find((m) => m.baseline.request && !m.baseline.request.imoClass && m.baseline.voyage === "100E");

  await t.test("scheduler: due monitors enqueue once per slot at the shortest interval; paused/closed/LIVE are skipped", async () => {
    const m = await target();
    const dueCount = async () => enqueueDueMonitors(pool, { liveEnabled: false });
    const queued = await dueCount();
    assert.ok(queued >= 1);
    const jobs = (await pool.query("SELECT count(*)::int n FROM gfl_monitor_jobs WHERE monitor_id=$1", [m.id])).rows[0].n;
    assert.equal(jobs, 1);
    const next = (await monitorRow(m.id)).next_check_at as Date;
    const minutes = (next.getTime() - Date.now()) / 60_000;
    assert.ok(minutes > 170 && minutes <= 181, `next check in ~180 min (shortest watcher), got ${minutes}`);
    assert.equal(await dueCount(), 0, "nothing is due again until the interval passes");
    // Forcing it due again within the same slot never duplicates the job.
    await pool.query("UPDATE gfl_monitors SET next_check_at=now() WHERE id=$1", [m.id]);
    await dueCount();
    assert.equal((await pool.query("SELECT count(*)::int n FROM gfl_monitor_jobs WHERE monitor_id=$1", [m.id])).rows[0].n, 1);
    // LIVE monitors are never scheduled unless background LIVE is enabled; non-active ones never.
    await pool.query("UPDATE gfl_monitors SET next_check_at=now()-interval '1 minute' WHERE id=$1", [m.id]);
    await pool.query("UPDATE gfl_monitors SET state='PAUSED' WHERE id=$1", [m.id]);
    assert.equal(await dueCount(), 0);
    await pool.query("UPDATE gfl_monitors SET state='ACTIVE' WHERE id=$1", [m.id]);
    await pool.query("UPDATE gfl_monitors SET next_check_at=now()+interval '1 day' WHERE id<>$1", [m.id]);
    await pool.query("UPDATE gfl_monitors SET next_check_at=now()-interval '1 minute' WHERE id=$1", [m.id]);
    assert.equal(await dueCount(), 1);
  });

  await t.test("price checks: per-user thresholds and references, comparable only, notifications are idempotent and private", async () => {
    const m = await target();
    await pool.query("DELETE FROM gfl_notifications");
    const t0 = iso("2026-11-14T00:00:00Z");
    offers = [offer(1000)];
    let r = await tick(m.id, t0);
    assert.equal(r.ran, true);
    assert.deepEqual(await titles(a), [], "first sight only sets each user's reference");
    // +3%: A (threshold 2) is told, B (threshold 10) is not; C is paused.
    offers = [offer(1030)];
    await tick(m.id, t0 + 6 * 3_600_000);
    assert.deepEqual(await titles(a), ["PRICE_INCREASED"]);
    assert.deepEqual(await titles(b), []);
    assert.deepEqual(await titles(c), [], "a paused watcher receives nothing");
    // Same observation again: no duplicates anywhere.
    await tick(m.id, t0 + 7 * 3_600_000);
    assert.deepEqual(await titles(a), ["PRICE_INCREASED"]);
    // 1120 = +12% vs B's own reference (1000) and +8.7% vs A's (1030): both are told.
    offers = [offer(1120)];
    await tick(m.id, t0 + 12 * 3_600_000);
    assert.deepEqual(await titles(a), ["PRICE_INCREASED", "PRICE_INCREASED"]);
    assert.deepEqual(await titles(b), ["PRICE_INCREASED"]);
    const body = ((await inbox(b)).items as any[])[0];
    assert.match(body.body, /1\.000 USD → 1\.120 USD/);
    assert.equal(body.deep_link, `#monitor=${m.id}`);
    // Shared evidence: one alert per occurrence, visible to watchers only.
    const alerts = (await a("operations/alerts")).data as any[];
    assert.equal(alerts.filter((x) => x.result.kind === "WATCH" && x.result.status === "PRICE_INCREASED").length, 3, "one per distinct occurrence (A twice, B once)");
    assert.ok(alerts.every((x) => x.monitor_id === m.id || x.result.kind !== "WATCH"));
    // A different currency is never a price move.
    const eur = offer(900);
    for (const ch of eur.equipmentRates["40HC"].charges) (ch as any).currency = "EUR";
    (eur.equipmentRates["40HC"] as any).currency = "EUR";
    offers = [eur];
    await tick(m.id, t0 + 18 * 3_600_000);
    assert.deepEqual((await titles(a)).filter((x) => x !== "PRICE_INCREASED"), ["PRICE_STRUCTURE_CHANGED"]);
    // Offers of other products or routes never match the watch.
    offers = [offer(500, { productType: "QUICK_QUOTES_SPOT" }), offer(400, { scheduleId: "OTHER" })];
    const before = (await titles(a)).length;
    await tick(m.id, t0 + 24 * 3_600_000);
    assert.equal((await titles(a)).length, before, "one miss is not unavailable");
  });

  await t.test("a failed or incomplete answer never changes a price conclusion; health is recorded and one notice per episode", async () => {
    const m = await target();
    await pool.query("DELETE FROM gfl_notifications");
    const t0 = iso("2026-11-20T00:00:00Z");
    offers = [offer(2000)];
    await pool.query("UPDATE gfl_watch_subscriptions SET watch_state='{}'");
    await tick(m.id, t0); // first sight: every watcher's reference is 2000
    await pool.query("DELETE FROM gfl_notifications");
    const calls = priceCalls;
    complete = false;
    for (let i = 1; i <= 4; i++) {
      const r = await tick(m.id, t0 + i * 3_600_000);
      assert.equal(r.failed, "RATE_LIMIT");
    }
    assert.equal(priceCalls, calls + 4);
    let row = await monitorRow(m.id);
    assert.equal(row.last_check_status, "FAILED");
    assert.equal(row.last_error_code, "RATE_LIMIT");
    assert.equal(row.consecutive_failures, 4);
    const failed = ((await inbox(a)).items as any[]).filter((n) => n.type === "WATCH_CHECK_FAILED");
    assert.equal(failed.length, 1, "one notice on the third consecutive failure, none after");
    assert.deepEqual((await titles(a)).filter((x) => x.startsWith("PRICE_")), [], "no price conclusion from failures");
    // A thrown carrier error is health too (safe code), never an exception into the caller.
    throwCode = "HTTP_503";
    assert.equal((await tick(m.id, t0 + 5 * 3_600_000)).failed, "HTTP_503");
    throwCode = null;
    // Recovery clears the streak; the next episode earns a new notice.
    complete = true;
    await tick(m.id, t0 + 6 * 3_600_000);
    row = await monitorRow(m.id);
    assert.equal(row.last_check_status, "OK");
    assert.equal(row.consecutive_failures, 0);
    complete = false;
    for (let i = 7; i <= 9; i++) await tick(m.id, t0 + i * 3_600_000);
    assert.equal(((await inbox(a)).items as any[]).filter((n) => n.type === "WATCH_CHECK_FAILED").length, 2);
    complete = true;
  });

  await t.test("unavailable needs repeated complete answers and no-price watches are first-class", async () => {
    const m = await target();
    await pool.query("DELETE FROM gfl_notifications");
    const t0 = iso("2026-12-01T00:00:00Z");
    offers = [offer(1500)];
    await pool.query("UPDATE gfl_watch_subscriptions SET watch_state='{}'");
    await tick(m.id, t0);
    offers = [];
    await tick(m.id, t0 + 3_600_000);
    assert.deepEqual((await titles(a)).filter((x) => x === "PRICE_UNAVAILABLE"), []);
    complete = false;
    await tick(m.id, t0 + 2 * 3_600_000); // an incomplete answer is not a second miss
    complete = true;
    assert.deepEqual((await titles(a)).filter((x) => x === "PRICE_UNAVAILABLE"), []);
    await tick(m.id, t0 + 3 * 3_600_000);
    assert.deepEqual((await titles(a)).filter((x) => x === "PRICE_UNAVAILABLE"), ["PRICE_UNAVAILABLE"]);
    offers = [offer(1400)];
    await tick(m.id, t0 + 4 * 3_600_000);
    assert.ok((await titles(a)).includes("PRICE_AVAILABLE"));
    // A watch that starts with no price: becomes available later.
    const noPrice = await a("operations/monitoring", "POST", {
      customerId: customer.id,
      baseline: baselineOf({ voyage: "200E", request }),
    });
    await pool.query("UPDATE gfl_monitors SET baseline=baseline||'{\"scheduleId\":\"S2\"}'::jsonb WHERE id=$1", [noPrice.data.id]);
    await pool.query("UPDATE gfl_watch_subscriptions SET watch_state=jsonb_build_object('price',jsonb_build_object('status','NO_PRICE','misses',0)) WHERE monitor_id=$1", [noPrice.data.id]);
    offers = [offer(800, { scheduleId: "S2" })];
    await tick(noPrice.data.id, t0 + 5 * 3_600_000);
    assert.ok(((await inbox(a)).items as any[]).some((n) => n.monitor_id === noPrice.data.id && n.type === "PRICE_AVAILABLE"));
  });

  await t.test("deadlines: a moved cut-off is shared evidence; reminders use the stated offset, the nearest user offset and run once", async () => {
    const m = await a("operations/monitoring", "POST", { customerId: customer.id, baseline: baselineOf({ voyage: "300E" }) });
    await pool.query("UPDATE gfl_monitors SET baseline=baseline||'{\"scheduleId\":\"S3\"}'::jsonb WHERE id=$1", [m.data.id]);
    await b("operations/monitoring", "POST", { customerId: customer.id, baseline: baselineOf({ voyage: "300E" }), settings: { deadlineOffsetsHours: [2] } });
    await pool.query("DELETE FROM gfl_notifications");
    const cut = (vgm: string) => ({
      cutOffs: [{ code: "VGM", name: "VGM", timestamp: vgm, timezone: "UTC+7", status: "PROVIDED_IN_SNAPSHOT", standardDefinition: "" }],
      pol: { name: "Hai Phong" },
      pod: { name: "Hamburg" },
      etd: "2026-12-05 10:00",
      eta: "2027-01-05 10:00",
      vesselName: "Engine Vessel",
      voyageNumber: "300E",
    });
    schedule = cut("2026-12-03 12:00");
    const t0 = iso("2026-12-01T00:00:00Z");
    await tick(m.data.id, t0);
    assert.deepEqual(await titles(a), []);
    schedule = cut("2026-12-03 18:00");
    await tick(m.data.id, t0 + 6 * 3_600_000);
    assert.deepEqual(await titles(a), ["CUTOFF_CHANGED"]);
    assert.deepEqual(await titles(b), ["CUTOFF_CHANGED"]);
    // 18:00 at UTC+7 = 11:00Z on 3 Dec. 20 h before: A (24, 4) gets the 24 h reminder; B (2 only) none yet.
    const sent = await sendDeadlineReminders(pool, iso("2026-12-02T15:00:00Z"));
    assert.equal(sent, 1);
    assert.ok((await titles(a)).includes("CUTOFF_APPROACHING"));
    assert.ok(!(await titles(b)).includes("CUTOFF_APPROACHING"));
    assert.equal(await sendDeadlineReminders(pool, iso("2026-12-02T15:30:00Z")), 0, "idempotent");
    // 90 minutes before: A gets the 4 h reminder, B the 2 h one.
    assert.equal(await sendDeadlineReminders(pool, iso("2026-12-03T09:30:00Z")), 2);
    // Switching the facet off stops reminders for that user only.
    await a(`operations/monitoring/${m.data.id}/subscription`, "PATCH", { settings: { alerts: { deadlines: false } } });
    assert.equal(await sendDeadlineReminders(pool, iso("2026-12-03T10:30:00Z")), 0);
  });

  await t.test("the in-app center: own notifications only, read state, unread count, filters", async () => {
    const mine = await inbox(a);
    assert.ok(mine.items.length >= 3);
    const unread = mine.unread;
    assert.ok(unread > 0);
    const first = mine.items[0];
    assert.equal((await b(`operations/notifications/${first.id}/read`, "POST", {})).status, 404, "another user's notification");
    assert.equal((await a(`operations/notifications/${first.id}/read`, "POST", {})).status, 200);
    assert.equal((await a("operations/notifications/unread-count")).data.unread, unread - 1);
    assert.equal(((await inbox(a, "unread")).items as any[]).some((n) => n.id === first.id), false);
    const typed = (await a(`operations/notifications?type=${first.type}`)).data.items as any[];
    assert.ok(typed.every((n) => n.type === first.type));
    assert.equal((await a("operations/notifications?type=bad type")).status, 400);
    assert.equal((await a("operations/notifications/read-all", "POST", {})).status, 200);
    assert.equal((await a("operations/notifications/unread-count")).data.unread, 0);
    assert.ok((await b("operations/notifications/unread-count")).data.unread > 0, "B's unread untouched");
    assert.equal((await fetch(base + "operations/notifications")).status, 401);
    // Rows themselves carry the owner: nothing in B's list belongs to A's dedupe space.
    const owners = (await pool.query("SELECT DISTINCT user_id FROM gfl_notifications")).rows.length;
    assert.ok(owners >= 2);
  });

  await t.test("worker: a job runs the engine; LIVE watches are only touched when background LIVE is enabled and stay read-only", async () => {
    const live = randomUUID();
    await pool.query(
      "INSERT INTO gfl_monitors(id,baseline,data_kind,source,created_by,target_kind) VALUES($1,$2,'LIVE','STAFF_INPUT',$3,'ITINERARY')",
      [live, baselineOf({ voyage: "900E", request }), ids[0]],
    );
    await pool.query("UPDATE gfl_monitors SET next_check_at=now()+interval '1 day' WHERE data_kind='TEST'");
    await pool.query("UPDATE gfl_monitor_jobs SET state='CANCELLED',lease_token=NULL,lease_until=NULL WHERE state IN ('PENDING','RUNNING')");
    await pool.query("UPDATE gfl_monitors SET next_check_at=now()-interval '1 minute' WHERE id=$1", [live]);
    assert.equal(await enqueueDueMonitors(pool, { liveEnabled: false }), 0, "LIVE is not scheduled while the gate is off");
    assert.equal(await enqueueDueMonitors(pool, { liveEnabled: true }), 1);
    const job = await claimJob(pool);
    assert.ok(job);
    delete process.env.MONITOR_LIVE_ENABLED;
    await assert.rejects(() => processJob(pool, job!, undefined, sources), /BACKGROUND_LIVE_PROHIBITED/);
    // Enabled: the injected (stub) sources run; nothing but observations/alerts/notifications is written.
    process.env.MONITOR_LIVE_ENABLED = "true";
    await pool.query("UPDATE gfl_monitor_jobs SET state='PENDING',available_at=now(),lease_token=NULL,lease_until=NULL WHERE id=$1", [job!.id]);
    const again = await claimJob(pool);
    offers = [offer(1000, { sourceMode: "LIVE", scheduleId: "S9" })];
    const calls = priceCalls;
    assert.equal(await processJob(pool, again!, undefined, sources), true);
    delete process.env.MONITOR_LIVE_ENABLED;
    assert.equal(priceCalls, calls + 1);
    assert.equal((await monitorRow(live)).last_check_status, "OK");
    for (const table of ["gfl_quotes", "gfl_quote_revisions", "gfl_bookings"])
      assert.equal((await pool.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n, 0, `${table} untouched`);
  });

  await t.test("re-saving an existing watch never resets its price reference, constraints or settings; the search time is when the carrier answered", async () => {
    const searchId = randomUUID(),
      newer = randomUUID();
    const schedule = {
      id: "SCH-IDEM",
      carrierCode: "HLCU",
      vesselName: "Idem Vessel",
      motherVessel: "Idem Vessel",
      voyageNumber: "700E",
      legs: [{ vesselName: "Idem Vessel", carrierServiceCode: "FE3" }],
      pol: { unlocode: "VNHPH" },
      pod: { unlocode: "DEHAM" },
      etd: "2026-12-10 10:00",
      eta: "2027-01-10 10:00",
      etdTimezone: "UTC+7",
      etaTimezone: "UTC+1",
    };
    const searchRow = (id: string, price: number, at: string) =>
      pool.query(
        "INSERT INTO gfl_searches(id,filters,context,schedules,offers,data_kind,created_by,created_at) VALUES($1,'{}','{}',$2,$3,'TEST',$4,$5)",
        [id, JSON.stringify([schedule]), JSON.stringify([offer(price, { scheduleId: "SCH-IDEM", id: `o-${id}` })]), ids[0], at],
      );
    await searchRow(searchId, 1000, "2026-11-10T00:00:00Z");
    await searchRow(newer, 900, "2026-11-14T00:00:00Z");
    const conditions = { etdFrom: "2026-12-01", etdTo: "2026-12-31", latestEta: "2027-01-31", maxTransshipments: 1 };
    const first = await a("operations/monitoring", "POST", { searchId, scheduleId: "SCH-IDEM", request, constraints: conditions, settings: { priceThresholdPct: 4 } });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(first.data.price_state.status, "AVAILABLE");
    assert.equal(first.data.price_state.reference.subtotal, 1000);
    assert.equal(first.data.price_state.reference.observedAt, "2026-11-10T00:00:00.000Z", "when the carrier answered, not when saved");
    const sub = async () => (await pool.query("SELECT settings,watch_state FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND user_id=$2", [first.data.id, ids[0]])).rows[0];
    assert.deepEqual((await sub()).watch_state.constraints, conditions);
    // The engine has since learned a newer reference (as a real check would store it).
    await pool.query(
      "UPDATE gfl_watch_subscriptions SET watch_state=jsonb_set(watch_state,'{price,reference,subtotal}','1200') WHERE monitor_id=$1 AND user_id=$2",
      [first.data.id, ids[0]],
    );
    // Saving again from a different (newer) search, with other conditions and no settings.
    const again = await a("operations/monitoring", "POST", {
      searchId: newer,
      scheduleId: "SCH-IDEM",
      request,
      constraints: { etdFrom: "2027-02-01", etdTo: "2027-02-28" },
    });
    assert.equal(again.status, 200);
    assert.equal(again.data.id, first.data.id);
    assert.equal(again.data.price_state.reference.subtotal, 1200, "latest reference survives a re-save");
    assert.deepEqual((await sub()).watch_state.constraints, conditions, "the conditions the user chose are not overwritten");
    assert.equal((await sub()).settings.priceThresholdPct, 4, "settings preserved");
    // Unwatch and watch again: still the learned state (nothing is invented from an older search).
    await a(`operations/monitoring/${first.data.id}/subscription`, "PATCH", { state: "CLOSED" });
    const back = await a("operations/monitoring", "POST", { searchId, scheduleId: "SCH-IDEM", request });
    assert.equal(back.data.price_state.reference.subtotal, 1200);
    assert.equal(back.data.state, "ACTIVE");
    // A different request on the same sailing is another watch with its own state.
    const other = await a("operations/monitoring", "POST", { searchId, scheduleId: "SCH-IDEM", request: { ...request, equipmentType: "20GP" } });
    assert.notEqual(other.data.id, first.data.id);
    assert.equal(other.data.price_state.status, "NO_PRICE", "no 20GP price in that search: honest, not copied from the 40HC watch");
  });

  await t.test("the same price change or cut-off change can recur and is delivered again; a repeated observation is not", async () => {
    const m = await a("operations/monitoring", "POST", { customerId: customer.id, baseline: baselineOf({ voyage: "800E", request }) });
    await pool.query("UPDATE gfl_monitors SET baseline=baseline||'{\"scheduleId\":\"S8\"}'::jsonb WHERE id=$1", [m.data.id]);
    await pool.query("UPDATE gfl_watch_subscriptions SET watch_state='{}' WHERE monitor_id=$1", [m.data.id]);
    await pool.query("DELETE FROM gfl_notifications");
    const kinds = async () => ((await inbox(a)).items as any[]).filter((n) => n.monitor_id === m.data.id).map((n) => n.type);
    const t0 = iso("2027-01-10T00:00:00Z");
    schedule = null;
    offers = [offer(1000, { scheduleId: "S8" })];
    await tick(m.data.id, t0);
    offers = [offer(1100, { scheduleId: "S8" })];
    await tick(m.data.id, t0 + 1 * 3_600_000);
    await tick(m.data.id, t0 + 2 * 3_600_000); // same answer again: nothing new
    offers = [offer(1000, { scheduleId: "S8" })];
    await tick(m.data.id, t0 + 3 * 3_600_000);
    offers = [offer(1100, { scheduleId: "S8" })];
    await tick(m.data.id, t0 + 4 * 3_600_000); // the SAME 1000→1100 change, a genuinely new occurrence
    assert.deepEqual((await kinds()).sort(), ["PRICE_DECREASED", "PRICE_INCREASED", "PRICE_INCREASED"]);
    // Vessel/voyage: reported once per change, again after it went back and changed again.
    const cut = (vessel: string) => ({ cutOffs: [], pol: { name: "H" }, pod: { name: "D" }, etd: "2027-02-01 10:00", eta: "2027-03-01 10:00", vesselName: vessel, voyageNumber: "800E" });
    await pool.query("DELETE FROM gfl_notifications");
    for (const [i, v] of ["Engine Vessel", "Other Vessel", "Other Vessel", "Engine Vessel", "Third Vessel"].entries()) {
      schedule = cut(v);
      await tick(m.data.id, t0 + (10 + i) * 3_600_000);
    }
    assert.equal((await kinds()).filter((k) => k === "VESSEL_VOYAGE_CHANGED").length, 2);
    schedule = null;
  });

  await t.test("better alternatives: the user's Planner conditions decide; otherwise a labelled suggestion, made once", async () => {
    const m = await a("operations/monitoring", "POST", { customerId: customer.id, baseline: baselineOf({ voyage: "810E", request }) });
    await pool.query("UPDATE gfl_monitors SET baseline=baseline||'{\"scheduleId\":\"S81\"}'::jsonb WHERE id=$1", [m.data.id]);
    const alt = (price: number, over: Record<string, unknown>) => offer(price, { scheduleId: `ALT-${price}`, ...over });
    const watched = offer(1000, { scheduleId: "S81" });
    const tickAlt = async (n: number, extra: any[]) => {
      offers = [watched, ...extra];
      await tick(m.data.id, iso("2027-02-01T00:00:00Z") + n * 3_600_000);
    };
    const seen = async () => ((await inbox(a)).items as any[]).filter((n) => n.monitor_id === m.data.id && n.type === "PRICE_BETTER_ALTERNATIVE");
    await pool.query("UPDATE gfl_watch_subscriptions SET watch_state='{}' WHERE monitor_id=$1", [m.data.id]);
    await pool.query("DELETE FROM gfl_notifications");
    const farAndCheap = alt(700, { placeOfReceiptDate: "2027-09-01", placeOfDeliveryDateTime: "2027-10-01 10:00" });
    await tickAlt(0, []); // reference
    // No conditions stored: a SUGGESTION (never "phù hợp điều kiện"), not an arbitrary window; once.
    await tickAlt(1, [farAndCheap]);
    await tickAlt(2, [farAndCheap]);
    let notes = await seen();
    assert.equal(notes.length, 1);
    assert.match(notes[0].title, /^Gợi ý/);
    assert.match(notes[0].body, /chưa phải phương án tương đương/);
    // With conditions: the far one violates them (excluded); a passing one is verified against them.
    await pool.query("UPDATE gfl_watch_subscriptions SET watch_state=jsonb_set(watch_state,'{constraints}',$2::jsonb) WHERE monitor_id=$1", [
      m.data.id,
      JSON.stringify({ etdFrom: "2026-12-01", etdTo: "2026-12-31", latestEta: "2027-01-31", maxTransshipments: 1 }),
    ]);
    await tickAlt(3, [farAndCheap]);
    assert.equal((await seen()).length, 1, "an alternative that breaks the user's conditions is never offered");
    await tickAlt(4, []);
    await tickAlt(5, [alt(800, { placeOfReceiptDate: "2026-12-05", placeOfDeliveryDateTime: "2027-01-05 10:00" })]);
    notes = await seen();
    assert.equal(notes.length, 2);
    assert.match(notes[0].title, /phù hợp điều kiện đã chọn/);
  });

  // ------------------------------------------------------------------------------------------
  // LIVE evidence through the real Prices/Schedules services with realistic stub adapters
  // ------------------------------------------------------------------------------------------
  const answer = (over: Record<string, unknown>) => ({
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    sourceProvider: "STUB_LIVE",
    sourceMode: "LIVE",
    sourceLabelVi: "LIVE",
    status: "SUCCESS",
    items: [],
    durationMs: 1,
    // As the Hapag-Lloyd adapter states on every LIVE answer (hapagLloydCarrierAdapter.ts).
    contractVerification: "FULL",
    freshness: { origin: "NETWORK", fetchedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() },
    ...over,
  });
  const cached = (expiresInMs: number, extra: Record<string, unknown> = {}) => ({
    origin: "CACHE",
    fetchedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    ...extra,
  });
  const liveHarness = () => {
    const calls = { rates: 0, schedules: 0 };
    const reply: { rates: () => any; schedules: () => any; delayMs: number } = {
      rates: () => answer({ items: [] }),
      schedules: () => answer({ items: [] }),
      delayMs: 0,
    };
    const adapter: any = {
      carrierCode: "HLCU",
      carrierName: "Hapag-Lloyd",
      sourceProvider: "STUB_LIVE",
      getCapabilities: () => ({ supportsQuickQuotes: true, supportsQuickQuotesSpot: true, supportsVesselSchedule: true }),
      getIntegrationMode: () => "LIVE",
      async searchRates() {
        calls.rates++;
        if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
        return reply.rates();
      },
      async searchVesselSchedules() {
        calls.schedules++;
        if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
        return reply.schedules();
      },
    };
    const registry = new CarrierRegistry();
    registry.register(adapter);
    return { calls, reply, sources: liveSources({ rates: new RateService(registry), schedules: new ScheduleService(registry) }) };
  };
  const liveOffer = (price: number, over: Record<string, unknown> = {}) =>
    offer(price, { sourceMode: "LIVE", scheduleId: "", offerValidTo: new Date(Date.now() + 6 * 3_600_000).toISOString(), ...over });
  const routing = offerRoutingKey(liveOffer(1) as any);
  const availabilityOf = (status: string, offered: boolean) => ({
    carrierCode: "HLCU",
    sourceMode: "LIVE",
    productType: "QUICK_QUOTES",
    routingKey: routing,
    legs: [],
    offered,
    status,
    reasonShortVi: status === "CAPACITY" ? "hết chỗ" : undefined,
    equipment: [],
  });
  let liveMonitorSequence = 0;
  const liveMonitor = async (extra: Record<string, unknown> = {}, kind = "ITINERARY", facets: Record<string, boolean> = { schedule: false, deadlines: false }) => {
    const id = randomUUID();
    // Use distinct minutes after the fixture sailing's ETD without changing the watched route or voyage.
    const baselineEtd = new Date(Date.UTC(2026, 11, 1, 10, ++liveMonitorSequence))
      .toISOString().slice(0, 16).replace("T", " ");
    await pool.query("INSERT INTO gfl_monitors(id,baseline,data_kind,source,created_by,target_kind) VALUES($1,$2,'LIVE','STAFF_INPUT',$3,$4)", [
      id,
      baselineOf({ carrierServiceCode: "FE3", routingKey: routing, request, baselineEtd, ...extra }),
      ids[0],
      kind,
    ]);
    await pool.query("UPDATE gfl_watch_subscriptions SET settings=$2 WHERE monitor_id=$1", [id, { alerts: { schedule: true, price: true, deadlines: true, ...facets } }]);
    return id;
  };
  const liveTick = async (id: string, sources: WatchSources, now = Date.now()) =>
    transaction(pool, async (db) => {
      const m = await monitorRow(id);
      const plan = await planWatchChecks(db, m);
      if (!plan) return null;
      return applyWatchChecks(db, m, await collectEvidence(db, m, plan, sources), now);
    });
  const watchState = async (id: string) => (await monitorRow(id)).watch_state;
  // LIVE-mode notifications are (by design) not listed by a TEST-mode server: read the rows themselves.
  const liveNotes = async (id: string, like = "%") =>
    (await pool.query("SELECT type,body,user_id FROM gfl_notifications WHERE monitor_id=$1 AND type LIKE $2", [id, like])).rows as Array<{ type: string; body: string; user_id: string }>;
  const noPriceConclusion = async (id: string) => (await liveNotes(id, "PRICE_%")).length;

  await t.test("LIVE prices: only an authoritative, successful, complete LIVE answer concludes anything", async () => {
    const id = await liveMonitor();
    await pool.query("DELETE FROM gfl_notifications");
    const h = liveHarness();
    const priced = () => answer({ items: [liveOffer(1000)], offerAvailability: [availabilityOf("OFFERED", true)] });
    // Seed a reference from a good answer.
    h.reply.rates = priced;
    let r = await liveTick(id, h.sources);
    assert.equal(r?.failed, undefined);
    assert.equal(h.calls.rates, 1);
    const reference = async () => (await pool.query("SELECT watch_state FROM gfl_watch_subscriptions WHERE monitor_id=$1", [id])).rows[0].watch_state.price;
    assert.equal((await reference()).status, "AVAILABLE");

    const cases: Array<[string, () => any, string | undefined, string | undefined]> = [
      ["error / rate limited", () => answer({ status: "ERROR", error: { category: "RATE_LIMIT", code: "429" } }), "RATE_LIMIT", undefined],
      ["empty answer", () => answer({ status: "EMPTY" }), "EMPTY_ANSWER", undefined],
      ["partial contract", () => answer({ items: [], contractVerification: "PARTIAL" }), "PARTIAL_ANSWER", undefined],
      ["expired cache", () => answer({ items: [liveOffer(1)], freshness: cached(-1000) }), "EXPIRED_ANSWER", undefined],
      ["failed refresh served from cache", () => answer({ items: [liveOffer(1)], freshness: cached(60_000, { refreshAttempt: { sentAt: new Date().toISOString(), error: { category: "API_ERROR" } } }) }), "REFRESH_FAILED", undefined],
      // Fail closed: completeness and freshness must be STATED, never inferred from their absence.
      ["contract verification missing", () => answer({ items: [liveOffer(1000)], contractVerification: undefined }), "UNVERIFIED_ANSWER", undefined],
      ["freshness missing", () => answer({ items: [liveOffer(1000)], freshness: undefined }), "FRESHNESS_UNKNOWN", undefined],
      ["freshness without a fetch time", () => answer({ items: [liveOffer(1000)], freshness: { origin: "NETWORK" } }), "FRESHNESS_UNKNOWN", undefined],
      ["cached answer without an expiry", () => answer({ items: [liveOffer(1000)], freshness: { origin: "CACHE", fetchedAt: new Date().toISOString() } }), "FRESHNESS_UNKNOWN", undefined],
      ["unknown freshness origin", () => answer({ items: [liveOffer(1000)], freshness: { origin: "SOMEWHERE", fetchedAt: new Date().toISOString() } }), "FRESHNESS_UNKNOWN", undefined],
      ["carrier dropped expired offers (adapter ERROR)", () => answer({ status: "ERROR", error: { category: "BUSINESS_RESTRICTION", code: "PRICES_OFFERS_EXPIRED" } }), "OFFER_EXPIRED", undefined],
      ["carrier says the watched offer expired", () => answer({ status: "EMPTY", offerAvailability: [{ ...availabilityOf("NOT_OFFERED", false), reasonCode: "OFFER_EXPIRED", reasonShortVi: "giá đã hết hạn" }] }), "OFFER_EXPIRED", undefined],
      ["not requested", () => answer({ status: "NOT_REQUESTED" }), "NOT_REQUESTED", undefined],
      ["watched offer already expired", () => answer({ items: [liveOffer(1000, { offerValidTo: new Date(Date.now() - 60_000).toISOString() })], offerAvailability: [availabilityOf("OFFERED", true)] }), "OFFER_EXPIRED", undefined],
      ["availability says offered but no offer", () => answer({ items: [liveOffer(5, { legs: [] })], offerAvailability: [availabilityOf("OFFERED", true)] }), "INCONSISTENT_ANSWER", undefined],
    ];
    for (const [label, build, code] of cases) {
      h.reply.rates = build;
      r = await liveTick(id, h.sources);
      assert.equal(r?.failed, code, label);
      assert.equal((await reference()).status, "AVAILABLE", `${label}: the price state is untouched`);
      assert.equal((await reference()).misses, 0, `${label}: not counted as a miss`);
    }
    assert.equal(await noPriceConclusion(id), 0);
    // MOCK mode (or no adapter) is a limitation, never "unavailable" and never a failure.
    const mockAdapter = liveHarness();
    mockAdapter.reply.rates = () => answer({ sourceMode: "MOCK", items: [] });
    r = await liveTick(id, mockAdapter.sources);
    assert.equal(r?.failed, undefined);
    assert.match((await watchState(id)).limitations.price, /MOCK/);
    assert.equal((await reference()).misses, 0);
    assert.equal((await monitorRow(id)).last_check_status, "OK");
    // Now a genuine, complete answer without the watched routing: needs two to conclude.
    const other = liveOffer(900, { legs: [{ vesselName: "Another", modeOfTransport: "VESSEL", carrierServiceName: "SE9", scheduleVoyageNumber: "999E", departureDateTime: "2026-12-09T10:00:00" }], placeOfReceiptDate: "2026-12-09" });
    h.reply.rates = () => answer({ items: [other], offerAvailability: [] });
    await liveTick(id, h.sources);
    assert.equal(await noPriceConclusion(id), 0, "one miss concludes nothing");
    // Nothing priced at all, but the carrier answered per routing: the adapter reports this as EMPTY + availability.
    h.reply.rates = () => answer({ status: "EMPTY", items: [], offerAvailability: [availabilityOf("CAPACITY", false)] });
    await liveTick(id, h.sources);
    assert.equal((await liveNotes(id, "PRICE_UNAVAILABLE")).length, 1, "second complete miss, carrier says CAPACITY");
    assert.match((await liveNotes(id, "PRICE_UNAVAILABLE"))[0].body, /hết chỗ/);
    h.reply.rates = priced;
    await liveTick(id, h.sources);
    assert.equal((await reference()).status, "AVAILABLE");
  });

  await t.test("LIVE price watches that can never be answered state the limitation BEFORE any Prices call", async () => {
    const h = liveHarness();
    h.reply.rates = () => answer({ items: [liveOffer(1000)], offerAvailability: [availabilityOf("OFFERED", true)] });
    const priceState = { status: "AVAILABLE", misses: 0, reference: { currency: "USD", subtotal: 1000, charges: {}, sourceMode: "LIVE", observedAt: "2026-11-01T00:00:00.000Z" }, lastObservedAt: "2026-11-01T00:00:00.000Z" };
    const subState = async (id: string) => (await pool.query("SELECT watch_state FROM gfl_watch_subscriptions WHERE monitor_id=$1", [id])).rows[0].watch_state;
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["no routing identity", { routingKey: undefined }, /định danh chuyến/],
      ["a carrier without a LIVE prices API", { carrierCode: "MSKU" }, /chưa có API giá LIVE/],
      ["no saved departure date", { baselineEtd: "" }, /ngày khởi hành/],
    ];
    for (const [label, over, message] of cases) {
      const id = await liveMonitor(over);
      await pool.query("UPDATE gfl_watch_subscriptions SET watch_state=$2 WHERE monitor_id=$1", [id, { price: priceState }]);
      await pool.query("DELETE FROM gfl_notifications WHERE monitor_id=$1", [id]);
      const before = { rates: h.calls.rates, schedules: h.calls.schedules };
      const r = await liveTick(id, h.sources);
      assert.equal(r?.failed, undefined, label);
      assert.deepEqual({ rates: h.calls.rates, schedules: h.calls.schedules }, before, `${label}: zero carrier calls`);
      assert.match((await watchState(id)).limitations.price, message, label);
      assert.deepEqual((await subState(id)).price, priceState, `${label}: price state unchanged`);
      assert.equal((await monitorRow(id)).last_check_status, "OK", `${label}: a limitation is not a failure`);
      assert.equal(await noPriceConclusion(id), 0, label);
    }
    // The worker does not even mark such a job as a carrier call (so it is never "not repeated" for nothing).
    process.env.MONITOR_LIVE_ENABLED = "true";
    try {
      const id = await liveMonitor({ routingKey: undefined });
      await pool.query("UPDATE gfl_monitor_jobs SET state='CANCELLED',lease_token=NULL,lease_until=NULL WHERE state IN ('PENDING','RUNNING')");
      await pool.query("UPDATE gfl_monitors SET next_check_at=now()+interval '1 day'");
      await pool.query("UPDATE gfl_monitors SET next_check_at=now()-interval '1 minute' WHERE id=$1", [id]);
      assert.equal(await enqueueDueMonitors(pool, { liveEnabled: true }), 1);
      const job = (await claimJob(pool))!;
      const before = h.calls.rates;
      assert.equal(await processJob(pool, job, undefined, h.sources), true);
      assert.equal(h.calls.rates, before, "no Prices call");
      const row = (await pool.query("SELECT state,external_call_at FROM gfl_monitor_jobs WHERE id=$1", [job.id])).rows[0];
      assert.equal(row.state, "SUCCEEDED");
      assert.equal(row.external_call_at, null);
      assert.match((await watchState(id)).limitations.price, /định danh chuyến/);
    } finally {
      delete process.env.MONITOR_LIVE_ENABLED;
    }
  });

  await t.test("LIVE schedules and cut-offs: read through the Schedules service, only what the carrier publishes, limits stated", async () => {
    const id = await liveMonitor({ request: undefined }, "ITINERARY", { price: false });
    await pool.query("UPDATE gfl_monitors SET baseline=baseline-'request' WHERE id=$1", [id]);
    await pool.query("DELETE FROM gfl_notifications");
    const h = liveHarness();
    const vessel = (vgm: string, over: Record<string, unknown> = {}) => ({
      id: "V1",
      carrierCode: "HLCU",
      carrierName: "Hapag-Lloyd",
      sourceMode: "LIVE",
      sourceLabelVi: "LIVE",
      carrierServiceCode: "FE3",
      carrierServiceName: "FE3",
      isDummyVessel: false,
      vesselName: "Engine Vessel",
      transportCalls: [
        { transportCallReference: "T1", unlocode: "VNHPH", locationName: "Hai Phong", carrierImportVoyageNumber: "", carrierExportVoyageNumber: "100E", departureDateTime: "2026-12-01 10:00", departureTimezone: "UTC+7", cutOffs: [{ code: "VGM", dcsaCode: "VCO", name: "VGM", timestamp: vgm, timezone: "UTC+7", status: "PROVIDED_IN_SNAPSHOT", standardDefinition: "" }] },
        { transportCallReference: "T2", unlocode: "DEHAM", locationName: "Hamburg", carrierImportVoyageNumber: "100E", arrivalDateTime: "2027-01-01 10:00", arrivalTimezone: "UTC+1", cutOffs: [] },
      ],
      ...over,
    });
    h.reply.schedules = () => answer({ items: [vessel("2026-11-29 12:00")] });
    let r = await liveTick(id, h.sources);
    assert.equal(r?.failed, undefined);
    assert.equal(h.calls.schedules, 1);
    let st = await watchState(id);
    assert.equal(st.deadlines.find((d: any) => d.key === "VGM").instant, Date.parse("2026-11-29T05:00:00Z"), "the carrier's own offset, not guessed");
    assert.deepEqual(st.limitations, {});
    // A published cut-off moves: shared evidence + notification.
    h.reply.schedules = () => answer({ items: [vessel("2026-11-29 18:00")] });
    await liveTick(id, h.sources);
    assert.equal((await liveNotes(id, "CUTOFF_CHANGED")).length, 1);
    // The watched vessel is gone and the saved ETD has no time zone: another call cannot be proven to be the
    // same sailing, so this is a stated limitation (the vessel-change cases are in the next test).
    h.reply.schedules = () => answer({ items: [vessel("2026-11-29 18:00", { vesselName: "Replacement" })] });
    await liveTick(id, h.sources);
    assert.match((await watchState(id)).limitations.itinerary, /múi giờ/);
    assert.equal((await liveNotes(id, "VESSEL_VOYAGE_CHANGED")).length, 0);
    // Failed / partial / expired / MOCK answers conclude nothing; MOCK mode is a limitation.
    for (const [build, code] of [
      [() => answer({ status: "ERROR", error: { category: "RATE_LIMIT" } }), "RATE_LIMIT"],
      [() => answer({ items: [vessel("2026-11-29 18:00")], freshness: cached(-5) }), "EXPIRED_ANSWER"],
      [() => answer({ status: "EMPTY" }), "EMPTY_ANSWER"],
    ] as const) {
      h.reply.schedules = build;
      assert.equal((await liveTick(id, h.sources))?.failed, code);
    }
    h.reply.schedules = () => answer({ sourceMode: "MOCK", items: [vessel("2026-11-29 18:00")] });
    assert.equal((await liveTick(id, h.sources))?.failed, undefined);
    assert.match((await watchState(id)).limitations.schedule, /MOCK/);
    // An itinerary the Schedules API cannot serve (no service code) is a stated limitation and spends no call.
    const noService = await liveMonitor({ carrierServiceCode: undefined, request: undefined }, "ITINERARY", { price: false });
    await pool.query("UPDATE gfl_monitors SET baseline=baseline-'request'-'carrierServiceCode' WHERE id=$1", [noService]);
    const before = h.calls.schedules;
    assert.equal((await liveTick(noService, h.sources))?.failed, undefined);
    assert.equal(h.calls.schedules, before, "no call is made for an unsupported source");
    assert.match((await watchState(noService)).limitations.schedule, /carrierServiceCode|mã tuyến/);
  });

  await t.test("LIVE vessel/voyage change: detected only when the carrier's evidence identifies the SAME sailing", async () => {
    let seq = 0;
    const call = (voyage: string, etd: string, vgm = "2026-11-29 12:00") => ({
      transportCallReference: `T-${voyage}-${etd}`,
      unlocode: "VNHPH",
      locationName: "Hai Phong",
      carrierImportVoyageNumber: "",
      carrierExportVoyageNumber: voyage,
      departureDateTime: etd,
      departureTimezone: "UTC+7",
      cutOffs: [{ code: "VGM", dcsaCode: "VCO", name: "VGM", timestamp: vgm, timezone: "UTC+7", status: "PROVIDED_IN_SNAPSHOT", standardDefinition: "" }],
    });
    const vesselOf = (name: string, imo: string | undefined, calls: any[], over: Record<string, unknown> = {}) => ({
      id: `V-${name}`,
      carrierCode: "HLCU",
      carrierName: "Hapag-Lloyd",
      sourceMode: "LIVE",
      sourceLabelVi: "LIVE",
      carrierServiceCode: "FE3",
      carrierServiceName: "FE3",
      isDummyVessel: false,
      vesselName: name,
      ...(imo ? { vesselIMONumber: imo } : {}),
      transportCalls: calls,
      ...over,
    });
    /** A watch of vessel A (IMO 9111111) on voyage V<n>, saved ETD 2026-12-01 10:00 UTC+7. */
    const sailing = async (over: Record<string, unknown> = {}) => {
      const voyage = `V${++seq}E`;
      const id = await liveMonitor(
        { vesselName: "ALPHA", vesselIMONumber: "9111111", voyage, baselineEtd: "2026-12-01 10:00", baselineEtdTimezone: "UTC+7", request: undefined, ...over },
        "ITINERARY",
        { price: false },
      );
      await pool.query("UPDATE gfl_monitors SET baseline=baseline-'request' WHERE id=$1", [id]);
      return { id, voyage: String(over.voyage ?? voyage) };
    };
    const h = liveHarness();
    const run = async (id: string, vessels: any[], now = Date.now()) => {
      h.reply.schedules = () => answer({ items: vessels });
      return liveTick(id, h.sources, now);
    };
    const changes = async (id: string) => liveNotes(id, "VESSEL_VOYAGE_CHANGED");
    const t0 = Date.now();

    // Positive: the same voyage under another (real, different IMO) vessel is a vessel change: once, re-armed after it returns.
    {
      const { id, voyage } = await sailing();
      await run(id, [vesselOf("ALPHA", "9111111", [call(voyage, "2026-12-01 10:00")])], t0);
      assert.equal((await changes(id)).length, 0, "the original vessel on its voyage: no change");
      await run(id, [vesselOf("BRAVO", "9222222", [call(voyage, "2026-12-01 12:00", "2026-11-29 15:00")])], t0 + 1000);
      const first = await changes(id);
      assert.equal(first.length, 1);
      assert.match(first[0].body, /BRAVO/);
      assert.equal(first[0].user_id, ids[0], "delivered to the watcher only");
      const st = await watchState(id);
      assert.equal(st.deadlines.find((d: any) => d.key === "VGM").instant, Date.parse("2026-11-29T08:00:00Z"), "cut-offs come from the identified sailing");
      assert.deepEqual(st.limitations, {});
      await run(id, [vesselOf("BRAVO", "9222222", [call(voyage, "2026-12-01 12:00", "2026-11-29 15:00")])], t0 + 2000);
      assert.equal((await changes(id)).length, 1, "reported once while unchanged");
      await run(id, [vesselOf("ALPHA", "9111111", [call(voyage, "2026-12-01 10:00")])], t0 + 3000);
      await run(id, [vesselOf("CHARLIE", "9333333", [call(voyage, "2026-12-01 10:00")])], t0 + 4000);
      assert.equal((await changes(id)).length, 2, "back to the baseline, then a new swap: news again");
    }
    // Positive: the same real IMO under another voyage number (renumbered), departing within the same rotation window.
    {
      const { id, voyage } = await sailing();
      await run(id, [vesselOf("ALPHA", "9111111", [call(`${voyage}-R`, "2026-12-01 16:00")])], t0);
      const [n] = await changes(id);
      assert.ok(n, "renumbered voyage of the same vessel");
      assert.match(n.body, new RegExp(`${voyage}-R`));
    }
    // Negative / ambiguous: nothing is concluded, the limitation is stated, no notification.
    const refused: Array<[string, (voyage: string) => any[], RegExp]> = [
      ["two other vessels on the saved voyage in the same window", (v) => [vesselOf("BRAVO", "9222222", [call(v, "2026-12-01 12:00")]), vesselOf("CHARLIE", "9333333", [call(v, "2026-12-01 18:00")])], /nhiều chuyến/],
      ["the saved voyage again, but a rotation 10 days later", (v) => [vesselOf("BRAVO", "9222222", [call(v, "2026-12-11 10:00")])], /Không thấy/],
      ["another vessel on ANOTHER voyage (no shared identity)", (v) => [vesselOf("BRAVO", "9222222", [call(`${v}-X`, "2026-12-01 12:00")])], /Không thấy/],
      ["the carrier has not named the vessel yet", (v) => [vesselOf("EXAMPLE VOYAGER BI", "9801024", [call(v, "2026-12-01 12:00")], { isDummyVessel: true })], /chưa chỉ định tàu/],
      ["an IMO on one side only and different names (rename or swap?)", (v) => [vesselOf("BRAVO", undefined, [call(v, "2026-12-01 12:00")])], /không đủ IMO/],
      ["a call whose time zone is not stated", (v) => [vesselOf("BRAVO", "9222222", [{ ...call(v, "2026-12-01 12:00"), departureTimezone: undefined }])], /Không thấy/],
    ];
    for (const [label, build, message] of refused) {
      const { id, voyage } = await sailing();
      await run(id, build(voyage), t0);
      assert.equal((await changes(id)).length, 0, label);
      assert.match((await watchState(id)).limitations.itinerary, message, label);
      assert.equal((await monitorRow(id)).last_check_status, "OK", `${label}: a limitation is not a failure`);
      assert.equal((await watchState(id)).itineraryReported ?? null, null, label);
    }
    // The saved ETD without a time zone: nothing but the exact vessel+voyage can be identified.
    {
      const { id, voyage } = await sailing({ baselineEtdTimezone: undefined });
      await run(id, [vesselOf("BRAVO", "9222222", [call(voyage, "2026-12-01 12:00")])], t0);
      assert.equal((await changes(id)).length, 0);
      assert.match((await watchState(id)).limitations.itinerary, /múi giờ/);
      await run(id, [vesselOf("ALPHA", "9111111", [call(voyage, "2026-12-01 10:00")])], t0 + 1000);
      assert.deepEqual((await watchState(id)).limitations, {}, "the exact sailing is identified again: the limitation clears");
    }
  });

  await t.test("LIVE offer expiry: one clock-driven notice per actual offer, also while refreshes fail; never a price loss", async () => {
    const h = liveHarness();
    const hours = (n: number) => n * 3_600_000;
    const T0 = Date.now();
    const offerTo = (price: number, id: string, validTo: number) => liveOffer(price, { id, offerValidTo: new Date(validTo).toISOString() });
    const good = (o: any) => () => answer({ items: [o], offerAvailability: [availabilityOf("OFFERED", true)] });
    const expiredNotes = async (id: string) => liveNotes(id, "PRICE_OFFER_EXPIRED");
    const priceOf = async (id: string) => (await pool.query("SELECT watch_state FROM gfl_watch_subscriptions WHERE monitor_id=$1", [id])).rows[0].watch_state.price;

    // 1) The window ends while every refresh fails / is partial / is refused: one notice, not a price loss.
    const id = await liveMonitor();
    await pool.query("DELETE FROM gfl_notifications WHERE monitor_id=$1", [id]);
    const validTo = T0 + hours(6);
    h.reply.rates = good(offerTo(1000, "offer-1", validTo));
    assert.equal((await liveTick(id, h.sources, T0))?.failed, undefined);
    assert.equal((await priceOf(id)).offer.offerId, "offer-1");
    h.reply.rates = () => answer({ status: "ERROR", error: { category: "RATE_LIMIT", code: "429" } });
    assert.equal((await liveTick(id, h.sources, validTo - 60_000))?.failed, "RATE_LIMIT");
    assert.equal((await expiredNotes(id)).length, 0, "still valid: nothing yet");
    assert.equal((await liveTick(id, h.sources, validTo + 60_000))?.failed, "RATE_LIMIT");
    assert.equal((await expiredNotes(id)).length, 1, "validity ended during a failed refresh");
    assert.equal((await expiredNotes(id))[0].user_id, ids[0]);
    h.reply.rates = () => answer({ items: [], contractVerification: "PARTIAL" });
    await liveTick(id, h.sources, validTo + hours(1));
    h.reply.rates = () => answer({ status: "NOT_REQUESTED" });
    await liveTick(id, h.sources, validTo + hours(2));
    assert.equal((await expiredNotes(id)).length, 1, "deduplicated per offer and window");
    const state = await priceOf(id);
    assert.equal(state.status, "AVAILABLE", "expiry is not a lost price");
    assert.equal(state.misses, 0);
    assert.equal((await liveNotes(id, "PRICE_UNAVAILABLE")).length, 0);
    // The carrier dropping the expired offer is expiry too: neither a miss nor "unavailable".
    h.reply.rates = () => answer({ status: "ERROR", error: { category: "BUSINESS_RESTRICTION", code: "PRICES_OFFERS_EXPIRED" } });
    assert.equal((await liveTick(id, h.sources, validTo + hours(3)))?.failed, "OFFER_EXPIRED");
    h.reply.rates = () => answer({ status: "EMPTY", offerAvailability: [{ ...availabilityOf("NOT_OFFERED", false), reasonCode: "OFFER_EXPIRED" }] });
    assert.equal((await liveTick(id, h.sources, validTo + hours(4)))?.failed, "OFFER_EXPIRED");
    assert.equal((await priceOf(id)).misses, 0);
    assert.equal((await liveNotes(id, "PRICE_UNAVAILABLE")).length, 0);
    // 2) A successful refresh is a NEW offer (new window): it is not expired, and its own end is news again.
    const validTo2 = validTo + hours(10);
    h.reply.rates = good(offerTo(1000, "offer-2", validTo2));
    await liveTick(id, h.sources, validTo + hours(5));
    assert.equal((await priceOf(id)).offer.offerId, "offer-2");
    h.reply.rates = () => answer({ status: "ERROR", error: { category: "RATE_LIMIT", code: "429" } });
    await liveTick(id, h.sources, validTo2 - 60_000);
    assert.equal((await expiredNotes(id)).length, 1);
    await liveTick(id, h.sources, validTo2 + 60_000);
    assert.equal((await expiredNotes(id)).length, 2, "the second offer's own end");

    // 3) The offer that expires is the one the carrier priced LAST, not the older reference price: a refresh
    //    inside the price threshold moves the window but not the reference.
    const id3 = await liveMonitor();
    h.reply.rates = good(offerTo(1000, "a-1", T0 + hours(1)));
    await liveTick(id3, h.sources, T0);
    h.reply.rates = good(offerTo(1001, "a-2", T0 + hours(9)));
    await liveTick(id3, h.sources, T0 + 1000);
    const s3 = await priceOf(id3);
    assert.equal(s3.reference.subtotal, 1000, "the reference price did not move");
    assert.equal(s3.offer.offerId, "a-2");
    h.reply.rates = () => answer({ status: "ERROR", error: { category: "RATE_LIMIT", code: "429" } });
    await liveTick(id3, h.sources, T0 + hours(2));
    assert.equal((await expiredNotes(id3)).length, 0, "the refreshed offer is still valid");

    // 4) Clock only: noticed within the minute with NO carrier call at all, once.
    const id4 = await liveMonitor();
    h.reply.rates = good(offerTo(1000, "c-1", T0 + hours(3)));
    await liveTick(id4, h.sources, T0);
    const calls = { rates: h.calls.rates, schedules: h.calls.schedules };
    assert.equal(await sendOfferExpiryNotices(pool, T0 + hours(2)), 0, "not yet");
    assert.equal((await expiredNotes(id4)).length, 0);
    await sendOfferExpiryNotices(pool, T0 + hours(3) + 30_000);
    assert.equal((await expiredNotes(id4)).length, 1);
    await sendOfferExpiryNotices(pool, T0 + hours(4));
    assert.equal((await expiredNotes(id4)).length, 1, "idempotent");
    assert.deepEqual({ rates: h.calls.rates, schedules: h.calls.schedules }, calls, "no carrier call to notice elapsed time");
    assert.equal((await priceOf(id4)).status, "AVAILABLE");
    // A user who turned price alerts off is not notified; a paused monitor is not looked at.
    const id5 = await liveMonitor({}, "ITINERARY", { price: false });
    h.reply.rates = good(offerTo(1000, "d-1", T0 + hours(3)));
    await pool.query("UPDATE gfl_watch_subscriptions SET settings=jsonb_set(settings,'{alerts,price}','true') WHERE monitor_id=$1", [id5]);
    await liveTick(id5, h.sources, T0);
    await pool.query("UPDATE gfl_watch_subscriptions SET settings=jsonb_set(settings,'{alerts,price}','false') WHERE monitor_id=$1", [id5]);
    await sendOfferExpiryNotices(pool, T0 + hours(4));
    assert.equal((await expiredNotes(id5)).length, 0, "price alerts off");
    // MOCK offers carry historical windows and are never reported.
    const mockId = (await watch(a, { baseline: baselineOf({ request, vesselName: "Expiry Mock" }) })).data.id;
    await pool.query("UPDATE gfl_watch_subscriptions SET watch_state=$2 WHERE monitor_id=$1", [mockId, { price: { status: "AVAILABLE", misses: 0, reference: { currency: "USD", subtotal: 1, charges: {}, sourceMode: "MOCK", offerValidTo: "2020-01-01T00:00:00Z", observedAt: "2020-01-01T00:00:00Z" } } }]);
    await sendOfferExpiryNotices(pool, T0 + hours(4));
    assert.equal((await liveNotes(mockId, "PRICE_OFFER_EXPIRED")).length, 0);
  });

  await t.test("LIVE cut-off reminders are suspended while the sailing cannot be identified, and resume only on carrier-confirmed deadlines", async () => {
    const vgmAt = Date.parse("2026-11-29T05:00:00Z"); // VGM 2026-11-29 12:00 UTC+7
    const h24 = vgmAt - 23 * 3_600_000; // inside the T-24h window
    const h4 = vgmAt - 3 * 3_600_000; // inside the T-4h window
    let n = 0;
    const voyage = () => `D${++n}E`;
    const callOf = (v: string, vgm: string) => ({
      transportCallReference: `T-${v}`,
      unlocode: "VNHPH",
      locationName: "Hai Phong",
      carrierImportVoyageNumber: "",
      carrierExportVoyageNumber: v,
      departureDateTime: "2026-12-01 10:00",
      departureTimezone: "UTC+7",
      cutOffs: [{ code: "VGM", dcsaCode: "VCO", name: "VGM", timestamp: vgm, timezone: "UTC+7", status: "PROVIDED_IN_SNAPSHOT", standardDefinition: "" }],
    });
    const ship = (name: string, imo: string | undefined, calls: any[], over: Record<string, unknown> = {}) => ({
      id: `V-${name}`, carrierCode: "HLCU", carrierName: "Hapag-Lloyd", sourceMode: "LIVE", sourceLabelVi: "LIVE", carrierServiceCode: "FE3", carrierServiceName: "FE3",
      isDummyVessel: false, vesselName: name, ...(imo ? { vesselIMONumber: imo } : {}), transportCalls: calls, ...over,
    });
    const h = liveHarness();
    const setup = async () => {
      const v = voyage();
      const id = await liveMonitor({ vesselName: "ALPHA", vesselIMONumber: "9111111", voyage: v, baselineEtd: "2026-12-01 10:00", baselineEtdTimezone: "UTC+7", request: undefined }, "ITINERARY", { price: false });
      await pool.query("UPDATE gfl_monitors SET baseline=baseline-'request' WHERE id=$1", [id]);
      const run = (vessels: any[], now: number) => {
        h.reply.schedules = () => answer({ items: vessels });
        return liveTick(id, h.sources, now);
      };
      const identified = (vgm = "2026-11-29 12:00") => [ship("ALPHA", "9111111", [callOf(v, vgm)])];
      return { id, v, run, identified };
    };
    const reminders = async (id: string) => liveNotes(id, "CUTOFF_APPROACHING");
    // Other tests' monitors share this database: count only this monitor's reminders.
    const remind = async (id: string, now: number) => {
      const before = (await reminders(id)).length;
      await sendDeadlineReminders(pool, now);
      return (await reminders(id)).length - before;
    };
    const counts = async (id: string) =>
      (await pool.query("SELECT (SELECT count(*) FROM gfl_alerts WHERE monitor_id=$1)::int a,(SELECT count(*) FROM gfl_observations WHERE monitor_id=$1)::int o", [id])).rows[0];
    const t0 = vgmAt - 40 * 3_600_000;

    // 1) identified → ambiguous / unverifiable: the last values are kept as history but no reminder looks current.
    const s1 = await setup();
    await s1.run(s1.identified(), t0);
    await s1.run(s1.identified("2026-11-29 12:30"), t0 + 1000); // a cut-off move: shared evidence exists before the gap
    const before = await counts(s1.id);
    assert.ok(before.a >= 1 && before.o >= 1);
    const verified = (await watchState(s1.id)).deadlines;
    assert.equal((await watchState(s1.id)).deadlinesUnverified, undefined);
    const ambiguous = [ship("BRAVO", "9222222", [callOf(s1.v, "2026-11-29 12:00")]), ship("CHARLIE", "9333333", [callOf(s1.v, "2026-11-29 12:00")])];
    await s1.run(ambiguous, t0 + 2000);
    let st = await watchState(s1.id);
    assert.match(st.deadlinesUnverified.reason, /nhiều chuyến/);
    assert.ok(st.deadlinesUnverified.lastVerifiedAt, "when it was last verified is kept");
    assert.deepEqual(st.deadlines, verified, "historical deadline evidence is untouched");
    assert.equal(await remind(s1.id, h24), 0, "T-24h crossed while unverified: no reminder");
    await s1.run([ship("EXAMPLE VOYAGER BI", "9801024", [callOf(s1.v, "2026-11-29 12:00")], { isDummyVessel: true })], h24); // unverifiable
    assert.equal((await watchState(s1.id)).deadlinesUnverified.since, st.deadlinesUnverified.since, "the unverified period is one episode");
    assert.equal(await remind(s1.id, h4), 0, "T-4h crossed while unverified: no reminder");
    assert.equal((await reminders(s1.id)).length, 0);
    assert.deepEqual(await counts(s1.id), before, "alerts and observations are history: nothing erased or added");
    // A transient failure is not a verification gap and does not change the flag either way.
    h.reply.schedules = () => answer({ status: "ERROR", error: { category: "RATE_LIMIT" } });
    assert.equal((await liveTick(s1.id, h.sources, h4))?.failed, "RATE_LIMIT");
    assert.ok((await watchState(s1.id)).deadlinesUnverified);

    // 2) the carrier identifies the sailing again and states its deadlines: reminders resume, once per offset, no false "change".
    const alertsBefore = (await counts(s1.id)).a;
    await s1.run(s1.identified("2026-11-29 12:00"), h4);
    st = await watchState(s1.id);
    assert.equal(st.deadlinesUnverified, undefined);
    assert.equal(st.deadlinesVerifiedAt, new Date(h4).toISOString());
    assert.equal((await counts(s1.id)).a, alertsBefore, "re-baselined: no CUTOFF_CHANGED against unconfirmed values");
    assert.equal(await remind(s1.id, h4), 1, "resumed: the nearest (T-4h) offer");
    assert.equal((await reminders(s1.id)).length, 1);
    assert.equal(await remind(s1.id, h4 + 60_000), 0, "deduplicated");
    assert.equal((await reminders(s1.id))[0].user_id, ids[0]);
    // After resume a per-user setting still applies.
    await pool.query("UPDATE gfl_watch_subscriptions SET settings=jsonb_set(settings,'{alerts,deadlines}','false') WHERE monitor_id=$1", [s1.id]);
    await pool.query("DELETE FROM gfl_notifications WHERE monitor_id=$1", [s1.id]);
    assert.equal(await remind(s1.id, h4 + 120_000), 0, "deadline alerts off for this user");

    // 3) paused / closed watchers are excluded even with verified deadlines.
    const s3 = await setup();
    await s3.run(s3.identified(), t0);
    assert.equal(await remind(s3.id, h4), 1, "verified and ACTIVE: reminded");
    await pool.query("DELETE FROM gfl_notifications WHERE monitor_id=$1", [s3.id]);
    for (const state of ["PAUSED", "CLOSED"]) {
      await pool.query("UPDATE gfl_watch_subscriptions SET state=$2 WHERE monitor_id=$1", [s3.id, state]);
      assert.equal(await remind(s3.id, h4 + 1000), 0, state);
    }
    // 4) a limitation (the source can no longer serve the schedule) also suspends; TEST/MOCK monitors never carry the flag.
    const s4 = await setup();
    await s4.run(s4.identified(), t0);
    h.reply.schedules = () => answer({ sourceMode: "MOCK", items: [] });
    await liveTick(s4.id, h.sources, t0 + 5000);
    assert.match((await watchState(s4.id)).deadlinesUnverified.reason, /MOCK/);
    assert.equal(await remind(s4.id, h4), 0);
    const mock = (await pool.query("SELECT count(*)::int c FROM gfl_monitors WHERE data_kind='TEST' AND watch_state ? 'deadlinesUnverified'")).rows[0].c;
    assert.equal(mock, 0);
  });

  await t.test("reminders are atomic with eligibility: no reminder from state a committed transaction has revoked, no waiting, no deadlock", async () => {
    const vgmAt = Date.parse("2026-11-29T05:00:00Z");
    const h4 = vgmAt - 3 * 3_600_000;
    let n = 0;
    const deadlines = [{ key: "VGM", labelVi: "VGM", at: "2026-11-29 12:00", timezone: "UTC+7", instant: vgmAt }];
    const reminders = async (id: string, user?: string) => (await liveNotes(id, "CUTOFF_APPROACHING")).filter((r) => !user || r.user_id === user);
    const unverified = JSON.stringify({ deadlinesUnverified: { since: "2026-11-28T00:00:00Z", reason: "test" } });
    /** A verified LIVE monitor: private (creator only) or workspace-owned (every staff account subscribed). */
    const verified = async (workspace = false) => {
      const id = randomUUID();
      await pool.query("INSERT INTO gfl_monitors(id,baseline,data_kind,source,created_by,target_kind,watch_state) VALUES($1,$2,'LIVE','STAFF_INPUT',$3,'ITINERARY',$4)", [
        id,
        baselineOf({ carrierServiceCode: "FE3", voyage: `AT${++n}E`, baselineEtd: "2026-12-01 10:00", baselineEtdTimezone: "UTC+7" }),
        workspace ? null : ids[0],
        { deadlines, deadlinesVerifiedAt: "2026-11-28T00:00:00Z" },
      ]);
      await pool.query("UPDATE gfl_watch_subscriptions SET settings=$2 WHERE monitor_id=$1", [id, { alerts: { schedule: true, price: false, deadlines: true } }]);
      return id;
    };
    // Every session ends exactly once; whatever a failed assertion leaves open is rolled back in `finally`.
    const sessions = new Sessions(pool);
    const session = () => sessions.begin();
    const within = async <T,>(work: Promise<T>, label: string, ms = 4000) =>
      Promise.race([work, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`blocked: ${label}`)), ms))]);
    const flag = (id: string, c: { query: (q: string, v?: unknown[]) => Promise<unknown> }) =>
      c.query("UPDATE gfl_monitors SET watch_state=watch_state||$2::jsonb WHERE id=$1", [id, unverified]);

    try {
    // 1) A suspension that is mid-flight (row held, uncommitted): the scheduler neither waits nor reminds; after the
    //    commit there is still no reminder. If that transaction rolls back, the next tick delivers exactly one.
    const inFlight = async (commit: boolean) => {
      const id = await verified(); // created per run: the other run's monitor must not be eligible meanwhile
      const x = await session();
      await flag(id, x);
      await within(sendDeadlineReminders(pool, h4), "scheduler behind an in-flight suspension");
      assert.equal((await reminders(id)).length, 0, "skipped while the suspension is in flight");
      await (commit ? x.commit() : x.rollback());
      return id;
    };
    const a = await inFlight(true);
    const b = await inFlight(false);
    await sendDeadlineReminders(pool, h4);
    assert.equal((await reminders(a)).length, 0, "no stale reminder after the suspension committed");
    assert.equal((await reminders(b)).length, 1, "rolled back: still verified, exactly one valid reminder");
    await sendDeadlineReminders(pool, h4 + 1000);
    assert.equal((await reminders(b)).length, 1, "deduplicated");

    // 2) The scheduler has already locked the rows: the invalidating transaction WAITS for it, so the reminder
    //    (eligible when decided) commits first, and nothing is delivered once the invalidation has committed.
    const c = await verified();
    const x2 = await session();
    let invalidated = false;
    let inval: Promise<unknown> = Promise.resolve();
    const sent = await sendDeadlineReminders(pool, h4, {
      afterLock: async (monitorId) => {
        if (monitorId !== c) return;
        inval = flag(c, x2).then(() => x2.commit()).then(() => (invalidated = true));
        await new Promise((r) => setTimeout(r, 500));
        assert.equal(invalidated, false, "the invalidating write waits for the locked reminder transaction");
      },
    });
    assert.ok(sent >= 1);
    await within(inval, "the invalidation after the reminder committed");
    assert.equal((await reminders(c)).length, 1, "decided while eligible: exactly one reminder");
    await pool.query("DELETE FROM gfl_notifications WHERE monitor_id=$1", [c]);
    await sendDeadlineReminders(pool, h4 + 2000);
    assert.equal((await reminders(c)).length, 0, "after the committed suspension nothing more is sent");

    // 3) Subscription pause/close during generation (workspace monitor: three staff subscribers).
    const [uA, uB, uC] = ids;
    const w1 = await verified(true);
    const x3 = await session();
    await x3.query("UPDATE gfl_watch_subscriptions SET state='PAUSED' WHERE monitor_id=$1 AND user_id=$2", [w1, uB]);
    await within(sendDeadlineReminders(pool, h4), "scheduler behind an in-flight pause");
    assert.deepEqual([(await reminders(w1, uA)).length, (await reminders(w1, uB)).length, (await reminders(w1, uC)).length], [1, 0, 1], "the locked subscriber is skipped, the others are reminded once");
    await x3.rollback();
    await sendDeadlineReminders(pool, h4 + 1000);
    assert.equal((await reminders(w1, uB)).length, 1, "rolled back: the retry delivers exactly one");
    const w2 = await verified(true);
    const x4 = await session();
    await x4.query("UPDATE gfl_watch_subscriptions SET state='CLOSED',closed_at=now() WHERE monitor_id=$1 AND user_id=$2", [w2, uB]);
    await sendDeadlineReminders(pool, h4);
    await x4.commit();
    await sendDeadlineReminders(pool, h4 + 1000);
    assert.equal((await reminders(w2, uB)).length, 0, "closed: nothing, before or after the commit");
    assert.deepEqual([(await reminders(w2, uA)).length, (await reminders(w2, uC)).length], [1, 1]);
    // Pause arriving while the scheduler holds the rows (the writer waits; later runs exclude the user).
    const w3 = await verified(true);
    const x5 = await session();
    let paused = false;
    let pausing: Promise<unknown> = Promise.resolve();
    await sendDeadlineReminders(pool, h4, {
      afterLock: async (monitorId) => {
        if (monitorId !== w3) return;
        pausing = x5.query("UPDATE gfl_watch_subscriptions SET state='PAUSED' WHERE monitor_id=$1 AND user_id=$2", [w3, uB]).then(() => x5.commit()).then(() => (paused = true));
        await new Promise((r) => setTimeout(r, 400));
        assert.equal(paused, false, "the pause waits for the reminder transaction");
      },
    });
    await within(pausing, "pause after the reminder committed");
    await pool.query("DELETE FROM gfl_notifications WHERE monitor_id=$1", [w3]);
    await sendDeadlineReminders(pool, h4 + 1000);
    assert.deepEqual([(await reminders(w3, uA)).length, (await reminders(w3, uB)).length, (await reminders(w3, uC)).length], [1, 0, 1], "a paused user is excluded from then on");

    // 4) No deadlock with monitor checks (monitor → subscriptions) or subscription writers (subscription → monitor).
    const verifiedEvidence = (v: string) => ({
      schedule: {
        complete: true,
        schedule: { vesselName: "ALPHA", voyageNumber: v, cutOffs: [{ code: "VGM", dcsaCode: "VCO", name: "VGM", timestamp: "2026-11-29 12:00", timezone: "UTC+7", status: "PROVIDED_IN_SNAPSHOT", standardDefinition: "" }], pol: { name: "H", unlocode: "VNHPH" }, pod: { name: "D", unlocode: "DEHAM" }, etd: "", eta: "" } as any,
        identity: { vesselChanged: false, voyageChanged: false },
      },
    });
    const check = (id: string, evidence: any, now: number) =>
      transaction(pool, async (db) => applyWatchChecks(db, (await db.query("SELECT * FROM gfl_monitors WHERE id=$1 FOR UPDATE", [id])).rows[0], evidence, now));
    const s1 = await liveMonitor({ vesselName: "ALPHA", voyage: `AS${++n}E`, baselineEtd: "2026-12-01 10:00", baselineEtdTimezone: "UTC+7", request: undefined }, "ITINERARY", { price: false });
    await pool.query("UPDATE gfl_monitors SET baseline=baseline-'request' WHERE id=$1", [s1]);
    const v1 = (await monitorRow(s1)).baseline.voyage;
    await check(s1, verifiedEvidence(v1), h4 - 5000);
    for (let i = 0; i < 12; i++)
      await within(
        Promise.all([
          sendDeadlineReminders(pool, h4 + i),
          check(s1, i % 2 ? verifiedEvidence(v1) : { schedule: { complete: true, schedule: null, note: "ambiguous" } }, h4 + i),
          pool.query("UPDATE gfl_watch_subscriptions SET settings=jsonb_set(settings,'{priceThresholdPct}',to_jsonb($2::int)) WHERE monitor_id=$1", [s1, 3 + (i % 5)]),
        ]),
        `reminders × check × settings #${i}`,
        8000,
      );
    const s2 = await verified();
    for (let i = 0; i < 12; i++)
      await within(
        Promise.all([
          sendDeadlineReminders(pool, h4 + i),
          pool.query("UPDATE gfl_watch_subscriptions SET state=$2 WHERE monitor_id=$1", [s2, i % 2 ? "ACTIVE" : "PAUSED"]),
        ]),
        `reminders × subscription flip #${i}`,
        8000,
      );
    // The existing history survived all of it.
    assert.equal((await pool.query("SELECT count(*)::int c FROM gfl_monitors WHERE id=ANY($1)", [[a, b, c, s1, s2]])).rows[0].c, 5);
    } finally {
      await sessions.closeAll(); // unblocks any waiter and releases each client exactly once
    }
  });

  await t.test("worker: a slow carrier answer neither loses its result nor repeats the call; no lock or transaction is held across it", async () => {
    process.env.MONITOR_LIVE_ENABLED = "true";
    try {
      const id = await liveMonitor();
      await pool.query("DELETE FROM gfl_notifications");
      await pool.query("UPDATE gfl_monitor_jobs SET state='CANCELLED',lease_token=NULL,lease_until=NULL WHERE state IN ('PENDING','RUNNING')");
      await pool.query("UPDATE gfl_monitors SET next_check_at=now()+interval '1 day' WHERE id<>$1", [id]);
      await pool.query("UPDATE gfl_monitors SET next_check_at=now()-interval '1 minute' WHERE id=$1", [id]);
      assert.equal(await enqueueDueMonitors(pool, { liveEnabled: true }), 1);
      const h = liveHarness();
      h.reply.delayMs = 4500; // longer than the 2 s lease below
      h.reply.rates = () => answer({ items: [liveOffer(1000)], offerAvailability: [availabilityOf("OFFERED", true)] });
      h.reply.schedules = () => answer({ items: [] });
      const job = (await claimJob(pool, 2))!;
      const running = processJob(pool, job, undefined, h.sources);
      // While the call is in flight: another worker cannot reclaim the job (heartbeat), and the monitor
      // row is not locked by a transaction waiting on the carrier.
      await new Promise((r) => setTimeout(r, 2600));
      assert.equal(await claimJob(pool), null, "lease kept alive during the slow call");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout='500ms'");
        await client.query("UPDATE gfl_monitors SET last_error_code=last_error_code WHERE id=$1", [id]); // needs the row lock
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      assert.equal(await running, true);
      assert.equal(h.calls.rates, 1, "exactly one quota-consuming call");
      assert.equal((await pool.query("SELECT state FROM gfl_monitor_jobs WHERE id=$1", [job.id])).rows[0].state, "SUCCEEDED");
      assert.equal((await monitorRow(id)).last_check_status, "OK", "the result was stored");
      assert.equal(await claimJob(pool), null);
    } finally {
      delete process.env.MONITOR_LIVE_ENABLED;
    }
  });

  await t.test("worker: a job whose carrier call started is never re-run after a crash; a dropped phase discards the answer without a repeat", async () => {
    process.env.MONITOR_LIVE_ENABLED = "true";
    try {
      const id = await liveMonitor();
      const h = liveHarness();
      h.reply.rates = () => answer({ items: [liveOffer(1000)], offerAvailability: [availabilityOf("OFFERED", true)] });
      h.reply.schedules = () => answer({ items: [] });
      await pool.query("UPDATE gfl_monitor_jobs SET state='CANCELLED',lease_token=NULL,lease_until=NULL WHERE state IN ('PENDING','RUNNING')");
      await pool.query("UPDATE gfl_monitors SET next_check_at=now()+interval '1 day'");
      // (a) crash after the call started: the lease expires; the job fails instead of being claimed again.
      const crashed = randomUUID();
      await pool.query(
        "INSERT INTO gfl_monitor_jobs(id,monitor_id,baseline_version,request_key,state,attempts,lease_token,lease_until,external_call_at) SELECT $1,id,version,$2,'RUNNING',1,$3,now()-interval '1 second',now()-interval '5 seconds' FROM gfl_monitors WHERE id=$4",
        [crashed, randomUUID(), randomUUID(), id],
      );
      assert.equal(await claimJob(pool), null, "not claimed again");
      const row = (await pool.query("SELECT state,error FROM gfl_monitor_jobs WHERE id=$1", [crashed])).rows[0];
      assert.equal(row.state, "FAILED");
      assert.match(row.error, /not repeated/);
      assert.equal(h.calls.rates, 0);
      // A job that never reached the carrier is still recovered as before.
      const plain = randomUUID();
      await pool.query(
        "INSERT INTO gfl_monitor_jobs(id,monitor_id,baseline_version,request_key,state,attempts,lease_token,lease_until) SELECT $1,id,version,$2,'RUNNING',1,$3,now()-interval '1 second' FROM gfl_monitors WHERE id=$4",
        [plain, randomUUID(), randomUUID(), id],
      );
      assert.equal((await claimJob(pool))?.id, plain);
      await pool.query("UPDATE gfl_monitor_jobs SET state='CANCELLED',lease_token=NULL,lease_until=NULL WHERE id=$1", [plain]);
      // (b) an error after the call started fails permanently (no retry loop).
      const errored = randomUUID();
      const token = randomUUID();
      await pool.query(
        "INSERT INTO gfl_monitor_jobs(id,monitor_id,baseline_version,request_key,state,attempts,lease_token,lease_until,external_call_at) SELECT $1,id,version,$2,'RUNNING',1,$3,now()+interval '30 seconds',now() FROM gfl_monitors WHERE id=$4",
        [errored, randomUUID(), token, id],
      );
      await failJob(pool, { id: errored, lease_token: token }, "MONITORING_ERROR");
      assert.equal((await pool.query("SELECT state FROM gfl_monitor_jobs WHERE id=$1", [errored])).rows[0].state, "FAILED");
      // (c) the job is cancelled while the carrier answers: the answer is discarded, nothing is re-fetched.
      await pool.query("UPDATE gfl_monitors SET next_check_at=now()-interval '1 minute' WHERE id=$1", [id]);
      await enqueueDueMonitors(pool, { liveEnabled: true });
      h.reply.delayMs = 800;
      await pool.query("DELETE FROM gfl_notifications");
      const job = (await claimJob(pool))!;
      const running = processJob(pool, job, undefined, h.sources);
      await new Promise((r) => setTimeout(r, 300));
      await pool.query("UPDATE gfl_monitor_jobs SET state='CANCELLED' WHERE id=$1", [job.id]);
      assert.equal(await running, false);
      assert.equal(h.calls.rates, 1);
      assert.equal((await monitorRow(id)).consecutive_failures, 0, "no result was applied");
      // (d) a call that exceeds the time limit is a failed check (health), still never repeated.
      const slow = liveHarness();
      slow.reply.delayMs = 400;
      slow.reply.rates = () => answer({ items: [] });
      slow.reply.schedules = () => answer({ items: [] });
      const m = await monitorRow(id);
      const evidence = await transaction(pool, async (db) => collectEvidence(db, m, (await planWatchChecks(db, m))!, slow.sources, 50));
      assert.equal(evidence.price?.errorCode, "TIMEOUT");
      assert.equal(evidence.price?.complete, false);
    } finally {
      delete process.env.MONITOR_LIVE_ENABLED;
    }
  });

  await t.test('flexible settings: personal price modes, selected cut-offs, reminders and shared cadence stay isolated',async () => {
    process.env.GFL_DATA_MODE='TEST';process.env.MONITOR_LIVE_ENABLED='false';
    complete=true;throwCode=null;
    const m=await watch(a,{baseline:baselineOf({voyage:'UX-SETTINGS',request}),settings:{intervalMinutes:75,priceAlertMode:'ALL_CHANGES',cutoffCategories:['SI','DG'],deadlineOffsetsHours:[48,24,12,6,4,2,1],alerts:{schedule:false}}});
    assert.equal(m.status,201);
    const id=m.data.id;
    await watch(b,{baseline:baselineOf({voyage:'UX-SETTINGS',request}),settings:{intervalMinutes:30,priceThresholdPct:2,priceAlertMode:'PERCENT_THRESHOLD',cutoffCategories:['VGM','CY'],alerts:{schedule:false}}});
    await watch(c,{baseline:baselineOf({voyage:'UX-SETTINGS',request}),settings:{intervalMinutes:360,priceAlertMode:'STATUS_ONLY',cutoffCategories:['OTHER'],alerts:{schedule:false}}});
    await pool.query("UPDATE gfl_monitors SET baseline=baseline||'{\"scheduleId\":\"UX-SETTINGS\"}'::jsonb WHERE id=$1",[id]);
    const dto=(await a(`operations/monitoring/${id}`)).data;
    assert.equal(dto.monitoring.sharedIntervalMinutes,30);assert.equal(dto.monitoring.liveEnabled,false);
    assert.equal(dto.active_settings,undefined);assert.ok(!JSON.stringify(dto).includes('STATUS_ONLY'));
    assert.equal((await b(`operations/monitoring/${id}`)).data.settings.intervalMinutes,30);
    const cut=(hour:number)=>({vesselName:'Engine Vessel',voyageNumber:'UX-SETTINGS',pol:{name:'H'},pod:{name:'D'},etd:'2026-12-05 10:00',eta:'2027-01-05 10:00',
      cutOffs:[['DOC','DCO'],['VGM','VCO'],['FCL','FCO'],['DGD','DGC'],['SHI','SHI']].map(([code,dcsaCode])=>({code,dcsaCode,name:code,timestamp:`2026-12-03 ${hour}:00`,timezone:'UTC+7',status:'PROVIDED_IN_SNAPSHOT',standardDefinition:''}))});
    offers=[offer(1000,{scheduleId:'UX-SETTINGS'})];schedule=cut(17);
    await tick(id,iso('2026-11-14T00:00:00Z'));
    await pool.query('DELETE FROM gfl_notifications');
    const notes=async(user:string)=>(await pool.query('SELECT type,data FROM gfl_notifications WHERE user_id=$1 AND monitor_id=$2 ORDER BY created_at,id',[user,id])).rows;
    offers=[offer(1001,{scheduleId:'UX-SETTINGS'})];schedule=cut(18);
    await tick(id,iso('2026-11-14T06:00:00Z'));
    assert.equal((await notes(ids[0])).filter(n=>n.type==='PRICE_INCREASED').length,1,'small genuine move alerts ALL without waiting for reminders');
    assert.equal((await notes(ids[1])).filter(n=>n.type.startsWith('PRICE_')).length,0);
    assert.equal((await notes(ids[2])).filter(n=>n.type.startsWith('PRICE_')).length,0);
    assert.deepEqual((await notes(ids[0])).filter(n=>n.type==='CUTOFF_CHANGED').map(n=>n.data.key).sort(),['DGD','DOC']);
    assert.deepEqual((await notes(ids[1])).filter(n=>n.type==='CUTOFF_CHANGED').map(n=>n.data.key).sort(),['FCL','VGM']);
    assert.deepEqual((await notes(ids[2])).filter(n=>n.type==='CUTOFF_CHANGED').map(n=>n.data.key),['SHI']);
    for (const [cl, keys] of [[a, ['DGD','DOC']], [b, ['FCL','VGM']], [c, ['SHI']]] as const) {
      const visible = (await cl('operations/alerts')).data as any[];
      assert.deepEqual(visible.filter(x => x.monitor_id === id && x.result.status === 'CUTOFF_CHANGED').map(x => x.result.data.key).sort(), keys,
        'personal read visibility uses the same exact aliases and OTHER group as delivery');
    }
    const reminderAt=iso('2026-12-03T08:00:00Z');
    await sendDeadlineReminders(pool,reminderAt);
    assert.deepEqual((await notes(ids[0])).filter(n=>n.type==='CUTOFF_APPROACHING').map(n=>n.data.key).sort(),['DGD','DOC']);
    assert.deepEqual((await notes(ids[1])).filter(n=>n.type==='CUTOFF_APPROACHING').map(n=>n.data.key).sort(),['FCL','VGM']);
    assert.deepEqual((await notes(ids[2])).filter(n=>n.type==='CUTOFF_APPROACHING').map(n=>n.data.key),['SHI']);
    const counts=await Promise.all(ids.map(async u=>(await notes(u)).length));
    await sendDeadlineReminders(pool,reminderAt);assert.deepEqual(await Promise.all(ids.map(async u=>(await notes(u)).length)),counts);
    await a(`operations/monitoring/${id}/subscription`,'PATCH',{settings:{cutoffCategories:[]}});
    assert.equal((await a(`operations/monitoring/${id}`)).data.settings.alerts.deadlines,false);
    const before=(await notes(ids[0])).filter(n=>n.type.startsWith('CUTOFF_')).length;
    schedule=cut(19);offers=[offer(1100,{scheduleId:'UX-SETTINGS'})];
    await tick(id,iso('2026-11-14T12:00:00Z'));
    await sendDeadlineReminders(pool,reminderAt);
    assert.equal((await notes(ids[0])).filter(n=>n.type.startsWith('CUTOFF_')).length,before,'none means no changes or reminders');
    assert.equal((await notes(ids[1])).filter(n=>n.type==='PRICE_INCREASED').length,1);
    assert.equal((await notes(ids[2])).filter(n=>n.type.startsWith('PRICE_')).length,0);
    complete=false;offers=[];const priceCount=(await notes(ids[0])).filter(n=>n.type.startsWith('PRICE_')).length;
    await tick(id,iso('2026-11-14T18:00:00Z'));await tick(id,iso('2026-11-15T00:00:00Z'));
    assert.equal((await notes(ids[0])).filter(n=>n.type.startsWith('PRICE_')).length,priceCount,'incomplete answers never establish price loss');
  });

  await t.test('personal cut-off visibility: disjoint selections drive alerts, counters and attention without changing shared evidence', async () => {
    process.env.GFL_DATA_MODE = 'TEST';
    process.env.MONITOR_LIVE_ENABLED = 'false';
    const baseline = baselineOf({ voyage: 'PERSONAL-CUTOFF' });
    const created = await watch(a, { baseline, settings: { cutoffCategories: ['SI'] } });
    assert.equal(created.status, 201);
    const id = created.data.id;
    assert.equal((await watch(b, { baseline, settings: { cutoffCategories: ['VGM'] } })).data.id, id);
    await pool.query("UPDATE gfl_monitors SET baseline=baseline||'{\"scheduleId\":\"PERSONAL-CUTOFF\"}'::jsonb WHERE id=$1", [id]);
    const attention = async (cl: typeof a) => (await cl('operations/monitoring/counts')).data.attention;
    const before = await Promise.all([attention(a), attention(b)]);
    const published = (si: number, vgm: number) => ({
      vesselName: 'Engine Vessel', voyageNumber: 'PERSONAL-CUTOFF', pol: { name: 'H' }, pod: { name: 'D' },
      etd: baseline.baselineEtd, eta: baseline.baselineEta,
      cutOffs: [['DOC', si], ['VCO', vgm]].map(([code, hour]) => ({
        code, name: code, timestamp: `2026-11-30 ${hour}:00`, timezone: 'UTC+7', status: 'PROVIDED_IN_SNAPSHOT', standardDefinition: '',
      })),
    });
    const personal = async (cl: typeof a) => ((await cl('operations/alerts')).data as any[]).filter(x => x.monitor_id === id);
    const inAttention = async (cl: typeof a) => ((await cl('operations/monitoring?filter=attention')).data as any[]).some(x => x.id === id);
    schedule = published(17, 17);
    await tick(id, iso('2026-11-15T00:00:00Z'));
    schedule = published(18, 17);
    await tick(id, iso('2026-11-15T06:00:00Z'));
    assert.equal((await a(`operations/monitoring/${id}`)).data.has_open_alert, true);
    assert.equal((await b(`operations/monitoring/${id}`)).data.has_open_alert, false, 'SI is not an actionable alert for VGM-only B');
    assert.deepEqual(await Promise.all([attention(a), attention(b)]), [before[0] + 1, before[1]]);
    assert.deepEqual(await Promise.all([inAttention(a), inAttention(b)]), [true, false]);
    assert.deepEqual((await personal(a)).map(x => x.result.data.key), ['DOC']);
    assert.deepEqual(await personal(b), []);
    schedule = published(18, 18);
    await tick(id, iso('2026-11-15T12:00:00Z'));
    for (const [cl, key] of [[a, 'DOC'], [b, 'VCO']] as const) {
      const alerts = await personal(cl);
      assert.deepEqual(alerts.map(x => x.result.data.key), [key]);
      assert.equal(monitoringCounts([], alerts).actionable, 1, 'shell counters receive only personal alerts');
      const history = (await cl(`operations/monitoring/${id}/history`)).data.alerts as any[];
      assert.equal(history.length, 2, 'both shared evidence records remain accessible');
      assert.deepEqual(history.filter(x => x.matches_preferences).map(x => x.result.data.key), [key]);
      assert.ok(history.every(x => x.state === 'OPEN' && x.version === 1 && x.actions.length === 0), 'read projection never rewrites shared state');
    }
    assert.deepEqual(await Promise.all([attention(a), attention(b)]), [before[0] + 1, before[1] + 1]);
    assert.equal((await c(`operations/monitoring/${id}/history`)).status, 404, 'audit still requires ownership');
    await a(`operations/monitoring/${id}/subscription`, 'PATCH', { settings: { cutoffCategories: [] } });
    assert.equal(await inAttention(a), false);
    assert.equal(await attention(a), before[0]);
    assert.deepEqual(await personal(a), []);
    assert.equal((await a(`operations/monitoring/${id}/history`)).data.alerts.length, 2);
    // Old subscriptions without the new field keep their explicit all/none behavior.
    for (const enabled of [false, true]) {
      await pool.query('UPDATE gfl_watch_subscriptions SET settings=$3 WHERE monitor_id=$1 AND user_id=$2', [id, ids[1], { alerts: { deadlines: enabled } }]);
      assert.equal((await personal(b)).length, enabled ? 2 : 0);
      assert.equal(await inAttention(b), enabled);
      assert.equal((await b(`operations/monitoring/${id}`)).data.has_open_alert, enabled);
    }
  });

  await t.test("the watch engine has no write path to quotations or bookings", () => {
    for (const file of ["../backend/watchEngine.ts", "../backend/monitorWorker.ts", "../backend/notifications.ts"]) {
      const text = readFileSync(new URL(file, import.meta.url), "utf8");
      assert.doesNotMatch(text, /createQuotation|quotations\/create|createQuotationFromOffer|INSERT INTO gfl_(quotes|quote_revisions|bookings)|\/bookings/i, file);
    }
  });
});
