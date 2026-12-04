import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import { seedTestData, resetTestData } from "../backend/dbCommand.ts";
import {
  claimJob,
  processJob,
  failJob,
  runOnce,
} from "../backend/monitorWorker.ts";
import { PostgresQuotaStore } from "../backend/carriers/postgresQuota.ts";
import { LiveRequestGuard } from "../backend/carriers/liveRequestGuard.ts";
import { buildMockDcsaVesselScheduleFixtures } from '../tests/fixtures/schedules.ts';
import { normalizeHapagVesselScheduleResponse } from '../backend/carriers/hapagLloydScheduleAdapter.ts';
import { detectScheduleChange } from "../shared/scheduleMonitoring.ts";

test("B3 real database, HTTP, monitoring worker and provider arbitration", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith("_test"));
  Object.assign(process.env, {
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    NODE_ENV: "test",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3103",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url),
    otherPool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  await migrate(pool);
  await seedTestData(pool);
  const user = randomUUID();
  await pool.query(
    "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
    [user, "b3@gfl.test", await bcrypt.hash("b3-test-password-only", 12)],
  );
  const { createApplication } = await import("../backend/server.ts");
  let app: any,
    server: any,
    base = "";
  const start = async () => {
    app = await createApplication();
    server = createServer(app.app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  };
  const stop = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
  };
  await start();
  t.after(async () => {
    await stop();
    await pool.end();
    await otherPool.end();
  });
  const client = () => {
    let cookie = "",
      csrf = "";
    return async (path: string, method = "GET", body?: any) => {
      const r = await fetch(base + "/api/" + path, {
        method,
        headers: {
          Cookie: cookie,
          Origin: process.env.APP_ORIGIN!,
          "Content-Type": "application/json",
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
  const a = client(),
    b = client(),
    anon = client();
  for (const c of [a, b]) {
    await c("auth/session");
    assert.equal(
      (
        await c("auth/login", "POST", {
          email: "b3@gfl.test",
          password: "b3-test-password-only",
        })
      ).status,
      200,
    );
  }
  let customer: any, ship: any, monitor: any, revision: any;
  const vessels = normalizeHapagVesselScheduleResponse(
    buildMockDcsaVesselScheduleFixtures(),
    "MOCK",
  ).vesselSchedules;
  await t.test(
    "seed idempotency, authenticated standalone booking and shipment persistence",
    async () => {
      assert.equal((await anon("operations/shipments")).status, 401);
      const before = (await pool.query("SELECT count(*) FROM gfl_shipments"))
        .rows[0].count;
      await seedTestData(pool);
      assert.equal(
        (await pool.query("SELECT count(*) FROM gfl_shipments")).rows[0].count,
        before,
      );
      const seeded = (await a("operations/shipments")).data.find(
        (s: any) => s.fixture_origin === "b3:standalone",
      );
      await a(`operations/shipments/${seeded.id}`, "PUT", {
        version: seeded.version,
        reference: "Edited TEST fixture preserved",
        cargo: seeded.cargo,
        status: seeded.status,
        note: "TEST seed edit",
      });
      await seedTestData(pool);
      assert.equal(
        (await a(`operations/shipments/${seeded.id}`)).data.reference,
        "Edited TEST fixture preserved",
      );
      customer = (await a("operations/customers")).data[0];
      const result = await a("operations/shipments", "POST", {
        customerId: customer.id,
        reference: "B3 standalone",
        bookingReference: "STAFF-BOOKING-REF",
        polCode: "VNHPH",
        podCode: "DEHAM",
        cargo: "TEST cargo",
      });
      assert.equal(result.status, 201);
      ship = result.data;
      assert.equal(ship.quote_revision_id, null);
      assert.ok(ship.booking_id);
      await stop();
      await start();
      assert.equal(
        (await b(`operations/shipments/${ship.id}`)).data.reference,
        "B3 standalone",
      );
      const invalid = await a("operations/shipments", "POST", {
        customerId: randomUUID(),
        reference: "invalid",
        polCode: "VNHPH",
        podCode: "DEHAM",
      });
      assert.equal(invalid.status, 422);
    },
  );
  await t.test(
    "quote-linked journey pins an issued revision and rejects wrong customers/drafts",
    async () => {
      const quote = (await a("operations/quotes")).data[0],
        q = (await a(`operations/quotes/${quote.id}`)).data;
      let r = q.revisions[0];
      const input = {
        customerId: q.customer_id,
        reference: "quote-linked",
        bookingReference: "",
        polCode: q.evidence.schedule.pol.unlocode,
        podCode: q.evidence.schedule.pod.unlocode,
        quoteRevisionId: r.id,
      };
      assert.equal(
        (await a("operations/shipments", "POST", input)).status,
        422,
      );
      r = (
        await a(`operations/quotes/${q.id}/issue`, "POST", {
          version: r.version,
          revisionId: r.id,
        })
      ).data;
      revision = r;
      assert.equal(
        (
          await a("operations/shipments", "POST", {
            ...input,
            customerId:
              customer.id === q.customer_id ? randomUUID() : customer.id,
          })
        ).status,
        422,
      );
      const linked = await a("operations/shipments", "POST", input);
      assert.equal(linked.status, 201);
      assert.equal(linked.data.quote_snapshot.revision.id, r.id);
      await a(`operations/quotes/${q.id}/revise`, "POST", {
        version: r.version,
      });
      assert.equal(
        (await a(`operations/shipments/${linked.data.id}`)).data.quote_snapshot
          .revision.revision,
        1,
      );
      await assert.rejects(
        pool.query(
          "UPDATE gfl_shipments SET quote_revision_id=NULL,quote_snapshot=NULL WHERE id=$1",
          [linked.data.id],
        ),
        (e: any) => e.code === "23514",
      );
      await seedTestData(pool);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_shipments WHERE fixture_origin='b3:quote-linked'",
          )
        ).rows[0].count,
        "1",
      );
    },
  );
  await t.test(
    "concurrent lifecycle edits, terminal reopen and immutable staff history",
    async () => {
      const payload = {
        version: ship.version,
        reference: ship.reference,
        cargo: "updated",
        status: "IN_TRANSIT",
        note: "Staff confirmation",
      };
      const results = await Promise.all([
        a(`operations/shipments/${ship.id}`, "PUT", payload),
        b(`operations/shipments/${ship.id}`, "PUT", payload),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      ship = results.find((r) => r.status === 200)!.data;
      ship = (
        await a(`operations/shipments/${ship.id}`, "PUT", {
          ...payload,
          version: ship.version,
          status: "COMPLETED",
        })
      ).data;
      assert.equal(
        (
          await a(`operations/shipments/${ship.id}`, "PUT", {
            ...payload,
            version: ship.version,
            status: "BOOKED",
          })
        ).status,
        422,
      );
      ship = (
        await a(`operations/shipments/${ship.id}`, "PUT", {
          ...payload,
          version: ship.version,
          status: "BOOKED",
          reopen: true,
        })
      ).data;
      assert.ok(
        (await a(`operations/shipments/${ship.id}`)).data.events.every(
          (e: any) => e.source === "USER_ACTION",
        ),
      );
      await assert.rejects(
        pool.query(
          "UPDATE gfl_shipment_events SET note='tamper' WHERE shipment_id=$1",
          [ship.id],
        ),
        (e: any) => e.code === "23514",
      );
    },
  );
  await t.test(
    "missing and ambiguous baselines never generate false delay observations",
    async () => {
      monitor = (await a("operations/monitoring")).data.find(
        (m: any) => m.shipment_id === ship.id,
      );
      await a(`operations/monitoring/${monitor.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      assert.equal(await runOnce(pool), true);
      let h = (await a(`operations/monitoring/${monitor.id}/history`)).data;
      assert.equal(h.observations[0].result.status, "CHECK_REQUIRED");
      assert.equal(h.alerts.length, 0);
      const option = (await a("operations/monitoring/options")).data.find(
        (o: any) =>
          o.baseline.carrierCode === "HLCU" &&
          o.baseline.carrierServiceCode === "FE3",
      );
      assert.ok(option);
      const { scheduleId, ...baseline } = option.baseline;
      baseline.baselineEta = "2026-11-25 15:00";
      monitor = (
        await a(`operations/monitoring/${monitor.id}`, "PUT", {
          version: monitor.version,
          baseline,
        })
      ).data;
      const item = { ...baseline, recordId: monitor.id };
      const v = vessels.find(
        (v) => v.vesselName.toUpperCase() === item.vesselName.toUpperCase(),
      )!;
      const calls = v.transportCalls.filter((c) => c.unlocode === item.podCode);
      assert.ok(calls.length);
      const ambiguous = structuredClone(v);
      ambiguous.transportCalls = [
        { ...calls[0], arrivalDateTime: "2026-11-24 15:00" },
        { ...calls[0], arrivalDateTime: "2026-11-26 15:00" },
      ];
      assert.equal(
        detectScheduleChange(item, [ambiguous]).status,
        "CHECK_REQUIRED",
      );
      assert.equal(
        detectScheduleChange({ ...item, baselineEta: undefined }, [v]).status,
        "CHECK_REQUIRED",
      );
    },
  );
  await t.test(
    "duplicate requests/execution produce one observation and alert; staff actions use CAS",
    async () => {
      const key = randomUUID();
      const x = await a(`operations/monitoring/${monitor.id}/check`, "POST", {
          requestKey: key,
        }),
        y = await b(`operations/monitoring/${monitor.id}/check`, "POST", {
          requestKey: key,
        });
      assert.equal(x.data.id, y.data.id);
      let job = await claimJob(pool);
      assert.ok(job);
      assert.equal(await processJob(pool, job), true);
      assert.equal(await processJob(otherPool, job), false);
      let h = (await a(`operations/monitoring/${monitor.id}/history`)).data;
      const count = h.observations.length,
        alerts = h.alerts.length;
      assert.equal(alerts, 1);
      await a(`operations/monitoring/${monitor.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      job = await claimJob(pool);
      await processJob(pool, job);
      h = (await a(`operations/monitoring/${monitor.id}/history`)).data;
      assert.equal(h.observations.length, count);
      assert.equal(h.alerts.length, alerts);
      const alert = h.alerts[0],
        payload = {
          version: alert.version,
          state: "RESOLVED",
          note: "Reviewed source schedule",
        };
      const edited = await Promise.all([
        a(`operations/alerts/${alert.id}`, "PUT", payload),
        b(`operations/alerts/${alert.id}`, "PUT", payload),
      ]);
      assert.deepEqual(edited.map((v) => v.status).sort(), [200, 409]);
      await stop();
      await start();
      h = (await a(`operations/monitoring/${monitor.id}/history`)).data;
      assert.equal(h.alerts[0].actions.length, 1);
      assert.equal(h.alerts[0].state, "RESOLVED");
    },
  );
  await t.test(
    "independent workers claim once, expired leases fence old owners and retries exhaust",
    async () => {
      await a(`operations/monitoring/${monitor.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      const jobs = await Promise.all([claimJob(pool), claimJob(otherPool)]);
      assert.equal(jobs.filter(Boolean).length, 1);
      const first = jobs.find(Boolean)!;
      await pool.query(
        "UPDATE gfl_monitor_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
        [first.id],
      );
      const second = await claimJob(otherPool);
      assert.equal(second.id, first.id);
      assert.notEqual(second.lease_token, first.lease_token);
      assert.equal(await processJob(pool, first), false);
      await failJob(pool, first, "old owner");
      assert.equal(
        (
          await pool.query("SELECT state FROM gfl_monitor_jobs WHERE id=$1", [
            first.id,
          ])
        ).rows[0].state,
        "RUNNING",
      );
      await failJob(otherPool, second, "retryable");
      await pool.query(
        "UPDATE gfl_monitor_jobs SET available_at=clock_timestamp() WHERE id=$1",
        [first.id],
      );
      const third = await claimJob(pool);
      assert.equal(third.attempts, 3);
      await failJob(pool, third, "still failing");
      assert.equal(
        (
          await pool.query("SELECT state FROM gfl_monitor_jobs WHERE id=$1", [
            first.id,
          ])
        ).rows[0].state,
        "FAILED",
      );
      await a(`operations/monitoring/${monitor.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      const stale = await claimJob(pool);
      // Pausing is the caller's subscription state: it neither bumps the baseline version nor loses evidence.
      const paused = await a(`operations/monitoring/${monitor.id}/subscription`, "PATCH", { state: "PAUSED" });
      assert.equal(paused.status, 200);
      assert.equal(paused.data.version, monitor.version);
      monitor = paused.data;
      assert.equal(await processJob(pool, stale), false);
      assert.equal(
        (
          await pool.query("SELECT state FROM gfl_monitor_jobs WHERE id=$1", [
            stale.id,
          ])
        ).rows[0].state,
        "CANCELLED",
      );
    },
  );
  await t.test('lease expiry rolls back in-flight writes; changed RFQ routes cancel stale work', async () => {
    const rfq=(await a('operations/requests')).data.find((r:any)=>r.extracted.originLocode&&r.extracted.destinationLocode);assert.ok(rfq);
    const baseline={carrierCode:'HLCU',carrierServiceCode:'FE3',vesselName:'EXAMPLE VOYAGER AK',polCode:rfq.extracted.originLocode||'VNHPH',podCode:rfq.extracted.destinationLocode||'DEHAM'};
    const created=await a('operations/monitoring','POST',{baseline});assert.equal(created.status,201);const m=created.data;
    await a(`operations/monitoring/${m.id}/check`,'POST',{requestKey:randomUUID()});
    const job=await claimJob(pool,1);
    await pool.query(`CREATE FUNCTION b3_slow_observation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.2); RETURN NEW; END $$; CREATE TRIGGER b3_slow_observation BEFORE INSERT ON gfl_observations FOR EACH ROW EXECUTE FUNCTION b3_slow_observation()`);
    try { await assert.rejects(processJob(pool,job),/LEASE_LOST/); }
    finally { await pool.query('DROP TRIGGER b3_slow_observation ON gfl_observations; DROP FUNCTION b3_slow_observation()'); }
    assert.equal((await pool.query('SELECT count(*) FROM gfl_observations WHERE monitor_id=$1',[m.id])).rows[0].count,'0');
    await failJob(pool,job,'expired owner');
    // Recover the failed attempt through another lease and complete once.
    const recovered=await claimJob(otherPool);assert.equal(recovered.id,job.id);await processJob(otherPool,recovered);
    {
      const tied=await a('operations/monitoring','POST',{rfqId:rfq.id,baseline});assert.equal(tied.status,201);
      await a(`operations/monitoring/${tied.data.id}/check`,'POST',{requestKey:randomUUID()});
      await pool.query("UPDATE gfl_rfqs SET extracted=jsonb_set(extracted,'{originLocode}',to_jsonb($1::text)) WHERE id=$2",[rfq.extracted.originLocode==='VNHPH'?'VNSGN':'VNHPH',rfq.id]);
      const stale=await claimJob(pool);assert.equal(await processJob(pool,stale),false);
      assert.equal((await pool.query('SELECT state FROM gfl_monitor_jobs WHERE id=$1',[stale.id])).rows[0].state,'CANCELLED');
    }
  });
  await t.test(
    "booking reference corrections use separate CAS and retain immutable history",
    async () => {
      const current = (await a(`operations/shipments/${ship.id}`)).data;
      const payload = {
        version: current.version,
        reference: current.reference,
        cargo: current.cargo,
        status: current.status,
        note: "Correct manual booking reference",
        bookingReference: "STAFF-CORRECTED-BOOKING",
        bookingVersion: current.booking_version,
      };
      const corrected = await a(
        `operations/shipments/${ship.id}`,
        "PUT",
        payload,
      );
      assert.equal(corrected.status, 200);
      assert.equal(corrected.data.booking_version, current.booking_version + 1);
      const stale = await a(`operations/shipments/${ship.id}`, "PUT", {
        ...payload,
        version: corrected.data.version,
        bookingReference: "stale overwrite",
      });
      assert.equal(stale.status, 409);
      const saved = (await b(`operations/shipments/${ship.id}`)).data;
      assert.equal(saved.booking_reference, "STAFF-CORRECTED-BOOKING");
      assert.equal(
        saved.events[0].snapshot.booking_reference,
        "STAFF-CORRECTED-BOOKING",
      );
      assert.equal(
        saved.events[0].snapshot.previous_booking_reference,
        current.booking_reference,
      );
      assert.equal(
        saved.events.at(-1).snapshot.booking_reference,
        "STAFF-BOOKING-REF",
      );
      await stop();
      await start();
      assert.equal(
        (await a(`operations/shipments/${ship.id}`)).data.booking_reference,
        "STAFF-CORRECTED-BOOKING",
      );
    },
  );
  await t.test(
    "stopping a saved itinerary: strict baseline PUT; unwatch/re-watch is a subscription change on the same monitor",
    async () => {
      const list = (await a("operations/monitoring")).data as any[];
      const saved = list.find((m) => m.state === "ACTIVE" && m.baseline.scheduleId); // saved from a search
      assert.ok(saved, "a monitor saved from a search exposes its scheduleId");
      // The baseline PUT is strict: identity fields (recordId, scheduleId) are refused.
      const raw = await a(`operations/monitoring/${saved.id}`, "PUT", { version: saved.version, baseline: saved.baseline });
      assert.equal(raw.status, 400);
      const closed = await a(`operations/monitoring/${saved.id}/subscription`, "PATCH", { state: "CLOSED" });
      assert.equal(closed.status, 200, JSON.stringify(closed.data));
      assert.equal(closed.data.state, "CLOSED");
      assert.equal(closed.data.version, saved.version, "unwatch never bumps the baseline version");
      assert.ok(!(await a("operations/monitoring")).data.some((m: any) => m.id === saved.id), "gone from the active list");
      assert.ok((await a("operations/monitoring?view=history")).data.some((m: any) => m.id === saved.id), "kept in history");
      const reopened = await a(`operations/monitoring/${saved.id}/subscription`, "PATCH", { state: "ACTIVE" });
      assert.equal(reopened.status, 200);
      assert.equal(reopened.data.state, "ACTIVE");
    },
  );
  await t.test(
    "manual route correction: versioned history, monitor sync, evidence untouched; linked/itinerary conflicts refused",
    async () => {
      const first = (await a(`operations/shipments/${ship.id}`)).data;
      const other = first.pod_code === "SAJED" ? "DEHAM" : "SAJED";
      const edit = (shipment: any, extra: object = {}) => ({
        version: shipment.version,
        reference: shipment.reference,
        cargo: shipment.cargo,
        status: shipment.status,
        note: "Sửa tuyến nhập nhầm",
        ...extra,
      });
      const put = (id: string, body: object) => a(`operations/shipments/${id}`, "PUT", body);
      // A monitor carrying a vessel/schedule baseline for the old route is a conflict, never rewritten.
      const itinerary = await put(ship.id, edit(first, { polCode: first.pol_code, podCode: other }));
      assert.equal(itinerary.status, 409);
      assert.equal((await a(`operations/shipments/${ship.id}`)).data.pod_code, first.pod_code);

      // A manually created, route-only shipment (no quote, no itinerary) can be corrected.
      const created = await a("operations/shipments", "POST", {
        customerId: first.customer_id, reference: "route-typo", bookingReference: "", polCode: "VNHPH", podCode: "DEHAM", cargo: "",
      });
      assert.equal(created.status, 201);
      const plain = created.data;
      const monitor = async () =>
        (await pool.query("SELECT baseline,version FROM gfl_monitors WHERE shipment_id=$1 AND target_kind='SHIPMENT'", [plain.id])).rows[0];
      const before = await monitor();
      assert.equal(before.baseline.podCode, "DEHAM");
      // Invalid pairs never reach the database.
      assert.equal((await put(plain.id, edit(plain, { polCode: "VNHPH" }))).status, 400);
      assert.equal((await put(plain.id, edit(plain, { polCode: "SAJED", podCode: "SAJED" }))).status, 400);
      assert.equal((await put(plain.id, edit(plain, { polCode: "xx", podCode: "SAJED" }))).status, 400);
      // An unchanged route is an ordinary save, not a route correction.
      const same = await put(plain.id, edit(plain, { polCode: "VNHPH", podCode: "DEHAM" }));
      assert.equal(same.status, 200);
      assert.equal((await a(`operations/shipments/${plain.id}`)).data.events[0].action, "STATUS_CHANGED");
      // The correction: one transaction, one new version, one history row, monitor route in step.
      const eventsBefore = (await a(`operations/shipments/${plain.id}`)).data.events.length;
      const fixed = await put(plain.id, edit(same.data, { polCode: "VNHPH", podCode: "SAJED" }));
      assert.equal(fixed.status, 200, JSON.stringify(fixed.data));
      assert.equal(fixed.data.pod_code, "SAJED");
      assert.equal(fixed.data.version, same.data.version + 1);
      const saved = (await b(`operations/shipments/${plain.id}`)).data;
      assert.equal(saved.pod_code, "SAJED");
      assert.equal(saved.events.length, eventsBefore + 1);
      assert.equal(saved.events[0].action, "ROUTE_CORRECTED");
      assert.equal(saved.events[0].snapshot.previous_pod_code, "DEHAM");
      assert.equal(saved.events[0].snapshot.pod_code, "SAJED");
      assert.equal(saved.events.at(-1).snapshot.pod_code, "DEHAM"); // earlier history stays as written
      const after = await monitor();
      assert.deepEqual([after.baseline.polCode, after.baseline.podCode, after.version], ["VNHPH", "SAJED", before.version + 1]);
      // Stale versions are refused (CAS).
      assert.equal((await put(plain.id, edit(same.data, { polCode: "VNHPH", podCode: "DEHAM" }))).status, 409);
      assert.equal((await pool.query("SELECT pod_code FROM gfl_shipments WHERE id=$1", [plain.id])).rows[0].pod_code, "SAJED");
      // A shipment linked to an issued quote keeps the quote's route.
      const linked = (await pool.query("SELECT id,version,reference,cargo,status,pol_code,pod_code FROM gfl_shipments WHERE quote_revision_id IS NOT NULL LIMIT 1")).rows[0];
      assert.ok(linked, "the quote-linked journey above must have produced a linked shipment");
      const refused = await put(linked.id, edit(linked, { polCode: linked.pol_code, podCode: linked.pod_code === "SAJED" ? "DEHAM" : "SAJED" }));
      assert.equal(refused.status, 409);
      assert.equal((await pool.query("SELECT pod_code FROM gfl_shipments WHERE id=$1", [linked.id])).rows[0].pod_code, linked.pod_code);
    },
  );
  await t.test(
    "equal-millisecond reservations remain distinct at quota enforcement",
    async () => {
      const api = "TEST-EQUAL-MILLISECOND",
        at = Date.now();
      await pool.query("INSERT INTO gfl_quota_buckets(api) VALUES($1)", [api]);
      await Promise.all([
        pool.query(
          "INSERT INTO gfl_quota_calls(api,at_ms,purpose) VALUES($1,$2,'MANUAL')",
          [api, at],
        ),
        otherPool.query(
          "INSERT INTO gfl_quota_calls(api,at_ms,purpose) VALUES($1,$2,'MANUAL')",
          [api, at],
        ),
      ]);
      const store = new PostgresQuotaStore(otherPool);
      const rejected = await store.reserve(
        api,
        { dailyLimit: 2, minIntervalMs: 0, cacheTtlMs: 0 },
        "MANUAL",
        "CACHE_FIRST",
      );
      assert.equal(
        rejected?.reason,
        "DAILY_LIMIT",
        "two persisted rows must exhaust a limit of two even when timestamps match",
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_quota_calls WHERE api=$1",
            [api],
          )
        ).rows[0].count,
        "2",
      );
      const allocationApi = "TEST-EQUAL-PURPOSES";
      await pool.query("INSERT INTO gfl_quota_buckets(api) VALUES($1)", [
        allocationApi,
      ]);
      await pool.query(
        "INSERT INTO gfl_quota_calls(api,at_ms,purpose) VALUES($1,$2,'MONITORING'),($1,$2,'MONITORING'),($1,$2,'MANUAL')",
        [allocationApi, at],
      );
      const settings = {
        dailyLimit: 4,
        minIntervalMs: 0,
        cacheTtlMs: 0,
        allocation: { monitoring: 2, reserve: 1 },
      };
      assert.equal(
        (
          await store.reserve(
            allocationApi,
            settings,
            "MONITORING",
            "CACHE_FIRST",
          )
        )?.reason,
        "ALLOCATION",
      );
      assert.equal(
        (await store.reserve(allocationApi, settings, "MANUAL", "CACHE_FIRST"))
          ?.reason,
        "ALLOCATION",
      );
      assert.equal(
        await store.reserve(allocationApi, settings, "MANUAL", "REFRESH"),
        undefined,
      );
      assert.equal(
        (await store.reserve(allocationApi, settings, "MANUAL", "REFRESH"))
          ?.reason,
        "DAILY_LIMIT",
      );
      const guard = new LiveRequestGuard("REFRESH-SNAPSHOT", () => at + 1);
      const persisted = { all: [at, at], monitoring: [at] };
      const snapshot = {
        load: (key: string) =>
          key.endsWith(":MONITORING") ? persisted.monitoring : persisted.all,
        save: () => {},
      };
      guard.configure({ dailyLimit: 2, minIntervalMs: 0, cacheTtlMs: 0 });
      guard.useStore(snapshot);
      guard.useStore(snapshot);
      guard.useStore({ ...snapshot });
      assert.equal(guard.getUsage().usedLast24h, 2);
      assert.deepEqual(guard.getUsage().usedByPurpose, {
        manual: 1,
        monitoring: 1,
      });
      let upstream = 0;
      const denied = await guard.run("third", async () => ++upstream);
      assert.equal(denied.ok, false);
      assert.equal(upstream, 0);
      persisted.all.push(at);
      persisted.monitoring.push(at);
      guard.useStore(snapshot);
      guard.useStore(snapshot);
      assert.equal(guard.getUsage().usedLast24h, 3);
      assert.deepEqual(guard.getUsage().usedByPurpose, {
        manual: 1,
        monitoring: 2,
      });
    },
  );
  await t.test(
    "shared quota locks independent sessions; allocation, cache and legacy import retain rules",
    async () => {
      const storeA = new PostgresQuotaStore(pool),
        storeB = new PostgresQuotaStore(otherPool),
        settings = { dailyLimit: 2, minIntervalMs: 60000, cacheTtlMs: 60000 };
      const results = await Promise.all([
        storeA.reserve("TEST-INDEPENDENT", settings, "MANUAL", "CACHE_FIRST"),
        storeB.reserve(
          "TEST-INDEPENDENT",
          settings,
          "MONITORING",
          "CACHE_FIRST",
        ),
      ]);
      assert.equal(results.filter((r) => r === undefined).length, 1);
      assert.equal(
        results.filter((r) => r?.reason === "MIN_INTERVAL").length,
        1,
      );
      const a = new LiveRequestGuard("TEST-DEDUP"),
        b = new LiveRequestGuard("TEST-DEDUP");
      a.configure({ ...settings, minIntervalMs: 0 });
      b.configure({ ...settings, minIntervalMs: 0 });
      a.useStore(storeA);
      b.useStore(storeB);
      let calls = 0;
      const call = async () => {
        calls++;
        return "value";
      };
      const cacheUntil = () => Date.now() + 60000;
      const same = await Promise.all([
        a.run("same", call, { cacheUntil }),
        a.run("same", call, { cacheUntil }),
      ]);
      assert.ok(same.every((r) => r.ok));
      assert.equal(calls, 1);
      assert.equal((await a.run("same", call, { cacheUntil })).ok, true);
      assert.equal(calls, 1);
      await b.run("other", call);
      const denied = await a.run("third", call);
      assert.equal(denied.ok, false);
      if (!denied.ok) assert.equal(denied.reason, "DAILY_LIMIT");
      const allocation = {
        dailyLimit: 3,
        minIntervalMs: 0,
        cacheTtlMs: 0,
        allocation: { monitoring: 1, reserve: 1 },
      };
      assert.equal(
        await storeA.reserve(
          "TEST-ALLOC",
          allocation,
          "MONITORING",
          "CACHE_FIRST",
        ),
        undefined,
      );
      assert.equal(
        (
          await storeB.reserve(
            "TEST-ALLOC",
            allocation,
            "MONITORING",
            "CACHE_FIRST",
          )
        )?.reason,
        "ALLOCATION",
      );
      assert.equal(
        await storeA.reserve("TEST-ALLOC", allocation, "MANUAL", "CACHE_FIRST"),
        undefined,
      );
      assert.equal(
        await storeB.reserve("TEST-ALLOC", allocation, "MANUAL", "REFRESH"),
        undefined,
      );
      const at = Date.now();
      const legacy = {
        load: (key: string) =>
          key === "SCHEDULES"
            ? [at, at]
            : key === "SCHEDULES:MONITORING"
              ? [at]
              : [],
        save: () => {},
      };
      await storeA.importLegacy(legacy);
      await storeB.importLegacy(legacy);
      assert.equal(
        (
          await storeA.reserve(
            "SCHEDULES",
            { dailyLimit: 2, minIntervalMs: 0, cacheTtlMs: 0 },
            "MANUAL",
            "CACHE_FIRST",
          )
        )?.reason,
        "DAILY_LIMIT",
      );
      assert.equal(
        (
          await storeB.reserve(
            "SCHEDULES",
            {
              dailyLimit: 3,
              minIntervalMs: 0,
              cacheTtlMs: 0,
              allocation: { monitoring: 1, reserve: 0 },
            },
            "MONITORING",
            "CACHE_FIRST",
          )
        )?.reason,
        "ALLOCATION",
      );

      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_quota_calls WHERE import_key LIKE 'legacy:SCHEDULES:%' AND purpose='MONITORING'",
          )
        ).rows[0].count,
        "1",
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_quota_calls WHERE import_key LIKE 'legacy:SCHEDULES:%'",
          )
        ).rows[0].count,
        "2",
      );
    },
  );
  await t.test(
    "LIVE background jobs never call providers, and guarded reset preserves other modes",
    async () => {
      const customerId = randomUUID(),
        monitorId = randomUUID(),
        jobId = randomUUID();
      await pool.query(
        "INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Synthetic LIVE isolation','LIVE')",
        [customerId],
      );
      await pool.query(
        "INSERT INTO gfl_monitors(id,baseline,data_kind,source) VALUES($1,'{}','LIVE','STAFF_INPUT')",
        [monitorId],
      );
      await pool.query(
        "INSERT INTO gfl_monitor_jobs(id,monitor_id,baseline_version,request_key) VALUES($1,$2,1,$3)",
        [jobId, monitorId, randomUUID()],
      );
      assert.equal(await runOnce(pool), true);
      assert.equal(
        (
          await pool.query(
            "SELECT state,error FROM gfl_monitor_jobs WHERE id=$1",
            [jobId],
          )
        ).rows[0].error,
        "BACKGROUND_LIVE_PROHIBITED",
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_observations WHERE monitor_id=$1",
            [monitorId],
          )
        ).rows[0].count,
        "0",
      );
      process.env.GFL_ALLOW_TEST_RESET = "true";
      await resetTestData(pool);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_monitors WHERE data_kind='TEST'",
          )
        ).rows[0].count,
        "0",
      );
      assert.equal(
        (
          await pool.query("SELECT count(*) FROM gfl_monitors WHERE id=$1", [
            monitorId,
          ])
        ).rows[0].count,
        "1",
      );
      await seedTestData(pool);
      await seedTestData(pool);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_shipments WHERE fixture_origin='b3:standalone'",
          )
        ).rows[0].count,
        "1",
      );
    },
  );
});
