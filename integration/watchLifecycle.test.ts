import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";

const migrations = new URL("../backend/migrations/", import.meta.url);

test("watch migration: latest intent per user, context-aware identity, evidence kept, creators and fixtures subscribed", async () => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith("_test"));
  const pool = openDatabase(url);
  try {
    await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
    // The schema as it was before batch A (migrations 001-012 only).
    const legacy = mkdtempSync(join(tmpdir(), "gfl-legacy-migrations-"));
    for (const f of readdirSync(migrations).filter((f) => f < "013"))
      cpSync(new URL(f, migrations), join(legacy, f));
    await migrate(pool, pathToFileURL(legacy + "/"));
    const [u1, u2, c1, c2] = Array.from({ length: 4 }, randomUUID);
    for (const [i, id] of [u1, u2].entries())
      await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,'x')", [id, `m${i}@gfl.test`]);
    for (const [i, id] of [c1, c2].entries())
      await pool.query("INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,$2,'TEST')", [id, `Customer ${i}`]);
    const base = {
      carrierCode: "HLCU",
      vesselName: "Dup Vessel",
      voyage: "001",
      polCode: "VNHPH",
      podCode: "DEHAM",
      baselineEtd: "2026-12-01 10:00",
    };
    const insert = (
      id: string,
      owner: string | null,
      state: string,
      daysAgo: number,
      voyage = "001",
      customer: string | null = null,
      fixture: string | null = null,
      baseline: object = { ...base, voyage },
    ) =>
      pool.query(
        "INSERT INTO gfl_monitors(id,baseline,state,data_kind,source,created_by,target_kind,fixture_origin,customer_id,created_at) VALUES($1,$2,$3,'TEST','STAFF_INPUT',$4,'ITINERARY',$5,$6,now()-($7||' days')::interval)",
        [id, baseline, state, owner, fixture, customer, String(daysAgo)],
      );
    const ids = Object.fromEntries(
      ["oldActive", "newClosed", "oldClosed", "newActive", "other", "cx1", "cx2", "s1", "s2", "fixture", "empty1", "empty2"].map((k) => [k, randomUUID()]),
    ) as Record<string, string>;
    // u1 re-saved/unwatched the same option: the newer CLOSED must beat the older ACTIVE...
    await insert(ids.oldActive, u1, "ACTIVE", 5);
    await insert(ids.newClosed, u1, "CLOSED", 1);
    // ...and a newer ACTIVE must beat an older CLOSED.
    await insert(ids.oldClosed, u1, "CLOSED", 5, "002");
    await insert(ids.newActive, u1, "ACTIVE", 1, "002");
    // u2 saved the same option with no request/customer: a different, private context.
    await insert(ids.other, u2, "ACTIVE", 2);
    // The same option for two different customers is two watches.
    await insert(ids.cx1, u1, "ACTIVE", 2, "003", c1);
    await insert(ids.cx2, u1, "ACTIVE", 1, "003", c2);
    // The same option in one customer context is one shared watch; each user keeps THEIR latest intent.
    await insert(ids.s1, u1, "ACTIVE", 2, "004", c1);
    await insert(ids.s2, u2, "CLOSED", 1, "004", c1);
    await insert(ids.fixture, null, "ACTIVE", 1, "005", null, "fix:1");
    await insert(ids.empty1, u1, "ACTIVE", 1, "", null, null, {});
    await insert(ids.empty2, u1, "ACTIVE", 1, "", null, null, {});
    // Evidence on the oldest duplicate must stay reachable.
    const obs = randomUUID();
    await pool.query(
      "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) VALUES($1,$2,1,'h',$3,'[]','{}','MOCK')",
      [obs, ids.oldActive, base],
    );
    await pool.query(
      "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result) VALUES($1,$2,$3,1,'r','{}')",
      [randomUUID(), ids.oldActive, obs],
    );

    await migrate(pool); // applies 013 over the legacy data

    const row = async (id: string) =>
      (await pool.query("SELECT state,merged_into,identity_key FROM gfl_monitors WHERE id=$1", [id])).rows[0];
    const sub = async (monitor: string, user: string) =>
      (await pool.query("SELECT state FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND user_id=$2", [monitor, user])).rows[0]?.state;

    // Latest intent wins per user; the newest row survives, older duplicates are merged (never deleted).
    assert.equal((await row(ids.newClosed)).merged_into, null);
    assert.equal((await row(ids.oldActive)).merged_into, ids.newClosed);
    assert.equal((await row(ids.oldActive)).state, "CLOSED");
    assert.equal(await sub(ids.newClosed, u1), "CLOSED", "an older ACTIVE record never overrides a newer unwatch");
    assert.equal((await row(ids.newClosed)).state, "CLOSED");
    assert.equal((await row(ids.oldClosed)).merged_into, ids.newActive);
    assert.equal(await sub(ids.newActive, u1), "ACTIVE", "a newer ACTIVE record beats an older CLOSED one");
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM gfl_observations WHERE monitor_id=$1", [ids.oldActive])).rows[0].n,
      1,
      "evidence of a merged duplicate is retained",
    );
    assert.equal(await sub(ids.oldActive, u1), undefined, "merged rows carry no subscription");
    // Context-aware identity: private contexts and customers never collapse into each other.
    const [k1, k2] = [await row(ids.newClosed), await row(ids.other)];
    assert.notEqual(k1.identity_key, k2.identity_key);
    assert.equal(k2.merged_into, null);
    assert.equal(await sub(ids.other, u2), "ACTIVE");
    assert.equal(await sub(ids.other, u1), undefined, "a private watch is not visible to another user");
    assert.equal((await row(ids.cx1)).merged_into, null);
    assert.equal((await row(ids.cx2)).merged_into, null);
    assert.notEqual((await row(ids.cx1)).identity_key, (await row(ids.cx2)).identity_key);
    // One customer context = one shared watch with per-user latest intent.
    assert.equal((await row(ids.s2)).merged_into, null);
    assert.equal((await row(ids.s1)).merged_into, ids.s2);
    assert.equal(await sub(ids.s2, u1), "ACTIVE");
    assert.equal(await sub(ids.s2, u2), "CLOSED");
    assert.equal((await row(ids.s2)).state, "ACTIVE", "shared state follows the most active subscriber");
    // Workspace-owned fixtures belong to every account, existing and future.
    assert.equal(await sub(ids.fixture, u1), "ACTIVE");
    assert.equal(await sub(ids.fixture, u2), "ACTIVE");
    const u3 = randomUUID();
    await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,'m3@gfl.test','x')", [u3]);
    assert.equal(await sub(ids.fixture, u3), "ACTIVE");
    assert.equal(await sub(ids.other, u3), undefined);
    // Watches that name no ports are never merged with each other.
    assert.equal((await row(ids.empty1)).merged_into, null);
    assert.equal((await row(ids.empty2)).merged_into, null);
    assert.equal(await sub(ids.empty1, u1), "ACTIVE");
    // Closing the last active subscription closes the shared monitor.
    await pool.query("UPDATE gfl_watch_subscriptions SET state='CLOSED' WHERE monitor_id=$1 AND user_id=$2", [ids.s2, u1]);
    assert.equal((await row(ids.s2)).state, "CLOSED");
  } finally {
    await pool.end();
  }
});

