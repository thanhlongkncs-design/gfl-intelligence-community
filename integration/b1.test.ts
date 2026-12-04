import { buildInitialPlannerSearchFilters } from '../tests/fixtures/core.ts';
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { openDatabase, migrate, transaction } from "../backend/db.ts";
import { seedTestData, resetTestData } from "../backend/dbCommand.ts";
import { INITIAL_SMART_EMAIL_REQUESTS } from '../tests/fixtures/oceanDomain.ts';
import { requestPayload } from "../frontend/src/api/operationsApi.ts";

test("B1 real PostgreSQL + HTTP boundaries", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(
    url && new URL(url).pathname.endsWith("_test"),
    "TEST_DATABASE_URL must identify a disposable database ending in _test",
  );
  process.env.DATABASE_URL = url;
  process.env.GFL_APP_MODE = "operational";
  process.env.GFL_DATA_MODE = "TEST";
  process.env.SESSION_SECRET = randomBytes(40).toString("hex");
  process.env.APP_ORIGIN = "http://127.0.0.1:3101";
  process.env.NODE_ENV = "test";
  for (const key of [
    "HAPAG_LLOYD_INTEGRATION_MODE",
    "HAPAG_LLOYD_SCHEDULES_MODE",
    "HAPAG_LLOYD_PRICES_MODE",
  ])
    process.env[key] = "MOCK";
  for (const key of ["GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"])
    process.env[key] = "";
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  let application: Awaited<
    ReturnType<typeof import("../backend/server.ts").createApplication>
  >;
  let server: Server, base: string;
  const password = "B1-test-password-only";
  const userId = randomUUID();
  const start = async () => {
    const { createApplication } = await import("../backend/server.ts");
    application = await createApplication();
    server = createServer(application.app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  const stop = async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
    await application.close();
  };
  const client = () => {
    let cookie = "",
      token = "";
    return {
      get cookie() {
        return cookie;
      },
      call: async (
        path: string,
        method = "GET",
        body?: unknown,
        extra: Record<string, string> = {},
      ) => {
        const response = await fetch(base + "/api/" + path, {
          method,
          headers: {
            "Content-Type": "application/json",
            Origin: process.env.APP_ORIGIN!,
            Cookie: cookie,
            "X-CSRF-Token": token,
            ...extra,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const setCookie = response.headers.get("set-cookie");
        if (setCookie) cookie = setCookie.split(";")[0];
        const data = response.status === 204 ? null : await response.json();
        if (data?.csrfToken) token = data.csrfToken;
        return { status: response.status, data, headers: response.headers };
      },
    };
  };
  t.after(async () => {
    if (server?.listening) await stop();
    await pool.end();
  });

  await t.test(
    "fresh migrations, repeat initialization and idempotent fixture seed preserve edits",
    async () => {
      await Promise.all([migrate(pool), migrate(pool)]);
      await seedTestData(pool);
      await seedTestData(pool);
      assert.equal(
        Number(
          (await pool.query("SELECT count(*) FROM gfl_rfqs")).rows[0].count,
        ),
        INITIAL_SMART_EMAIL_REQUESTS.length,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_rfqs WHERE fixture_origin IS NULL OR data_kind<>'TEST'",
          )
        ).rows[0].count,
        "0",
      );
      const id = (await pool.query("SELECT id FROM gfl_rfqs LIMIT 1")).rows[0]
        .id;
      await pool.query(
        "UPDATE gfl_rfqs SET subject='staff edit preserved' WHERE id=$1",
        [id],
      );
      await seedTestData(pool);
      assert.equal(
        (await pool.query("SELECT subject FROM gfl_rfqs WHERE id=$1", [id]))
          .rows[0].subject,
        "staff edit preserved",
      );
      await pool.query(
        "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
        [userId, "staff@gfl.test", await bcrypt.hash(password, 12)],
      );
      await start();
    },
  );
  const a = client(),
    b = client();
  const login = async (c: ReturnType<typeof client>) => {
    assert.equal((await c.call("auth/session")).status, 200);
    assert.equal(
      (
        await c.call("auth/login", "POST", {
          email: "staff@gfl.test",
          password,
        })
      ).status,
      200,
    );
  };
  await t.test(
    "authentication, CSRF, session rotation, cookie flags and equal staff access",
    async () => {
      for (const path of [
        "operations/customers",
        "operations/requests",
        "carriers/status",
        "ai/status",
      ])
        assert.equal((await a.call(path)).status, 401);
      assert.equal(
        (await a.call("operations/customers", "POST", { name: "not allowed" }))
          .status,
        401,
      );
      await a.call("auth/session");
      const anonymousCookie = a.cookie;
      assert.equal(
        (
          await a.call(
            "auth/login",
            "POST",
            { email: "staff@gfl.test", password },
            { Origin: "https://evil.test" },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await a.call("auth/login", "POST", {
            email: "staff@gfl.test",
            password: "incorrect",
          })
        ).status,
        401,
      );
      const result = await a.call("auth/login", "POST", {
        email: "staff@gfl.test",
        password,
      });
      assert.equal(result.status, 200);
      assert.notEqual(a.cookie, anonymousCookie);
      assert.match(result.headers.get("set-cookie")!, /HttpOnly/i);
      assert.match(result.headers.get("set-cookie")!, /SameSite=Lax/i);
      await login(b);
      assert.deepEqual(
        (await a.call("operations/requests")).data,
        (await b.call("operations/requests")).data,
      );
      assert.equal(
        (
          await a.call(
            "operations/customers",
            "POST",
            { name: "csrf rejected" },
            { "X-CSRF-Token": "" },
          )
        ).status,
        403,
      );
    },
  );
  let customer: any, contact: any, rfq: any;
  await t.test(
    "customer/contact/RFQ constraints, invalid inputs and relationship substitution",
    async () => {
      assert.equal(
        (
          await a.call("operations/customers", "POST", {
            name: "",
            dataKind: "LIVE",
          })
        ).status,
        400,
      );
      customer = (
        await a.call("operations/customers", "POST", {
          name: "Staff created TEST customer",
        })
      ).data;
      contact = (
        await a.call(`operations/customers/${customer.id}/contacts`, "POST", {
          name: "Synthetic test contact",
          email: "contact@gfl.test",
        })
      ).data;
      const other = (
        await a.call("operations/customers", "POST", {
          name: "Another TEST customer",
        })
      ).data;
      const draft = {
        customerId: customer.id,
        contactId: contact.id,
        subject: "B1 persisted RFQ",
        emailBody: "2x40HC Hai Phong to Hamburg",
        status: "ANALYZED",
        extracted: {
          ...INITIAL_SMART_EMAIL_REQUESTS[0].extracted,
          quantity: "2",
        },
        confirmations: {},
      };
      assert.equal(
        (
          await a.call("operations/requests", "POST", {
            ...draft,
            customerId: other.id,
          })
        ).status,
        422,
      );
      assert.equal(
        (
          await a.call("operations/requests", "POST", {
            ...draft,
            customerId: randomUUID(),
          })
        ).status,
        422,
      );
      assert.equal(
        (
          await a.call("operations/requests", "POST", {
            ...draft,
            extracted: { ...draft.extracted, quantity: "-1" },
            confirmations: { quantity: true },
          })
        ).status,
        422,
      );
      rfq = (await a.call("operations/requests", "POST", draft)).data;
      assert.ok(rfq.id);
      assert.equal(rfq.dataKind, "TEST");
      assert.equal(rfq.fixtureOrigin, null);
      assert.equal(rfq.extracted.customerName, customer.name);
      await assert.rejects(
        pool.query(
          "INSERT INTO gfl_rfqs(id,customer_id,contact_id,subject,original_text,status,extracted,data_kind) VALUES($1,$2,$3,'wrong relation','','SAVED','{}','TEST')",
          [randomUUID(), other.id, contact.id],
        ),
        (e: any) => e.code === "23503",
      );
      const live = randomUUID();
      await pool.query(
        "INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'LIVE isolated','LIVE')",
        [live],
      );
      assert.ok(
        !(await a.call("operations/customers")).data.some(
          (c: any) => c.id === live,
        ),
      );
      assert.equal(
        (
          await a.call("operations/requests", "POST", {
            ...draft,
            customerId: live,
            contactId: null,
          })
        ).status,
        422,
      );
      await assert.rejects(
        transaction(pool, async (db) => {
          await db.query(
            "UPDATE gfl_customers SET name='rollback' WHERE id=$1",
            [customer.id],
          );
          throw new Error("rollback");
        }),
      );
      assert.equal(
        (
          await pool.query("SELECT name FROM gfl_customers WHERE id=$1", [
            customer.id,
          ])
        ).rows[0].name,
        customer.name,
      );
    },
  );
  await t.test(
    "independent HTTP sessions conflict instead of overwriting; history and confirmations stay coherent",
    async () => {
      const payload = { ...requestPayload(rfq), version: rfq.version };
      const results = await Promise.all([
        a.call(`operations/requests/${rfq.id}`, "PUT", {
          ...payload,
          subject: "writer A",
        }),
        b.call(`operations/requests/${rfq.id}`, "PUT", {
          ...payload,
          subject: "writer B",
        }),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      rfq = results.find((r) => r.status === 200)!.data;
      let saved = await a.call(`operations/requests/${rfq.id}`, "PUT", {
        ...requestPayload(rfq),
        version: rfq.version,
        confirmations: {
          originLocode: true,
          destinationLocode: true,
          equipment: true,
          quantity: true,
        },
      });
      assert.equal(saved.status, 200);
      assert.equal(saved.data.confirmations.quantity, true);
      rfq = saved.data;
      saved = await a.call(`operations/requests/${rfq.id}`, "PUT", {
        ...requestPayload(rfq),
        version: rfq.version,
        extracted: { ...rfq.extracted, quantity: "3" },
      });
      assert.equal(saved.data.confirmations.quantity, false);
      rfq = saved.data;
      const history = (await b.call(`operations/requests/${rfq.id}/history`))
        .data;
      assert.equal(history.length, rfq.version);
      assert.equal(history[0].actor, "staff@gfl.test");
      assert.equal(
        history.at(-1).snapshot.original_text,
        "2x40HC Hai Phong to Hamburg",
      );
      // Real separate database clients validate the same CAS behavior independently of JS request order.
      const c1 = await pool.connect(),
        c2 = await pool.connect();
      try {
        await c1.query("BEGIN");
        await c1.query(
          "UPDATE gfl_customers SET version=version+1 WHERE id=$1 AND version=$2",
          [customer.id, customer.version],
        );
        const pending = c2.query(
          "UPDATE gfl_customers SET version=version+1 WHERE id=$1 AND version=$2",
          [customer.id, customer.version],
        );
        await c1.query("COMMIT");
        assert.equal((await pending).rowCount, 0);
      } finally {
        c1.release();
        c2.release();
      }
    },
  );
  await t.test(
    "application restart preserves database records and sessions; TEST searches remain MOCK",
    async () => {
      await stop();
      await start();
      const rows = await a.call("operations/requests");
      assert.equal(rows.status, 200);
      assert.ok(rows.data.some((r: any) => r.id === rfq.id));
      const search = await a.call("carriers/search", "POST", {filters:buildInitialPlannerSearchFilters("MOCK")});
      assert.equal(search.status, 200);
      assert.ok(search.data.schedules.length);
      assert.ok(search.data.offers.length);
      assert.ok(search.data.offers.every((o: any) => o.sourceMode === "MOCK"));
      const health = await a.call("health");
      assert.equal(health.data.carriers.HLCU.mode, "MOCK");
    },
  );
  await t.test(
    "logout, expiry, session revocation and account disablement reject subsequent requests",
    async () => {
      assert.equal((await a.call("auth/logout", "POST")).status, 204);
      assert.equal((await a.call("operations/requests")).status, 401);
      await pool.query(
        "UPDATE gfl_sessions SET expire=now()-interval '1 second'",
      );
      assert.equal((await b.call("operations/requests")).status, 401);
      await login(a);
      await pool.query("DELETE FROM gfl_sessions WHERE sess->>'userId'=$1", [
        userId,
      ]);
      assert.equal((await a.call("operations/requests")).status, 401);
      await login(a);
      await pool.query("UPDATE gfl_users SET active=false WHERE id=$1", [
        userId,
      ]);
      assert.equal((await a.call("operations/requests")).status, 401);
      assert.equal(
        (
          await a.call("auth/login", "POST", {
            email: "staff@gfl.test",
            password,
          })
        ).status,
        401,
      );
      await pool.query("UPDATE gfl_users SET active=true WHERE id=$1", [
        userId,
      ]);
    },
  );
  await t.test(
    "explicit TEST reset preserves LIVE records and users; seed/production/LIVE guards fail closed",
    async () => {
      await assert.rejects(resetTestData(pool));
      process.env.GFL_ALLOW_TEST_RESET = "true";
      await resetTestData(pool);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_customers WHERE data_kind='LIVE'",
          )
        ).rows[0].count,
        "1",
      );
      assert.equal(
        (await pool.query("SELECT count(*) FROM gfl_users")).rows[0].count,
        "1",
      );
      await seedTestData(pool);
      process.env.NODE_ENV = "production";
      await assert.rejects(seedTestData(pool));
      await assert.rejects(resetTestData(pool));
      process.env.NODE_ENV = "test";
      process.env.GFL_DATA_MODE = "LIVE";
      await assert.rejects(seedTestData(pool));
      process.env.GFL_DATA_MODE = "TEST";
      process.env.HAPAG_LLOYD_PRICES_MODE = "LIVE";
      const { createApplication } = await import("../backend/server.ts");
      await assert.rejects(createApplication(), /LIVE carriers require/);
      process.env.HAPAG_LLOYD_PRICES_MODE = "MOCK";
    },
  );
  await t.test(
    "configured session lifetime expires without manual DB changes",
    async () => {
      await stop();
      process.env.SESSION_TTL_SECONDS = "1";
      await start();
      const expiring = client();
      await login(expiring);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.equal((await expiring.call("operations/requests")).status, 401);
      delete process.env.SESSION_TTL_SECONDS;
    },
  );
  await t.test(
    "production serves the build with secure cookies and never implicitly seeds",
    async () => {
      await stop();
      const before = (await pool.query("SELECT count(*) FROM gfl_rfqs")).rows[0]
        .count;
      process.env.NODE_ENV = "production";
      process.env.APP_ORIGIN = "https://gfl.test";
      process.env.TRUST_PROXY = "1";
      await start();
      assert.match(await fetch(base).then((r) => r.text()), /GFL Intelligence/);
      const secure = client();
      const session = await secure.call("auth/session", "GET", undefined, {
        "X-Forwarded-Proto": "https",
      });
      assert.match(session.headers.get("set-cookie")!, /__Host-gfl.sid=/);
      assert.match(session.headers.get("set-cookie")!, /Secure/);
      assert.equal(
        (await pool.query("SELECT count(*) FROM gfl_rfqs")).rows[0].count,
        before,
      );
      assert.equal(
        (
          await secure.call(
            "auth/login",
            "POST",
            { email: "staff@gfl.test", password },
            { "X-Forwarded-Proto": "https" },
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await secure.call("operations/requests", "GET", undefined, {
            "X-Forwarded-Proto": "https",
          })
        ).status,
        200,
      );
    },
  );
  await t.test("retired public DEMO fails closed instead of bypassing authentication", async()=>{
    await stop();
    process.env.GFL_APP_MODE='demo';
    const {createApplication}=await import('../backend/server.ts');
    await assert.rejects(createApplication(),/GFL_APP_MODE/);
    process.env.GFL_APP_MODE='operational';
    await start();
    assert.equal((await client().call('operations/requests')).status,401);
  });
});
