import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import { seedTestData } from "../backend/dbCommand.ts";
import { backfillTrackingAttention, readShipmentTrackingMany, refreshShipmentTracking } from "../backend/tracking.ts";
import { listShipmentIndex } from "../backend/shipping.ts";
import { HapagLloydTrackingAdapter } from "../backend/carriers/hapagLloydTrackingAdapter.ts";
import { normalizeTrackingEvents, trackingMovements } from "../shared/tracking.ts";
import { readFile } from "node:fs/promises";
import {
  SHIPMENT_INDEX_MAX_LIMIT,
  SHIPMENT_SUMMARY_MAX_IDS,
  type ShipmentIndexPage,
} from "../shared/shipmentIndex.ts";

const BOOKING_REF = { carrierCode: "HLCU", kind: "BOOKING", value: "97000003" };

test("Shipment Index: keyset pages, filters, scope, page-scoped T&T and 5k scale", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith("_test"));
  Object.assign(process.env, {
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    NODE_ENV: "test",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3129",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    HAPAG_LLOYD_TRACKING_MODE: "MOCK",
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  await seedTestData(pool);
  await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [
    randomUUID(),
    "index@gfl.test",
    await bcrypt.hash("Index-synthetic-password", 12),
  ]);
  const { createApplication } = await import("../backend/server.ts");
  const app = await createApplication(),
    server = createServer(app.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
    await pool.end();
  });
  const client = () => {
    let cookie = "",
      csrf = "";
    return async (path: string, method = "GET", body?: any) => {
      const r = await fetch(base + path, {
        method,
        headers: {
          Cookie: cookie,
          Origin: process.env.APP_ORIGIN!,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrf,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie")!.split(";")[0];
      const data = r.status === 204 ? null : await r.json();
      if (data?.csrfToken) csrf = data.csrfToken;
      return { status: r.status, data };
    };
  };
  const staff = client(),
    anon = client();
  await staff("auth/session");
  assert.equal(
    (await staff("auth/login", "POST", { email: "index@gfl.test", password: "Index-synthetic-password" })).status,
    200,
  );
  const index = async (query: Record<string, string | number> = {}) => {
    const r = await staff(
      `operations/shipments/index?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))}`,
    );
    return r;
  };
  const walk = async (query: Record<string, string | number>) => {
    const pages: ShipmentIndexPage[] = [];
    let cursor: string | null = null;
    do {
      const r = await index({ ...query, ...(cursor ? { cursor } : {}) });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      pages.push(r.data);
      cursor = r.data.nextCursor;
      assert.ok(pages.length < 2000, "pagination must terminate");
    } while (cursor);
    return pages;
  };

  // ---- authentication ----------------------------------------------------
  assert.equal((await anon("operations/shipments/index")).status, 401);
  assert.equal((await anon(`shipments/tracking/situations?ids=${randomUUID()}`)).status, 401);

  // ---- fixtures: a TEST customer pair, a LIVE decoy and tied rows --------
  const customerA = randomUUID(),
    customerB = randomUUID(),
    liveCustomer = randomUUID();
  await pool.query(
    "INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Alpha Trading 100%_x','TEST'),($2,'Bravo Logistics','TEST'),($3,'Live Decoy Ltd','LIVE')",
    [customerA, customerB, liveCustomer],
  );
  const liveShipment = randomUUID();
  await pool.query(
    "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,data_kind) VALUES($1,$2,'LIVE-ONLY-REF','VNHPH','DEHAM','LIVE')",
    [liveShipment, liveCustomer],
  );
  const baselineTotal = (await index()).data.overall as number; // seeded TEST shipments
  const tied = "2002-01-01 00:00:00.123456+00";
  // 12 rows share one microsecond timestamp (tie), 3 more are 1 µs apart: ms-rounded keys would break these.
  const tiedIds: string[] = [];
  for (let i = 0; i < 15; i++) {
    const id = randomUUID();
    tiedIds.push(id);
    await pool.query(
      `INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,created_at,updated_at)
       VALUES($1,$2,$3,'VNHPH',$4,$5,'TEST',$6::timestamptz + ($7 || ' microseconds')::interval,$6::timestamptz)`,
      [id, i % 2 ? customerA : customerB, `TIE-${String(i).padStart(2, "0")}`, i % 3 ? "DEHAM" : "NLRTM", i < 4 ? "COMPLETED" : "BOOKED", tied, i < 12 ? 0 : i - 11],
    );
  }
  const total = baselineTotal + 15;

  // ---- deterministic keyset order, ties and boundaries -------------------
  for (const sort of ["created_desc", "created_asc", "updated_desc", "reference_asc"] as const) {
    const expected = (
      await pool.query(
        `SELECT s.id FROM gfl_shipments s WHERE s.data_kind='TEST' ORDER BY ${
          { created_desc: "s.created_at DESC,s.id DESC", created_asc: "s.created_at,s.id", updated_desc: "s.updated_at DESC,s.id DESC", reference_asc: "s.reference,s.id" }[sort]
        }`,
      )
    ).rows.map((r) => r.id);
    for (const limit of [1, 4, 7, SHIPMENT_INDEX_MAX_LIMIT]) {
      const pages = await walk({ sort, limit });
      const ids = pages.flatMap((p) => p.items.map((i) => i.id));
      assert.deepEqual(ids, expected, `${sort} limit ${limit}: no gap, repeat or reorder across pages`);
      assert.equal(pages[0].total, total);
      assert.equal(pages[0].overall, total);
      assert.ok(pages.slice(1).every((p) => p.total === null), "counts only on the first page");
      assert.ok(pages.every((p) => p.items.length <= limit));
    }
  }
  assert.ok(!(await walk({ limit: 30 })).flatMap((p) => p.items).some((i) => i.id === liveShipment), "LIVE rows never listed");
  // Exact boundary: a page that ends the data has no cursor; one more row yields one.
  const exact = await index({ q: "TIE-", limit: 15 });
  assert.equal(exact.data.items.length, 15);
  assert.equal(exact.data.nextCursor, null);
  assert.ok((await index({ q: "TIE-", limit: 14 })).data.nextCursor);
  // Bounded payload: no snapshots, events or baselines in rows.
  assert.deepEqual(Object.keys(exact.data.items[0]).sort(), [
    "booking_reference", "created_at", "customer_id", "customer_name", "data_kind", "id", "needs_attention",
    "pod_code", "pol_code", "reference", "status", "tracking_reference_count", "updated_at", "version",
  ]);

  // ---- input validation / hostile cursors --------------------------------
  const first = await index({ limit: 5 });
  const cursor = first.data.nextCursor as string;
  assert.ok(cursor);
  for (const bad of [
    { limit: 0 }, { limit: SHIPMENT_INDEX_MAX_LIMIT + 1 }, { limit: "abc" }, { sort: "created_sideways" },
    { lifecycle: "LOST" }, { attention: "yes" }, { pol: "not a port" }, { q: "x".repeat(101) }, { surprise: 1 },
    { cursor: "not-a-cursor" }, { cursor: Buffer.from(JSON.stringify({ sort: "created_desc", k: "'); DROP TABLE gfl_shipments;--", id: randomUUID() })).toString("base64url") },
    { cursor: Buffer.from(JSON.stringify({ sort: "created_desc", k: "2002-01-01T00:00:00.000000Z", id: "x" })).toString("base64url") },
    { cursor, sort: "reference_asc" }, // a cursor belongs to one sort order
  ])
    assert.equal((await index(bad as any)).status, 400, JSON.stringify(bad));
  assert.equal((await pool.query("SELECT count(*) FROM gfl_shipments")).rows[0].count, String(total + 1), "table intact");

  // ---- search ------------------------------------------------------------
  const ref = async (query: Record<string, string>) => (await index({ limit: 30, ...query })).data;
  assert.deepEqual((await ref({ q: "tie-03" })).items.map((i: any) => i.reference), ["TIE-03"], "case-insensitive reference");
  assert.equal((await ref({ q: "alpha" })).total, 7, "customer name (odd rows)");
  assert.equal((await ref({ q: "100%_x" })).total, 7, "LIKE wildcards in the term are literal");
  assert.equal((await ref({ q: "%" })).total, 7, "a bare % is not 'match everything'");
  assert.equal((await ref({ q: "_" })).total, 7);
  assert.equal((await ref({ q: "alpha nlrtm" })).total, (await pool.query("SELECT count(*) FROM gfl_shipments WHERE customer_id=$1 AND pod_code='NLRTM'", [customerA])).rows[0].count * 1, "terms are ANDed");
  assert.equal((await ref({ q: "LIVE-ONLY" })).total, 0, "other data kind never matches");
  assert.equal((await ref({ q: "Live Decoy" })).total, 0);
  assert.equal((await ref({ q: "zzz-nothing" })).items.length, 0);
  // booking reference search
  const made = await staff("operations/shipments", "POST", {
    customerId: customerB, reference: "BOOKED-WITH-REF", bookingReference: "BKG-SEARCH-77", polCode: "VNHPH", podCode: "DEHAM", cargo: "",
  });
  assert.equal(made.status, 201);
  assert.deepEqual((await ref({ q: "bkg-search" })).items.map((i: any) => i.id), [made.data.id]);
  assert.equal((await ref({ q: "bkg-search" })).items[0].booking_reference, "BKG-SEARCH-77");
  assert.equal((await ref({ q: "" })).total, total + 1);

  // ---- filters -----------------------------------------------------------
  assert.equal((await ref({ q: "TIE-", lifecycle: "CLOSED" })).total, 4);
  assert.equal((await ref({ q: "TIE-", lifecycle: "COMPLETED" })).total, 4);
  assert.equal((await ref({ q: "TIE-", lifecycle: "ACTIVE" })).total, 11);
  assert.equal((await ref({ q: "TIE-", lifecycle: "BOOKED" })).total, 11);
  assert.equal((await ref({ q: "TIE-", lifecycle: "IN_TRANSIT" })).total, 0);
  assert.equal((await ref({ q: "TIE-", pod: "NLRTM" })).total, 5);
  assert.equal((await ref({ q: "TIE-", pol: "VNHPH", pod: "DEHAM" })).total, 10);
  assert.equal((await ref({ q: "TIE-", pol: "VNSGN" })).total, 0);

  // ---- attention: stored alert / uncertain refresh, same rule as the T&T situation ----
  const flagged = async () => new Set<string>((await ref({ attention: "1" })).items.map((i: any) => i.id));
  const rowFlag = async (id: string) =>
    (await ref({ q: (await pool.query("SELECT reference FROM gfl_shipments WHERE id=$1", [id])).rows[0].reference })).items.find((i: any) => i.id === id).needs_attention;
  assert.ok(!(await flagged()).has(made.data.id));
  const refresh = (shipmentId: string, outcome: string, http: number, reference = BOOKING_REF) =>
    pool.query(
      "INSERT INTO gfl_tracking_refreshes(shipment_id,data_kind,source_mode,reference,full_refresh,received_at,http_status,config_fingerprint,current_events,outcome) VALUES($1,'TEST','MOCK',$2,true,now(),$3,'x','[]',$4)",
      [shipmentId, JSON.stringify(reference), http, outcome],
    );
  const detailExceptions = async (id: string) =>
    ((await staff(`shipments/${id}/tracking`)).data.situation.exceptions as string[]).includes("TRACKING_REFRESH_UNCERTAIN");
  await pool.query("UPDATE gfl_shipments SET tracking_references=$2 WHERE id=$1", [made.data.id, JSON.stringify([BOOKING_REF])]);
  const steps: [string, () => Promise<unknown>, boolean][] = [
    ["a complete 200 observation", () => refresh(made.data.id, "COMPLETE", 200), false],
    ["a later failed attempt", () => refresh(made.data.id, "FAILED", 503), true],
    ["a later complete one again", () => refresh(made.data.id, "COMPLETE", 200), false],
    ["a legacy 204 recorded as COMPLETE (replayed as no-new-data)", () => refresh(made.data.id, "COMPLETE", 204), true],
    ["a failure on a reference that is not attached", async () => {
      await refresh(made.data.id, "COMPLETE", 200);
      await refresh(made.data.id, "FAILED", 500, { carrierCode: "HLCU", kind: "BOOKING", value: "00000000" } as never);
    }, false],
  ];
  for (const [label, act, expected] of steps) {
    await act();
    assert.equal(await rowFlag(made.data.id), expected, `row flag: ${label}`);
    assert.equal((await flagged()).has(made.data.id), expected, `attention filter: ${label}`);
    assert.equal(await detailExceptions(made.data.id), expected, `parity with the detail situation: ${label}`);
  }
  // a LIVE-mode failure never marks a MOCK-mode screen
  await pool.query("UPDATE gfl_shipments SET tracking_references='[]' WHERE id=$1", [made.data.id]);
  assert.equal(await rowFlag(made.data.id), false, "detached reference no longer needs attention");
  // open alert on the shipment's active monitor
  const alertShipment = tiedIds[10]; // BOOKED
  const monitor = (await pool.query("SELECT id,version FROM gfl_monitors WHERE shipment_id=$1", [alertShipment])).rows[0];
  assert.equal(monitor, undefined, "tied rows were inserted without monitors");
  const monitorId = randomUUID();
  await pool.query(
    "INSERT INTO gfl_monitors(id,shipment_id,baseline,data_kind,source,target_kind,customer_id) VALUES($1,$2,'{}','TEST','STAFF_INPUT','SHIPMENT',$3)",
    [monitorId, alertShipment, customerB],
  );
  const observationId = randomUUID();
  await pool.query(
    "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) VALUES($1,$2,1,'h','{}','{}','{}','MOCK')",
    [observationId, monitorId],
  );
  const alertId = randomUUID();
  await pool.query(
    "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result) VALUES($1,$2,$3,1,'r','{\"status\":\"ETA_CHANGED\"}')",
    [alertId, monitorId, observationId],
  );
  assert.ok((await flagged()).has(alertShipment), "open alert");
  assert.equal(await rowFlag(alertShipment), true);
  await pool.query("UPDATE gfl_alerts SET state='RESOLVED' WHERE id=$1", [alertId]);
  assert.ok(!(await flagged()).has(alertShipment), "resolved alert");
  await pool.query("UPDATE gfl_alerts SET state='OPEN' WHERE id=$1", [alertId]);
  await pool.query("UPDATE gfl_monitors SET state='PAUSED' WHERE id=$1", [monitorId]);
  assert.ok(!(await flagged()).has(alertShipment), "paused monitor");
  await pool.query("UPDATE gfl_monitors SET state='ACTIVE' WHERE id=$1", [monitorId]);
  await pool.query("UPDATE gfl_shipments SET status='DELIVERED' WHERE id=$1", [alertShipment]);
  assert.ok(!(await flagged()).has(alertShipment), "schedule alerts stop applying once delivered");
  await pool.query("UPDATE gfl_shipments SET status='COMPLETED' WHERE id=$1", [alertShipment]);
  assert.ok(!(await flagged()).has(alertShipment), "terminal shipments never need attention");
  // A tracking alert is what the card's situation reports (observation of this mode, any
  // monitor state): the filter and the situation must agree.
  const trackedShipment = tiedIds[11]; // BOOKED, no monitor yet
  const trackingMonitor = randomUUID();
  await pool.query(
    "INSERT INTO gfl_monitors(id,shipment_id,baseline,data_kind,source,target_kind,customer_id,state) VALUES($1,$2,'{}','TEST','STAFF_INPUT','SHIPMENT',$3,'PAUSED')",
    [trackingMonitor, trackedShipment, customerB],
  );
  const trackingObservation = randomUUID();
  await pool.query(
    "INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) VALUES($1,$2,1,'t','{}','{}','{}','MOCK')",
    [trackingObservation, trackingMonitor],
  );
  const trackingAlert = randomUUID();
  await pool.query(
    "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result) VALUES($1,$2,$3,1,'t',$4)",
    [trackingAlert, trackingMonitor, trackingObservation, JSON.stringify({ kind: "TRACKING", exceptions: ["ROLLED_OVER"] })],
  );
  const situationExceptions = async (id: string) =>
    (await staff(`shipments/${id}/tracking`)).data.situation.exceptions as string[];
  assert.ok((await situationExceptions(trackedShipment)).includes("ROLLED_OVER"));
  assert.ok((await flagged()).has(trackedShipment), "open tracking alert, even on a paused monitor");
  assert.equal(await rowFlag(trackedShipment), true);
  await pool.query("UPDATE gfl_alerts SET state='RESOLVED' WHERE id=$1", [trackingAlert]);
  assert.ok(!(await situationExceptions(trackedShipment)).includes("ROLLED_OVER"));
  assert.ok(!(await flagged()).has(trackedShipment), "resolved tracking alert");

  // ---- T&T summaries cover exactly the requested ids ---------------------
  const sample = (await index({ limit: 10 })).data.items.map((i: ShipmentIndexPage["items"][number]) => i.id) as string[];
  const refreshCount = async () => (await pool.query("SELECT count(*) FROM gfl_tracking_refreshes")).rows[0].count;
  const quotaCalls = async () => (await pool.query("SELECT count(*) FROM gfl_quota_calls")).rows[0].count;
  const before = [await refreshCount(), await quotaCalls()];
  const summary = await staff(`shipments/tracking/situations?ids=${sample.join(",")}`);
  assert.equal(summary.status, 200);
  assert.deepEqual(Object.keys(summary.data).sort(), [...sample].sort(), "exactly the requested ids");
  for (const id of sample) {
    assert.ok(summary.data[id].situation && Array.isArray(summary.data[id].references));
    assert.equal("history" in summary.data[id], false);
  }
  const duplicated = await staff(`shipments/tracking/situations?ids=${sample[0]},${sample[0]}`);
  assert.deepEqual(Object.keys(duplicated.data), [sample[0]]);
  assert.deepEqual([await refreshCount(), await quotaCalls()], before, "reading summaries never refreshes or calls a carrier");
  const many = (await index({ limit: SHIPMENT_SUMMARY_MAX_IDS })).data.items.map((i: any) => i.id) as string[];
  assert.equal((await staff(`shipments/tracking/situations?ids=${many.join(",")}`)).status, 200, "a full page is accepted");
  for (const bad of [
    "", "ids=", "ids=not-a-uuid", `ids=${sample[0]},nope`, `ids=${randomUUID()}`, `ids=${liveShipment}`,
    `ids=${sample[0]},${liveShipment}`,
    `ids=${Array.from({ length: SHIPMENT_SUMMARY_MAX_IDS + 1 }, () => randomUUID()).join(",")}`,
    `ids=${sample[0]}&ids=${sample[1]}`,
  ])
    assert.ok([400, 404].includes((await staff(`shipments/tracking/situations?${bad}`)).status), bad);
  assert.equal((await staff(`shipments/tracking/situations?ids=${liveShipment}`)).status, 404, "hidden id is a 404");
  assert.equal((await staff(`shipments/tracking/situations?${new URLSearchParams({ ids: "x,y" })}`)).status, 400);
  assert.equal((await staff("shipments/tracking/situations")).status, 400, "an unscoped read is refused");
  // The detail read is independent of the list: any in-kind id resolves, out-of-kind does not.
  assert.equal((await staff(`operations/shipments/${tiedIds[3]}`)).status, 200);
  assert.equal((await staff(`operations/shipments/${liveShipment}`)).status, 404);
  // A fixed number of queries per summary read, however many ids.
  let queries = 0;
  const counting = new Proxy(pool, {
    get: (target, prop, receiver) =>
      prop === "query" ? (...args: unknown[]) => (queries++, (target.query as any)(...args)) : Reflect.get(target, prop, receiver),
  });
  const reads = await readShipmentTrackingMany(counting, many, "MOCK", "TEST", { includeHistory: false });
  assert.equal(reads.size, many.length);
  assert.ok(queries <= 4, `summary read used ${queries} queries for ${many.length} shipments`);

  // ---- 5,000 shipments ---------------------------------------------------
  await pool.query(
    `INSERT INTO gfl_customers(id,name,data_kind)
     SELECT gen_random_uuid(),'Scale customer '||n,'TEST' FROM generate_series(1,40) n`,
  );
  const scaleStart = Date.now();
  await pool.query(
    `INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,created_at,updated_at)
     SELECT gen_random_uuid(), c.id, 'SCALE-'||lpad(n::text,5,'0'),
       (ARRAY['VNHPH','VNSGN','CNSHA','SGSIN'])[1+n%4], (ARRAY['DEHAM','NLRTM','USLAX','BEANR'])[1+(n/4)%4],
       (ARRAY['BOOKED','IN_TRANSIT','ARRIVED','DELIVERED','COMPLETED','CANCELLED'])[1+n%6], 'TEST',
       timestamptz '2032-01-01' + ((n/7) || ' seconds')::interval + ((n%3) || ' microseconds')::interval,
       timestamptz '2032-01-01' + (n || ' seconds')::interval
     FROM generate_series(1,5000) n
     JOIN LATERAL (SELECT id FROM gfl_customers WHERE name LIKE 'Scale customer %' ORDER BY name OFFSET (n%40) LIMIT 1) c ON true`,
  );
  await pool.query("ANALYZE gfl_shipments");
  t.diagnostic(`seeded 5,000 shipments in ${Date.now() - scaleStart} ms`);
  const scaleTotal = total + 1 + 5000;
  const timing: Record<string, number[]> = {};
  const timed = async <T,>(label: string, fn: () => Promise<T>) => {
    const t0 = performance.now();
    const out = await fn();
    (timing[label] ||= []).push(performance.now() - t0);
    return out;
  };
  const wholeWalk = await (async () => {
    const pages: ShipmentIndexPage[] = [];
    let cursor: string | null = null;
    do {
      const r: { status: number; data: ShipmentIndexPage } = await timed("page (created_desc, limit 30)", () => index({ limit: 30, ...(cursor ? { cursor } : {}) }));
      assert.equal(r.status, 200);
      pages.push(r.data);
      cursor = r.data.nextCursor;
    } while (cursor);
    return pages;
  })();
  const scaleIds = wholeWalk.flatMap((p) => p.items.map((i) => i.id));
  assert.equal(scaleIds.length, scaleTotal);
  assert.equal(new Set(scaleIds).size, scaleTotal, "no row repeated across ~170 pages");
  assert.deepEqual(
    scaleIds,
    (await pool.query("SELECT id FROM gfl_shipments WHERE data_kind='TEST' ORDER BY created_at DESC,id DESC")).rows.map((r) => r.id),
  );
  assert.equal(wholeWalk[0].overall, scaleTotal);
  for (let i = 0; i < 5; i++) {
    await timed("first page", () => index({ limit: 25 }));
    const hit = await timed("search (reference)", () => index({ q: "SCALE-04242" }));
    assert.equal(hit.data.total, 1);
    await timed("search (customer + route)", () => index({ q: "scale customer 7 vnhph" }));
    await timed("lifecycle filter + sort", () => index({ lifecycle: "IN_TRANSIT", sort: "reference_asc", limit: 30 }));
    const att = await timed("attention filter", () => index({ attention: "1", limit: 30 }));
    assert.equal(att.status, 200);
    const ids = (await index({ limit: 30 })).data.items.map((x: any) => x.id).join(",");
    await timed("page T&T summaries (30 ids)", () => staff(`shipments/tracking/situations?ids=${ids}`));
    await timed("single detail", () => staff(`operations/shipments/${scaleIds[4000]}`));
  }
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)];
  const table = Object.entries(timing).map(([k, v]) => `${k}: n=${v.length} median ${median(v).toFixed(1)} ms, p95 ${p95(v).toFixed(1)} ms`);
  t.diagnostic(`5k-shipment API latency (in-process HTTP):\n  ${table.join("\n  ")}`);
  // Index scans, not full sorts, for the default list and a deep page.
  // (Run before the cleanup below: the plan needs the 5k rows.)
  const plan = (
    await pool.query(
      "EXPLAIN SELECT s.id FROM gfl_shipments s WHERE s.data_kind='TEST' AND (s.created_at,s.id)<($1::timestamptz,$2::uuid) ORDER BY s.created_at DESC,s.id DESC LIMIT 31",
      ["2032-01-01T00:20:00Z", randomUUID()],
    )
  ).rows.map((r) => r["QUERY PLAN"]).join("\n");
  assert.match(plan, /gfl_shipments_created_page/, plan);
  // Leave the shared test database as found: the scale rows are the only bulk data.
  await pool.query("DELETE FROM gfl_shipments WHERE reference LIKE 'SCALE-%'");
  await pool.query("DELETE FROM gfl_customers WHERE name LIKE 'Scale customer %'");

  // ---- exceptions the card derives from T&T evidence (no persisted alert) ----
  // The card's exception line comes from stored events + the saved itinerary, not from
  // alerts. The "needs attention" filter must keep any such shipment (non-terminal) and
  // must not invent attention for shipments the card reports as clean.
  const fixture = JSON.parse(await readFile("tests/fixtures/synthetic-carrier/track-trace-booking.json", "utf8"));
  const stamp = new Date().toISOString();
  const fixtureEvents = await normalizeTrackingEvents(fixture, "MOCK", stamp);
  const planLegs = trackingMovements(fixtureEvents).map((m, index) => ({
    index, carrierCode: m.carrierCode, sourceMode: m.sourceMode, pol: m.pol, pod: m.pod, vesselName: m.vesselName,
    vesselImo: m.vesselImo, exportVoyage: m.exportVoyage, etd: m.etd, eta: m.eta,
  }));
  const staffId = (await pool.query("SELECT id FROM gfl_users WHERE email='index@gfl.test'")).rows[0].id;
  const tracked = async (label: string, plan: { etaShiftHours?: number; cutoffAt?: string } = {}) => {
    const id = randomUUID();
    // A booking number is unique to one shipment: give each its own copy of the fixture.
    const reference = { ...BOOKING_REF, value: `EVT${id.slice(0, 8).toUpperCase()}` };
    const mockEvents = JSON.parse(JSON.stringify(fixture).replaceAll(BOOKING_REF.value, reference.value));
    const baseline = {
      source: "ISSUED_QUOTE_SNAPSHOT", recordedAt: stamp,
      legs: planLegs.map((l, i) =>
        i === 1 && plan.etaShiftHours ? { ...l, eta: new Date(Date.parse(l.eta!) - plan.etaShiftHours * 3600e3).toISOString() } : l),
      cutoffs: plan.cutoffAt ? [{ code: "FCL", at: plan.cutoffAt, pol: "VNHPH" }] : [],
    };
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,tracking_references,tracking_baseline,tracking_baseline_captured) VALUES($1,$2,$3,'VNHPH','SAJED','BOOKED','TEST',$4,$5,true)",
      [id, customerA, `EVT-${label}`, JSON.stringify([reference]), JSON.stringify(baseline)],
    );
    // The real manual-refresh write path, against the MOCK adapter (no network).
    await refreshShipmentTracking(pool, id, staffId, new HapagLloydTrackingAdapter({ mode: "MOCK", mockEvents }));
    assert.equal((await pool.query("SELECT count(*) FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id WHERE m.shipment_id=$1", [id])).rows[0].count, "0", "no persisted alert");
    return id;
  };
  const cardExceptions = async (id: string) => (await staff(`shipments/${id}/tracking`)).data.situation.exceptions as string[];
  const evtFlagged = async () => new Set<string>((await ref({ attention: "1", q: "EVT-" })).items.map((i: any) => i.id));
  const evtRow = async (id: string) => (await ref({ q: "EVT-" })).items.find((i: any) => i.id === id);

  const delayed = await tracked("DELAYED", { etaShiftHours: 48 });
  const onTime = await tracked("ON-TIME");
  const closedDelayed = await tracked("CLOSED-DELAYED", { etaShiftHours: 48 });
  assert.ok((await cardExceptions(delayed)).includes("DELAYED:LEG_2"), "the card shows the delay");
  assert.deepEqual(await cardExceptions(onTime), [], "control: a clean card");
  await pool.query("UPDATE gfl_shipments SET status='COMPLETED' WHERE id=$1", [closedDelayed]);
  let flaggedNow = await evtFlagged();
  assert.ok(flaggedNow.has(delayed), "an event-derived DELAYED exception keeps the shipment in 'needs attention'");
  assert.equal((await evtRow(delayed)).needs_attention, true, "and marks its row");
  assert.ok(!flaggedNow.has(onTime), "a clean shipment is not flagged");
  assert.equal((await evtRow(onTime)).needs_attention, false);
  assert.ok(!flaggedNow.has(closedDelayed), "terminal shipments are never flagged, whatever the card derives");

  // A cutoff that passes with no gate-in evidence becomes CUTOFF_UNVERIFIED with no write at all.
  const dueAt = new Date(Date.now() + 2500).toISOString();
  const cutoff = await tracked("CUTOFF", { cutoffAt: dueAt });
  assert.ok(!(await cardExceptions(cutoff)).some((e) => e.startsWith("CUTOFF_UNVERIFIED")));
  assert.ok(!(await evtFlagged()).has(cutoff), "before the cutoff: nothing to act on");
  await new Promise((r) => setTimeout(r, Math.max(0, Date.parse(dueAt) - Date.now()) + 300));
  assert.ok((await cardExceptions(cutoff)).includes("CUTOFF_UNVERIFIED:FCL"), "after the cutoff the card shows it");
  assert.ok((await evtFlagged()).has(cutoff), "and so does the filter, with no refresh in between");

  // Detaching the reference removes the evidence: card and filter both clear, via the reference write path.
  const version = (await pool.query("SELECT version FROM gfl_shipments WHERE id=$1", [delayed])).rows[0].version;
  assert.equal((await staff(`shipments/${delayed}/tracking/references`, "PUT", { version, references: [] })).status, 200);
  assert.deepEqual(await cardExceptions(delayed), []);
  assert.ok(!(await evtFlagged()).has(delayed), "no evidence, no event-derived attention");

  // The stored fact is derived from immutable evidence: it can be re-derived, and it is mode-scoped.
  const rederived = await tracked("REDERIVED", { etaShiftHours: 48 });
  assert.ok((await evtFlagged()).has(rederived));
  assert.ok(
    (await listShipmentIndex(pool, { attention: "1", q: "EVT-REDERIVED" }, "MOCK")).items.some((i) => i.id === rederived),
  );
  assert.equal(
    (await listShipmentIndex(pool, { attention: "1", q: "EVT-REDERIVED" }, "LIVE")).items.length,
    0,
    "a MOCK evaluation never marks a LIVE-mode screen",
  );
  await pool.query("DELETE FROM gfl_shipment_tracking_attention WHERE shipment_id=$1", [rederived]);
  assert.ok(!(await evtFlagged()).has(rederived), "without its stored fact the filter cannot see the evidence...");
  assert.ok((await backfillTrackingAttention(pool)) >= 1, "...so the catch-up re-derives it from stored refreshes");
  assert.ok((await evtFlagged()).has(rederived));
  assert.equal(await backfillTrackingAttention(pool), 0, "idempotent");
  const stored = (await pool.query("SELECT exceptions FROM gfl_shipment_tracking_attention WHERE shipment_id=$1", [rederived])).rows[0].exceptions;
  assert.deepEqual(stored, (await cardExceptions(rederived)).filter((e) => !e.startsWith("TRACKING_REFRESH")), "the stored fact is what the card derives from evidence");
});