test("a database that applied the first 013 is repaired in place by 014 (no reset), unknown edits still fail", async () => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith("_test"));
  const pool = openDatabase(url);
  try {
    await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
    const before013 = mkdtempSync(join(tmpdir(), "gfl-m012-"));
    for (const f of readdirSync(migrations).filter((f) => f < "013")) cpSync(new URL(f, migrations), join(before013, f));
    await migrate(pool, pathToFileURL(before013 + "/"));
    const [u1, u2, c1, c2] = Array.from({ length: 4 }, randomUUID);
    for (const [i, id] of [u1, u2].entries())
      await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,'x')", [id, `r${i}@gfl.test`]);
    for (const [i, id] of [c1, c2].entries())
      await pool.query("INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,$2,'TEST')", [id, `Repair Customer ${i}`]);
    const base = { carrierCode: "HLCU", vesselName: "Repair Vessel", voyage: "001", polCode: "VNHPH", podCode: "DEHAM", baselineEtd: "2026-12-01 10:00" };
    const insert = (id: string, owner: string, customer: string | null, voyage: string, daysAgo: number) =>
      pool.query(
        "INSERT INTO gfl_monitors(id,baseline,state,data_kind,source,created_by,target_kind,customer_id,created_at) VALUES($1,$2,'ACTIVE','TEST','STAFF_INPUT',$3,'ITINERARY',$4,now()-($5||' days')::interval)",
        [id, { ...base, voyage }, owner, customer, String(daysAgo)],
      );
    const m = Object.fromEntries(["cust1", "cust2", "priv1", "priv2", "sameA", "sameB"].map((k) => [k, randomUUID()])) as Record<string, string>;
    await insert(m.cust1, u1, c1, "001", 2); // same sailing, two customers
    await insert(m.cust2, u2, c2, "001", 1);
    await insert(m.priv1, u1, null, "002", 2); // same sailing, two private watches
    await insert(m.priv2, u2, null, "002", 1);
    await insert(m.sameA, u1, c1, "003", 2); // same customer context: stays one shared watch
    await insert(m.sameB, u2, c1, "003", 1);
    const obs = randomUUID();
    await pool.query(
      "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) VALUES($1,$2,1,'h',$3,'[]','{}','MOCK')",
      [obs, m.cust1, base],
    );
    // The FIRST release of 013 (checked in as a fixture): what such a database actually holds.
    const firstRelease = mkdtempSync(join(tmpdir(), "gfl-m013-first-"));
    for (const f of readdirSync(before013)) cpSync(join(before013, f), join(firstRelease, f));
    cpSync(new URL("../tests/fixtures/migrations/013_watch_subscriptions.first-release.sql", import.meta.url), join(firstRelease, "013_watch_subscriptions.sql"));
    await migrate(pool, pathToFileURL(firstRelease + "/"));
    const merged = (await pool.query("SELECT count(*)::int n FROM gfl_monitors WHERE merged_into IS NOT NULL")).rows[0].n;
    assert.ok(merged >= 3, "the first release merged across contexts");
    const firstChecksum = (await pool.query("SELECT checksum FROM gfl_migrations WHERE name='013_watch_subscriptions.sql'")).rows[0].checksum;

    // A third user who only JOINED a private watch under the first release (no row of their own).
    const u3 = randomUUID();
    await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,'r3@gfl.test','x')", [u3]);
    const privateSurvivor = (await pool.query("SELECT id FROM gfl_monitors WHERE id IN ($1,$2) AND merged_into IS NULL", [m.priv1, m.priv2])).rows[0].id as string;
    await pool.query("INSERT INTO gfl_watch_subscriptions(monitor_id,user_id,state) VALUES($1,$2,'ACTIVE')", [privateSurvivor, u3]);
    // Migrations up to 014 only (the state right after the documented repair).
    const upTo014 = mkdtempSync(join(tmpdir(), "gfl-m014-"));
    for (const f of readdirSync(migrations).filter((f) => f < "015")) cpSync(new URL(f, migrations), join(upTo014, f));
    await migrate(pool, pathToFileURL(upTo014 + "/")); // accepts the superseded 013 and applies 014
    const sub = async (monitor: string, user: string) =>
      (await pool.query("SELECT state FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND user_id=$2", [monitor, user])).rows[0]?.state;
    assert.ok(await sub(privateSurvivor, u3), "documented residual: 014 cannot tell a leaked join from a legitimate one");
    await migrate(pool); // current files: 015 and 016 (removes private-scope subscriptions of non-creators)
    assert.equal(await sub(privateSurvivor, u3), undefined, "016 removes the leaked join");
    assert.ok(await sub(privateSurvivor, (await pool.query("SELECT created_by FROM gfl_monitors WHERE id=$1", [privateSurvivor])).rows[0].created_by), "the creator keeps theirs");
    const row = async (id: string) => (await pool.query("SELECT merged_into,identity_key,state FROM gfl_monitors WHERE id=$1", [id])).rows[0];
    const subs = async (monitor: string) =>
      Object.fromEntries((await pool.query("SELECT user_id,state FROM gfl_watch_subscriptions WHERE monitor_id=$1", [monitor])).rows.map((r) => [r.user_id, r.state]));
    // Different customers / private owners are separate monitors again; each user sees only their own.
    for (const id of [m.cust1, m.cust2, m.priv1, m.priv2]) assert.equal((await row(id)).merged_into, null, id);
    assert.notEqual((await row(m.cust1)).identity_key, (await row(m.cust2)).identity_key);
    assert.notEqual((await row(m.priv1)).identity_key, (await row(m.priv2)).identity_key);
    assert.deepEqual(Object.keys(await subs(m.cust1)), [u1]);
    assert.deepEqual(Object.keys(await subs(m.cust2)), [u2]);
    assert.deepEqual(Object.keys(await subs(m.priv1)), [u1]);
    assert.deepEqual(Object.keys(await subs(m.priv2)), [u2]);
    assert.equal((await subs(m.cust1))[u1], "CLOSED", "a row the merge overwrote restarts as History, never as an unrequested ACTIVE watch");
    assert.equal((await subs(m.cust2))[u2], "ACTIVE", "the survivor's owner keeps their watch");
    assert.equal((await subs(m.priv1))[u1], "CLOSED");
    assert.equal((await subs(m.priv2))[u2], "ACTIVE");
    // The same customer context is still one shared watch (merged row kept, both users subscribed).
    const survivorOfSame = (await row(m.sameA)).merged_into ? m.sameB : m.sameA;
    assert.equal((await row(survivorOfSame)).merged_into, null);
    assert.deepEqual(Object.keys(await subs(survivorOfSame)).sort(), [u1, u2].sort());
    // Evidence never moved.
    assert.equal((await pool.query("SELECT monitor_id FROM gfl_observations WHERE id=$1", [obs])).rows[0].monitor_id, m.cust1);
    // The stored checksum now matches the current file; running again is a no-op.
    const now = (await pool.query("SELECT checksum FROM gfl_migrations WHERE name='013_watch_subscriptions.sql'")).rows[0].checksum;
    assert.notEqual(now, firstChecksum);
    await migrate(pool);
    assert.equal((await pool.query("SELECT count(*)::int n FROM gfl_migrations")).rows[0].n, readdirSync(migrations).filter((f) => f.endsWith(".sql")).length);
    // Any OTHER edit of an applied migration is still refused.
    await pool.query("UPDATE gfl_migrations SET checksum='tampered' WHERE name='013_watch_subscriptions.sql'");
    await assert.rejects(() => migrate(pool), /Changed migration: 013_watch_subscriptions\.sql/);
  } finally {
    await pool.end();
  }
});

