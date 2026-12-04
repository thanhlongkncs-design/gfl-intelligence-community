import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import { openDatabase, migrate, transaction } from "../backend/db.ts";
import { applyWatchChecks, sendOfferExpiryNotices } from "../backend/watchEngine.ts";
import { Sessions, lockWaiter } from "./pgSessions.ts";

/**
 * Lock protocol: a monitor's row is locked BEFORE any of its subscription rows, everywhere. Checks already
 * did (lockJob → subscriptions); these tests hold a check's monitor lock in one PostgreSQL session, fire the
 * real API/engine paths from others, wait until they are parked on a lock (pg_stat_activity, no sleeps) and
 * then let the check go on to its subscriptions, exactly like processJob's last phase. Any lock inversion shows
 * up as 40P01 (one side aborted) instead of two commits.
 */
const baselineOf = (vessel: string, over: Record<string, unknown> = {}) => ({
  carrierCode: "HLCU",
  vesselName: vessel,
  voyage: "100E",
  polCode: "VNHPH",
  podCode: "DEHAM",
  baselineEtd: "2026-12-01 10:00",
  baselineEta: "2027-01-01 10:00",
  request: { equipmentType: "40HC", quantity: 1, productType: "QUICK_QUOTES", cargoGrossWeightKg: 20000 },
  ...over,
});
const evidence = { price: { complete: true, offers: [] } };

test("monitor → subscription lock order: checks, subscription writers and notification jobs never deadlock", async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith("_test"));
  Object.assign(process.env, {
    DATABASE_URL: url,
    NODE_ENV: "test",
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    GFL_MONITOR_SCHEDULER: "off",
    SESSION_SECRET: "watch-locks-session-secret-32-chars!!",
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
    password = "lock-test-password";
  for (const id of ids)
    await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [id, `${id}@gfl.test`, await bcrypt.hash(password, 4)]);
  const { createApplication } = await import("../backend/server.ts");
  const app = await createApplication();
  const server = createServer(app.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
  const sessions = new Sessions(pool);
  t.after(async () => {
    await sessions.closeAll();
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
  const customer = (await a("operations/customers", "POST", { name: "Lock Customer", notes: "" })).data;
  let n = 0;
  /** A private watch of user A (single subscriber): a state change flips the monitor's own state. */
  const privateWatch = async () => (await a("operations/monitoring", "POST", { baseline: baselineOf(`LOCK-${++n}`) })).data.id as string;
  const monitor = async (id: string) => (await pool.query("SELECT * FROM gfl_monitors WHERE id=$1", [id])).rows[0];
  const subs = async (id: string) => (await pool.query("SELECT user_id,state,settings,watch_state FROM gfl_watch_subscriptions WHERE monitor_id=$1 ORDER BY user_id", [id])).rows;

  /**
   * A check holds the monitor lock (lockJob); `writer` starts and parks on a lock; the check then goes on to
   * its subscriptions (planWatchChecks FOR UPDATE, price state) and commits; the writer must then complete.
   */
  const raceWithCheck = async <T,>(monitorId: string, writer: () => Promise<T>) => {
    const s = new Sessions(pool);
    try {
      const check = await s.begin();
      await check.query("SELECT * FROM gfl_monitors WHERE id=$1 FOR UPDATE", [monitorId]);
      const pending = writer().then((r) => ({ r }), (e) => ({ e }));
      await lockWaiter(pool, [check.pid]);
      const m = (await check.query("SELECT * FROM gfl_monitors WHERE id=$1", [monitorId])).rows[0];
      const outcome = await applyWatchChecks(check.client, m, evidence, Date.now());
      await check.commit();
      const w: any = await pending;
      if (w.e) throw w.e;
      return { res: w.r as T, outcome };
    } finally {
      await s.closeAll();
    }
  };
  const priceKept = async (id: string) => assert.ok((await subs(id))[0].watch_state.price, "the check's price state was not lost");

  await t.test("check × PATCH state (the monitor's derived state flips) and unwatch", async () => {
    for (const state of ["PAUSED", "CLOSED"]) {
      const id = await privateWatch();
      const { res, outcome } = await raceWithCheck(id, () => a(`operations/monitoring/${id}/subscription`, "PATCH", { state }));
      assert.equal(res.status, 200, `PATCH ${state}`);
      assert.equal(outcome.ran, true);
      assert.equal((await monitor(id)).state, state, "state derived from the subscriptions");
      await priceKept(id);
    }
  });

  await t.test("check × PATCH settings (interval) without any state change", async () => {
    const id = await privateWatch();
    const { res } = await raceWithCheck(id, () => a(`operations/monitoring/${id}/subscription`, "PATCH", { settings: { intervalMinutes: 360 } }));
    assert.equal(res.status, 200);
    assert.equal((await subs(id))[0].settings.intervalMinutes, 360);
    await priceKept(id);
  });

  await t.test("check × upsert (re-save with settings) and × baseline edit", async () => {
    const id = await privateWatch();
    const { res } = await raceWithCheck(id, () => a("operations/monitoring", "POST", { baseline: baselineOf(`LOCK-${n}`), settings: { intervalMinutes: 720 } }));
    assert.equal(res.status, 200, "idempotent upsert of an existing watch");
    assert.equal((await subs(id))[0].settings.intervalMinutes, 720);
    await priceKept(id);
    const { version } = await monitor(id);
    const edit = await raceWithCheck(id, () => a(`operations/monitoring/${id}`, "PUT", { version, baseline: baselineOf(`LOCK-${n}`, { baselineEta: "2027-01-02 10:00" }) }));
    assert.equal(edit.res.status, 200, "an edit that keeps the identity stays in place");
  });

  await t.test("check × bulk, and concurrent bulks over the same monitors in opposite order", async () => {
    const [m1, m2] = [await privateWatch(), await privateWatch()];
    const { res } = await raceWithCheck(m1, () => a("operations/monitoring/bulk", "POST", { action: "PAUSE", ids: [m1, m2] }));
    assert.equal(res.status, 200);
    assert.equal(res.data.updated, 2);
    assert.deepEqual([(await monitor(m1)).state, (await monitor(m2)).state], ["PAUSED", "PAUSED"]);
    await priceKept(m1);
    for (let i = 0; i < 10; i++) {
      const action = i % 2 ? "PAUSE" : "RESUME";
      const out = await Promise.all([
        a("operations/monitoring/bulk", "POST", { action, ids: [m1, m2] }),
        a("operations/monitoring/bulk", "POST", { action, ids: [m2, m1] }),
        a(`operations/monitoring/${m1}/subscription`, "PATCH", { settings: { intervalMinutes: i % 2 ? 60 : 180 } }),
      ]);
      assert.deepEqual(out.map((r) => r.status), [200, 200, 200], `round ${i}`);
    }
  });

  await t.test("shared monitor: concurrent writers of three users and a check keep the derived state and every user's data", async () => {
    const watches = await Promise.all([a, b, c].map((cl) => cl("operations/monitoring", "POST", { customerId: customer.id, baseline: baselineOf("LOCK-SHARED") })));
    const id = watches[0].data.id as string;
    assert.ok(watches.every((w) => w.data.id === id), "one shared monitor");
    const states = ["PAUSED", "ACTIVE", "CLOSED", "ACTIVE"];
    for (let i = 0; i < 16; i++) {
      const out = await Promise.all([
        a(`operations/monitoring/${id}/subscription`, "PATCH", { state: states[i % 4] }),
        b(`operations/monitoring/${id}/subscription`, "PATCH", { state: states[(i + 1) % 4] }),
        c("operations/monitoring/bulk", "POST", { action: i % 2 ? "PAUSE" : "RESUME", ids: [id] }),
        b(`operations/monitoring/${id}/subscription`, "PATCH", { settings: { priceThresholdPct: 2 + (i % 5) } }),
        transaction(pool, async (db) => {
          const m = (await db.query("SELECT * FROM gfl_monitors WHERE id=$1 FOR UPDATE", [id])).rows[0];
          return applyWatchChecks(db, m, evidence, Date.now());
        }).then(() => ({ status: 200 })),
      ]);
      assert.deepEqual(out.map((r) => r.status), [200, 200, 200, 200, 200], `round ${i}`);
      const rows = await subs(id);
      const derived = rows.some((r) => r.state === "ACTIVE") ? "ACTIVE" : rows.some((r) => r.state === "PAUSED") ? "PAUSED" : "CLOSED";
      assert.equal((await monitor(id)).state, derived, `round ${i}: monitor state is derived from its subscriptions`);
    }
  });

  /** A LIVE monitor whose watched offer's own window has passed (the clock notice is due). */
  const expiredOffer = async () => {
    const id = randomUUID();
    await pool.query("INSERT INTO gfl_monitors(id,baseline,data_kind,source,created_by,target_kind) VALUES($1,$2,'LIVE','STAFF_INPUT',$3,'ITINERARY')", [
      id,
      baselineOf(`LIVE-${++n}`, { routingKey: "r", carrierServiceCode: "FE3" }),
      ids[0],
    ]);
    const snap = { currency: "USD", subtotal: 1000, charges: {}, sourceMode: "LIVE", offerValidTo: "2026-11-14T10:00:00.000Z", offerId: `o-${n}`, observedAt: "2026-11-14T00:00:00.000Z" };
    await pool.query("UPDATE gfl_watch_subscriptions SET settings=$2,watch_state=$3 WHERE monitor_id=$1", [
      id,
      { alerts: { schedule: false, price: true, deadlines: false } },
      { price: { status: "AVAILABLE", misses: 0, reference: snap, offer: { offerId: snap.offerId, offerValidTo: snap.offerValidTo } } },
    ]);
    return id;
  };
  const expired = async (id: string) => (await pool.query("SELECT user_id FROM gfl_notifications WHERE monitor_id=$1 AND type='PRICE_OFFER_EXPIRED'", [id])).rows;
  const after = Date.parse("2026-11-14T10:01:00Z");

  await t.test("offer-expiry job × check: neither waits for the other while holding a lock; one notice", async () => {
    const id = await expiredOffer();
    const s = new Sessions(pool);
    try {
      const check = await s.begin();
      await check.query("SELECT * FROM gfl_monitors WHERE id=$1 FOR UPDATE", [id]);
      const job = sendOfferExpiryNotices(pool, after).then((r) => ({ r }), (e) => ({ e }));
      // Either it already returned (skipped the locked monitor) or it is parked on a lock; never both holding.
      await Promise.race([job, lockWaiter(pool, [check.pid])]);
      const m = (await check.query("SELECT * FROM gfl_monitors WHERE id=$1", [id])).rows[0];
      await applyWatchChecks(check.client, m, { price: { complete: false, offers: [], errorCode: "RATE_LIMIT" } }, after);
      await check.commit();
      const done: any = await job;
      assert.equal(done.e, undefined, "no deadlock / abort");
    } finally {
      await s.closeAll();
    }
    assert.equal((await expired(id)).length, 1, "the clock notice is delivered once, by whichever transaction got there");
    assert.equal((await subs(id))[0].watch_state.price.expiredNoticeFor?.startsWith("o-"), true);
  });

  await t.test("concurrent offer-expiry jobs deliver once; a pause in flight excludes the user", async () => {
    const id = await expiredOffer();
    const sent = await Promise.all([sendOfferExpiryNotices(pool, after), sendOfferExpiryNotices(pool, after)]);
    assert.equal(sent[0] + sent[1] >= 1, true);
    assert.equal((await expired(id)).length, 1, "unique per (user, offer window)");
    const paused = await expiredOffer();
    const s = new Sessions(pool);
    try {
      const x = await s.begin();
      await x.query("UPDATE gfl_watch_subscriptions SET state='PAUSED' WHERE monitor_id=$1", [paused]);
      await Promise.race([sendOfferExpiryNotices(pool, after), lockWaiter(pool, [x.pid]).then(() => 0)]);
      await x.commit();
    } finally {
      await s.closeAll();
    }
    await sendOfferExpiryNotices(pool, after);
    assert.equal((await expired(paused)).length, 0, "a paused watcher is never notified");
  });
});