test("watch lifecycle over HTTP: idempotent save, instant unwatch, per-user subscriptions and boundaries", async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith("_test"));
  Object.assign(process.env, {
    DATABASE_URL: url,
    NODE_ENV: "test",
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    SESSION_SECRET: "watch-lifecycle-session-secret-32-chars!",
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
    password = "watch-test-password";
  for (const id of ids)
    await pool.query(
      "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
      [id, `${id}@gfl.test`, await bcrypt.hash(password, 4)],
    );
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
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "http://127.0.0.1",
          "X-CSRF-Token": csrf,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.headers.get("set-cookie"))
        cookie = r.headers.get("set-cookie")!.split(";")[0];
      const data = r.status === 204 ? null : await r.json();
      if (data?.csrfToken) csrf = data.csrfToken;
      return { status: r.status, data };
    };
  };
  const [a, b, c] = [client(), client(), client()];
  for (const [i, cl] of [a, b, c].entries()) {
    await cl("auth/session");
    assert.equal(
      (await cl("auth/login", "POST", { email: `${ids[i]}@gfl.test`, password })).status,
      200,
    );
  }
  const baseline = {
    carrierCode: "HLCU",
    vesselName: "Lifecycle Vessel",
    voyage: "010W",
    polCode: "VNHPH",
    podCode: "DEHAM",
    baselineEtd: "2026-12-05 10:00",
  };
  const ownerCount = async (monitorId: string) =>
    (await pool.query("SELECT count(*)::int n FROM gfl_monitors WHERE identity_key LIKE 'I|%' AND baseline->>'voyage'=$1", [monitorId])).rows[0].n;
  const active = async (cl: typeof a) => (await cl("operations/monitoring")).data as any[];

  await t.test("saving the same option repeatedly or in parallel keeps one monitor", async () => {
    const first = await a("operations/monitoring", "POST", { baseline });
    assert.equal(first.status, 201);
    const again = await a("operations/monitoring", "POST", { baseline });
    assert.equal(again.status, 200);
    assert.equal(again.data.id, first.data.id);
    const burst = await Promise.all(
      Array.from({ length: 6 }, () => a("operations/monitoring", "POST", { baseline: { ...baseline, voyage: "011W" } })),
    );
    assert.ok(burst.every((r) => [200, 201].includes(r.status)), JSON.stringify(burst.map((r) => r.status)));
    assert.equal(new Set(burst.map((r) => r.data.id)).size, 1);
    assert.equal(burst.filter((r) => r.status === 201).length, 1);
    assert.equal(await ownerCount("010W"), 1);
    assert.equal(await ownerCount("011W"), 1);
    assert.equal((await active(a)).length, 2);
  });

  await t.test("unwatch leaves the active list at once, keeps history and never bumps the baseline; re-watch reuses the row", async () => {
    const [m] = (await active(a)).filter((x) => x.baseline.voyage === "010W");
    const closed = await a(`operations/monitoring/${m.id}/subscription`, "PATCH", { state: "CLOSED" });
    assert.equal(closed.status, 200);
    assert.equal(closed.data.state, "CLOSED");
    assert.equal(closed.data.version, m.version);
    assert.ok(!(await active(a)).some((x) => x.id === m.id));
    const history = (await a("operations/monitoring?view=history")).data as any[];
    assert.deepEqual(history.map((x) => x.id), [m.id]);
    assert.equal((await a("operations/monitoring?view=history&q=lifecycle")).data.length, 1);
    assert.equal((await a("operations/monitoring?view=history&q=nomatch")).data.length, 0);
    const counts = (await a("operations/monitoring/counts")).data;
    assert.deepEqual([counts.active, counts.closed], [1, 1]);
    // Saving it again: same monitor, same version, back in the active list.
    for (let i = 0; i < 3; i++) {
      assert.equal((await a(`operations/monitoring/${m.id}/subscription`, "PATCH", { state: "CLOSED" })).status, 200);
      const re = await a("operations/monitoring", "POST", { baseline });
      assert.equal(re.data.id, m.id);
      assert.equal(re.data.state, "ACTIVE");
    }
    assert.equal(await ownerCount("010W"), 1);
    assert.equal((await active(a)).length, 2);
  });

  await t.test("without a request/customer a watch is private: another user's identical save is a separate monitor", async () => {
    const mine = (await active(a)).find((x) => x.baseline.voyage === "010W");
    assert.deepEqual(await active(b), []);
    for (const [path, method, body] of [
      [`operations/monitoring/${mine.id}`, "GET"],
      [`operations/monitoring/${mine.id}/history`, "GET"],
      [`operations/monitoring/${mine.id}/subscription`, "PATCH", { state: "CLOSED" }],
      [`operations/monitoring/${mine.id}/check`, "POST", { requestKey: randomUUID() }],
      [`operations/monitoring/${mine.id}`, "PUT", { version: mine.version, baseline: { ...baseline, voyage: "010X" } }],
    ] as const)
      assert.equal((await b(path, method, body)).status, 404, `${method} ${path}`);
    const theirs = await b("operations/monitoring", "POST", { baseline });
    assert.equal(theirs.status, 201, "no shared context, so no shared monitor (and no shared search evidence)");
    assert.notEqual(theirs.data.id, mine.id);
    assert.equal(theirs.data.subscriber_count, 1);
    assert.equal((await b("operations/monitoring", "POST", { baseline })).data.id, theirs.data.id);
    assert.deepEqual((await active(b)).map((x) => x.id), [theirs.data.id]);
    assert.equal((await a(`operations/monitoring/${mine.id}`)).data.subscriber_count, 1);
  });

  await t.test("one customer context shares a watch with independent state; other customers never meet it; edits never change what others hold", async () => {
    const [c1, c2] = await Promise.all(
      ["Shared Customer", "Other Customer"].map(async (name) => (await a("operations/customers", "POST", { name, notes: "" })).data),
    );
    const shared = { ...baseline, voyage: "020W" };
    const first = await a("operations/monitoring", "POST", { customerId: c1.id, baseline: shared });
    assert.equal(first.status, 201);
    const joined = await b("operations/monitoring", "POST", { customerId: c1.id, baseline: shared });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.id, first.data.id);
    assert.equal(joined.data.subscriber_count, 2);
    assert.equal(joined.data.customer_name, "Shared Customer");
    // The same option for another customer is a different watch; its customer name never reaches the first group.
    const other = await a("operations/monitoring", "POST", { customerId: c2.id, baseline: shared });
    assert.equal(other.status, 201);
    assert.notEqual(other.data.id, first.data.id);
    assert.ok(!(await active(b)).some((x) => x.id === other.data.id));
    assert.equal((await b(`operations/monitoring/${other.data.id}`)).status, 404);
    // Independent state inside the shared watch.
    assert.equal((await b(`operations/monitoring/${first.data.id}/subscription`, "PATCH", { state: "PAUSED" })).data.state, "PAUSED");
    assert.equal((await a(`operations/monitoring/${first.data.id}`)).data.state, "ACTIVE");
    // Refining the shared baseline (same target) is refused while another user actively watches it.
    const refine = await a(`operations/monitoring/${first.data.id}`, "PUT", {
      version: first.data.version,
      baseline: { ...shared, baselineEta: "2027-01-05 10:00" },
    });
    assert.equal(refine.status, 409);
    // Changing the TARGET forks: the editor moves to a new watch, the shared one is untouched for the others.
    const forkEdit = await a(`operations/monitoring/${first.data.id}`, "PUT", {
      version: first.data.version,
      baseline: { ...shared, voyage: "021W" },
    });
    assert.equal(forkEdit.status, 200, JSON.stringify(forkEdit.data));
    assert.equal(forkEdit.data.forked_from, first.data.id);
    assert.notEqual(forkEdit.data.id, first.data.id);
    assert.equal(forkEdit.data.baseline.voyage, "021W");
    assert.equal(forkEdit.data.customer_id, c1.id);
    const old = (await b(`operations/monitoring/${first.data.id}`)).data;
    assert.equal(old.baseline.voyage, "020W", "other users keep the original target");
    assert.equal(old.version, first.data.version);
    assert.equal((await a(`operations/monitoring/${first.data.id}`)).data.state, "CLOSED", "the editor's old watch moves to their History");
    // An archived subscriber is protected too: B unwatches, A (sole live watcher) still forks rather than rewriting B's target.
    const second = await a("operations/monitoring", "POST", { customerId: c1.id, baseline: { ...shared, voyage: "022W" } });
    await b("operations/monitoring", "POST", { customerId: c1.id, baseline: { ...shared, voyage: "022W" } });
    assert.equal((await b(`operations/monitoring/${second.data.id}/subscription`, "PATCH", { state: "CLOSED" })).status, 200);
    const refined = await a(`operations/monitoring/${second.data.id}`, "PUT", {
      version: second.data.version,
      baseline: { ...shared, voyage: "022W", baselineEta: "2027-01-06 10:00" },
    });
    assert.equal(refined.status, 200, "same target, nobody else active: refined in place");
    assert.equal(refined.data.id, second.data.id);
    const archivedFork = await a(`operations/monitoring/${second.data.id}`, "PUT", {
      version: refined.data.version,
      baseline: { ...shared, voyage: "023W" },
    });
    assert.equal(archivedFork.data.forked_from, second.data.id);
    assert.equal((await b(`operations/monitoring/${second.data.id}?`)).data.baseline.voyage, "022W");
    // A forked target that already exists is a conflict, never a silent merge.
    const dup = await a(`operations/monitoring/${archivedFork.data.id}`, "PUT", {
      version: archivedFork.data.version,
      baseline: { ...shared, voyage: "021W" },
    });
    assert.equal(dup.status, 409);
    // Route-requirement watches follow the same rule: changing the criteria forks for the editor.
    const criteria = { polCode: "VNHPH", podCode: "DEHAM", etdFrom: "2027-03-01", etdTo: "2027-03-31", latestEta: "", carrierCode: "ALL" };
    const routeA = await a("operations/monitoring", "POST", { targetKind: "ROUTE_REQUIREMENT", customerId: c1.id, criteria });
    assert.equal(routeA.status, 201, JSON.stringify(routeA.data));
    assert.equal((await b("operations/monitoring", "POST", { targetKind: "ROUTE_REQUIREMENT", customerId: c1.id, criteria })).data.id, routeA.data.id);
    const routeFork = await a(`operations/monitoring/${routeA.data.id}`, "PUT", {
      version: routeA.data.version,
      baseline: { ...criteria, etdTo: "2027-04-30" },
    });
    assert.equal(routeFork.status, 200, JSON.stringify(routeFork.data));
    assert.equal(routeFork.data.forked_from, routeA.data.id);
    assert.equal((await b(`operations/monitoring/${routeA.data.id}`)).data.baseline.etdTo, "2027-03-31");
    // Sole subscriber: the watch itself moves (no fork).
    const mineOnly = await a("operations/monitoring", "POST", { customerId: c2.id, baseline: { ...shared, voyage: "030W" } });
    const moved = await a(`operations/monitoring/${mineOnly.data.id}`, "PUT", {
      version: mineOnly.data.version,
      baseline: { ...shared, voyage: "031W" },
    });
    assert.equal(moved.data.id, mineOnly.data.id);
    assert.equal(moved.data.forked_from, null);
    assert.match((await pool.query("SELECT identity_key FROM gfl_monitors WHERE id=$1", [mineOnly.data.id])).rows[0].identity_key, /031w/);
  });

  await t.test("a changed target never inherits the old target's source evidence; the original keeps it", async () => {
    const evidence = { schedule: { id: "LEG-1", vesselName: "EVIDENCE VESSEL", carrierCode: "HLCU" } };
    const evidenceId = randomUUID();
    const target = { ...baseline, vesselName: "Evidence Vessel", voyage: "040W" };
    await pool.query(
      "INSERT INTO gfl_monitors(id,baseline,data_kind,source,created_by,target_kind,legacy_snapshot) VALUES($1,$2,'TEST','SAVED_EVIDENCE',$3,'ITINERARY',$4)",
      [evidenceId, target, ids[0], evidence],
    );
    const before = (await a(`operations/monitoring/${evidenceId}`)).data;
    assert.equal(before.schedule?.id, "LEG-1");
    // Same sailing refined (ETA): still the original evidence, same row.
    const refined = await a(`operations/monitoring/${evidenceId}`, "PUT", {
      version: before.version,
      baseline: { ...target, baselineEta: "2027-02-01 10:00" },
    });
    assert.equal(refined.status, 200, JSON.stringify(refined.data));
    assert.equal(refined.data.id, evidenceId);
    assert.equal(refined.data.schedule?.id, "LEG-1");
    // Another sailing: even as the sole subscriber the watch forks, because the evidence describes the old one.
    const moved = await a(`operations/monitoring/${evidenceId}`, "PUT", {
      version: refined.data.version,
      baseline: { ...target, voyage: "041W" },
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    assert.equal(moved.data.forked_from, evidenceId);
    assert.notEqual(moved.data.id, evidenceId);
    assert.equal(moved.data.schedule, null, "the new target shows no schedule evidence of the old one");
    assert.equal(moved.data.source_search_id, null);
    assert.equal(moved.data.source_schedule_id, null);
    assert.equal(moved.data.legacy_snapshot, null);
    assert.equal(moved.data.source, "STAFF_INPUT");
    const original = (await a(`operations/monitoring/${evidenceId}`)).data;
    assert.equal(original.state, "CLOSED");
    assert.equal(original.baseline.voyage, "040W", "history keeps the original target");
    assert.equal(original.schedule?.id, "LEG-1", "and its evidence");
    // Copilot context for the new target binds no search/schedule evidence of the old one.
    const context = await a("operations/copilot/context", "POST", { monitorId: moved.data.id });
    assert.equal(context.status, 200);
    assert.equal(context.data.references.searchId, undefined);
    assert.ok(!JSON.stringify(context.data.factsVi).includes("EVIDENCE VESSEL"));
  });

  await t.test("watch rows say whether the caller created them (Planner context matching)", async () => {
    const customer = (await a("operations/customers", "POST", { name: "Creator Customer", notes: "" })).data;
    const mineRow = await a("operations/monitoring", "POST", { customerId: customer.id, baseline: { ...baseline, voyage: "050W" } });
    assert.equal(mineRow.data.is_creator, true);
    const joined = await b("operations/monitoring", "POST", { customerId: customer.id, baseline: { ...baseline, voyage: "050W" } });
    assert.equal(joined.data.id, mineRow.data.id);
    assert.equal(joined.data.is_creator, false);
    assert.equal(joined.data.customer_id, customer.id);
    assert.equal((await a("operations/monitoring", "POST", { baseline: { ...baseline, voyage: "051W" } })).data.is_creator, true);
  });

  await t.test("lists page with limit/offset and server-side filters", async () => {
    const mine = (await active(a)).length;
    assert.ok(mine >= 5);
    const page1 = (await a("operations/monitoring?limit=2&offset=0")).data as any[];
    const page2 = (await a("operations/monitoring?limit=2&offset=2")).data as any[];
    assert.equal(page1.length, 2);
    assert.equal(page2.length, 2);
    assert.equal(new Set([...page1, ...page2].map((x) => x.id)).size, 4, "pages do not overlap");
    const all = (await a(`operations/monitoring?limit=${mine}`)).data as any[];
    assert.deepEqual([...page1, ...page2].map((x) => x.id), all.slice(0, 4).map((x) => x.id), "stable order across pages");
    assert.equal((await a("operations/monitoring?limit=2&offset=" + mine)).data.length, 0);
    assert.equal((await a("operations/monitoring?filter=paused")).data.every((x: any) => x.state === "PAUSED"), true);
    assert.equal((await a("operations/monitoring?filter=attention")).data.every((x: any) => x.has_open_alert), true);
    assert.equal((await a("operations/monitoring?limit=501")).status, 400);
    const history = (await a("operations/monitoring?view=history&limit=1&offset=0")).data as any[];
    assert.equal(history.length, 1);
    assert.notEqual((await a("operations/monitoring?view=history&limit=1&offset=1")).data[0]?.id, history[0].id);
  });

  await t.test("alerts, history and actions follow the subscription", async () => {
    const mine = (await a(`operations/monitoring?view=history`)).data.concat(await active(a)).find((x: any) => x.baseline.voyage === "010W");
    const obs = randomUUID(),
      alert = randomUUID();
    await pool.query(
      "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) VALUES($1,$2,$3,'h2',$4,'[]','{\"status\":\"DELAYED\"}','MOCK')",
      [obs, mine.id, mine.version, baseline],
    );
    await pool.query(
      "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result) VALUES($1,$2,$3,$4,'r2','{\"status\":\"DELAYED\",\"summaryVi\":\"x\"}')",
      [alert, mine.id, obs, mine.version],
    );
    assert.equal(((await a("operations/alerts")).data as any[]).filter((x) => x.id === alert).length, 1);
    assert.equal(((await c("operations/alerts")).data as any[]).length, 0);
    assert.equal((await c(`operations/alerts/${alert}`, "PUT", { version: 1, state: "REVIEWED", note: "n" })).status, 409);
    assert.equal(((await a(`operations/monitoring/${mine.id}/history`)).data.alerts as any[]).length, 1);
    // Copilot context reads watch evidence through the same subscription boundary.
    assert.equal((await a("operations/copilot/context", "POST", { monitorId: mine.id })).status, 200);
    assert.equal((await c("operations/copilot/context", "POST", { monitorId: mine.id })).status, 404);
    assert.equal((await c("operations/copilot/context", "POST", { alertId: alert })).status, 404);
    assert.equal((await c("operations/copilot/context", "POST", { observationId: obs })).status, 404);
    // The alert stays visible after the owner unwatches (history), but no longer counts as active.
    assert.equal((await a(`operations/monitoring/${mine.id}/subscription`, "PATCH", { state: "CLOSED" })).status, 200);
    assert.equal(((await a("operations/alerts")).data as any[]).find((x) => x.id === alert).monitor_state, "CLOSED");
  });

  await t.test("bulk actions are limited to the caller's own subscriptions; shipment watches share one monitor", async () => {
    const customer = (await a("operations/customers", "POST", { name: "Watch Customer", notes: "" })).data;
    const shipment = (
      await a("operations/shipments", "POST", {
        customerId: customer.id,
        reference: "WATCH-SHIP-1",
        bookingReference: "",
        polCode: "VNHPH",
        podCode: "DEHAM",
        cargo: "",
      })
    ).data;
    assert.ok((await active(a)).some((x) => x.shipment_id === shipment.id), "creator watches the new shipment");
    assert.ok(!(await active(b)).some((x) => x.shipment_id === shipment.id));
    const joined = await b("operations/monitoring", "POST", { shipmentId: shipment.id });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.target_kind, "SHIPMENT");
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM gfl_monitors WHERE shipment_id=$1 AND target_kind='SHIPMENT'", [shipment.id])).rows[0].n,
      1,
    );
    const mineIds = (await active(a)).map((x) => x.id);
    const bOwn = new Set((await active(b)).map((x) => x.id));
    const result = await b("operations/monitoring/bulk", "POST", { ids: [...mineIds, joined.data.id], action: "UNWATCH" });
    assert.equal(result.status, 200);
    assert.ok(result.data.ids.includes(joined.data.id));
    assert.ok(result.data.ids.every((id: string) => bOwn.has(id)), "only B's own subscriptions changed");
    assert.equal((await active(a)).length, mineIds.length);
    assert.equal((await b("operations/monitoring/bulk", "POST", { ids: [], action: "UNWATCH" })).status, 400);
    const resumed = await b("operations/monitoring/bulk", "POST", { ids: [joined.data.id], action: "RESUME" });
    assert.equal(resumed.data.updated, 1);
  });
});
