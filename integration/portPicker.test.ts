/**
 * regression case — UN/LOCODE outside the demo directory, over real PostgreSQL + HTTP:
 * RFQ save → confirm → reload keeps the actual code; malformed codes and confirmed
 * self-routes are rejected; Planner search serializes the code and an unsupported
 * MOCK route is reported as "no schedules", never as invented schedules or offers;
 * shipments accept the same rule.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";
import { PORT_MAP } from "../shared/oceanDomain.ts";

const UNVERIFIED = "EGPSD";

test("PortPicker: unverified UN/LOCODE end-to-end over PostgreSQL + HTTP", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith("_test"));
  assert.equal(PORT_MAP[UNVERIFIED], undefined);
  Object.assign(process.env, {
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3102",
    NODE_ENV: "test",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await migrate(pool);
  const password = "portpicker-test-password-only";
  await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [
    randomUUID(),
    "ports@gfl.test",
    await bcrypt.hash(password, 4),
  ]);
  const { createApplication } = await import("../backend/server.ts");
  const application = await createApplication();
  const server: Server = createServer(application.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await application.close();
    await pool.end();
  });
  let cookie = "",
    token = "";
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${base}/api/${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Origin: process.env.APP_ORIGIN!,
        Cookie: cookie,
        "X-CSRF-Token": token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    const data = response.status === 204 ? null : await response.json();
    if (data?.csrfToken) token = data.csrfToken;
    return { status: response.status, data };
  };
  await call("auth/session");
  assert.equal((await call("reference/locations?q=VNXQA")).status, 401);
  assert.equal((await call("auth/login", "POST", { email: "ports@gfl.test", password })).status, 200);
  const customer = (await call("operations/customers", "POST", { name: "PortPicker TEST customer" })).data;

  const extracted = {
    customerName: "",
    originRaw: "Hải Phòng",
    originLocode: "VNHPH",
    destinationRaw: UNVERIFIED,
    destinationLocode: " egpsd ",
    equipment: "40HC",
    quantity: "2",
    commodity: "Garments",
    cargoReadyDate: "2026-12-01",
    etdFrom: "2026-12-01",
    etdTo: "",
    latestEta: "",
    maxTransshipments: "1",
    priority: "SHORTEST_TRANSIT",
    serviceMode: "CY/CY",
  };
  const draft = {
    customerId: customer.id,
    subject: "RFQ to an unverified port",
    emailBody: "2x40HC Hai Phong to Port Said (EGPSD)",
    status: "SAVED",
    extracted,
    confirmations: {},
  };
  let rfq: any;

  await t.test(
    "authenticated customs reference search is bounded and never changes route authority",
    async () => {
      for (const path of [
        "reference/locations",
        "reference/locations?q=v",
        "reference/locations?q=" + "x".repeat(65),
        "reference/locations?q[]=VNXQA",
        "reference/locations?q=VN&limit=99999",
      ])
        assert.equal((await call(path)).status, 400, path);
      const list = await call("reference/locations?q=VN");
      assert.equal(list.status, 200);
      assert.equal(list.data.source, "GFL_CUSTOMS_REFERENCE");
      assert.equal(list.data.items.length, 20);
      assert.equal(list.data.hasMore, true);
      assert.ok(Buffer.byteLength(JSON.stringify(list.data)) < 4096);
      const name = await call("reference/locations?q=" + encodeURIComponent("cảng mô phỏng"));
      assert.ok(
        name.data.items.some(
          (r: any) => r.code === "VNXQA" && r.displayName === "Cảng Mô Phỏng",
        ),
      );
      const six = await call("reference/locations?q=vnxqcl");
      assert.deepEqual(
        six.data.items.find((r: any) => r.code === "VNXQCl"),
        { code: "VNXQCl", displayName: "Bến Mẫu Nam" },
      );
      assert.equal(Number((await pool.query("SELECT count(*) FROM gfl_searches")).rows[0].count), 0);
      assert.equal(
        Number((await pool.query("SELECT count(*) FROM gfl_quota_calls")).rows[0].count),
        0,
      );
    },
  );

  await t.test("malformed codes are rejected before persistence", async () => {
    for (const bad of ["HCM", "VN1PH", "<b>x", "EGPSDX", "VNXQDL", "VNXQBL", "VNXQCl"]) {
      const r = await call("operations/requests", "POST", {
        ...draft,
        extracted: { ...extracted, destinationLocode: bad },
      });
      assert.equal(r.status, 400, bad);
    }
    assert.equal(
      Number((await pool.query("SELECT count(*) FROM gfl_rfqs")).rows[0].count),
      0,
    );
  });

  await t.test("save (normalized) → confirm → reload keeps the actual code", async () => {
    const created = await call("operations/requests", "POST", draft);
    assert.equal(created.status, 201);
    rfq = created.data;
    assert.equal(rfq.extracted.destinationLocode, UNVERIFIED);
    const confirmed = await call(`operations/requests/${rfq.id}`, "PUT", {
      ...draft,
      extracted: rfq.extracted,
      version: rfq.version,
      confirmations: { originLocode: true, destinationLocode: true },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
    rfq = confirmed.data;
    assert.equal(rfq.confirmations.destinationLocode, true);
    const reloaded = (await call("operations/requests")).data.find((r: any) => r.id === rfq.id);
    assert.equal(reloaded.extracted.destinationLocode, UNVERIFIED);
    assert.equal(reloaded.extracted.destinationRaw, UNVERIFIED, "no invented port name");
    assert.equal(reloaded.confirmations.destinationLocode, true);
    const stored = (
      await pool.query("SELECT extracted->>'destinationLocode' code FROM gfl_rfqs WHERE id=$1", [rfq.id])
    ).rows[0].code;
    assert.equal(stored, UNVERIFIED);
  });

  await t.test("a confirmed self-route is rejected; the stored RFQ is unchanged", async () => {
    const r = await call(`operations/requests/${rfq.id}`, "PUT", {
      ...draft,
      extracted: { ...rfq.extracted, destinationLocode: "VNHPH" },
      version: rfq.version,
      confirmations: { originLocode: true },
    });
    assert.equal(r.status, 422);
    const stored = (
      await pool.query("SELECT extracted->>'destinationLocode' code FROM gfl_rfqs WHERE id=$1", [rfq.id])
    ).rows[0].code;
    assert.equal(stored, UNVERIFIED);
  });

  await t.test("Planner search sends the code; MOCK has no data → EMPTY, nothing invented", async () => {
    const filters = {
      ...buildInitialPlannerSearchFilters("MOCK"),
      polCode: "VNHPH",
      podCode: UNVERIFIED,
      equipmentType: "40HC" as const,
      containerQuantity: 2,
    };
    const r = await call("carriers/schedules/search", "POST", {
      filters,
      rfqId: rfq.id,
      rfqVersion: rfq.version,
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.schedules, []);
    const hl = r.data.carrierDiagnostics.find((d: any) => d.carrierCode === "HLCU");
    assert.ok(hl, "Hapag-Lloyd diagnostics present");
    assert.notEqual(hl.status, "SUCCESS");
    assert.notEqual(hl.sourceMode, "LIVE", "no LIVE call in MOCK mode");
    // The persisted search evidence carries the actual code bound to the RFQ version.
    const search = (
      await pool.query(
        "SELECT filters->>'podCode' pod, rfq_snapshot->'extracted'->>'destinationLocode' rfq_pod FROM gfl_searches WHERE id=$1",
        [r.data.provenanceId],
      )
    ).rows[0];
    assert.deepEqual(search, { pod: UNVERIFIED, rfq_pod: UNVERIFIED });
    const rates = await call("carriers/rates/search", "POST", { filters });
    if (rates.status === 200) assert.deepEqual(rates.data.offers ?? [], []);
  });

  await t.test(
    "digit-bearing unverified route is normalized in search evidence and accepted by Copilot",
    async () => {
      const filters = {
        ...buildInitialPlannerSearchFilters("MOCK"),
        polCode: "us ny2",
        podCode: "eg psd",
        containerQuantity: 2,
      };
      const search = await call("carriers/search", "POST", { filters, livePolicy: "CACHE_ONLY" });
      assert.equal(search.status, 200);
      const row = (
        await pool.query("SELECT filters FROM gfl_searches WHERE id=$1", [search.data.provenanceId])
      ).rows[0];
      assert.equal(row.filters.polCode, "USNY2");
      assert.equal(row.filters.podCode, "EGPSD");
      const answer = await call("copilot/chat", "POST", {
        query: "Tóm tắt tuyến đã tìm",
        operationalContext: { searchId: search.data.provenanceId },
        plannerPriority: "BEST_BALANCE",
        plannerSelection: { polCode: "us ny2", podCode: "eg psd" },
      });
      assert.equal(answer.status, 200, JSON.stringify(answer.data));
      assert.equal(answer.data.grounding.operationalReferences.searchId, search.data.provenanceId);
      for (const polCode of ["USNY1", "USNY22", "<bad>"]) {
        const invalid = await call("copilot/chat", "POST", {
          query: "Tóm tắt tuyến",
          operationalContext: { searchId: search.data.provenanceId },
          plannerSelection: { polCode },
        });
        assert.equal(invalid.status, 200);
        assert.equal(invalid.data.grounding.operationalReferences.searchId, search.data.provenanceId);
      }
    },
  );

  await t.test("shipments accept the same rule and reject a self-route", async () => {
    const ok = await call("operations/shipments", "POST", {
      customerId: customer.id,
      reference: "PP-1",
      polCode: "VNHPH",
      podCode: UNVERIFIED.toLowerCase(),
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.podCode ?? ok.data.pod_code, UNVERIFIED);
    for (const body of [
      { polCode: "VNHPH", podCode: "VNHPH" },
      { polCode: "VNHPH", podCode: "VN1PH" },
    ]) {
      const r = await call("operations/shipments", "POST", {
        customerId: customer.id,
        reference: `PP-${body.podCode}`,
        ...body,
      });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  });

  await t.test("monitoring create/update use the same rule (unverified accepted, self-route rejected)", async () => {
    const ok = await call("operations/monitoring", "POST", {
      baseline: { carrierCode: "HLCU", vesselName: "", polCode: "vnhph", podCode: UNVERIFIED },
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.baseline.polCode, "VNHPH");
    assert.equal(ok.data.baseline.podCode, UNVERIFIED);
    for (const body of [
      { baseline: { carrierCode: "HLCU", vesselName: "", polCode: "VNHPH", podCode: "vnhph" } },
      { baseline: { carrierCode: "HLCU", vesselName: "", polCode: "VNHPH", podCode: "VN1PH" } },
      { targetKind: "ROUTE_REQUIREMENT", criteria: { polCode: UNVERIFIED, podCode: UNVERIFIED } },
    ])
      assert.equal((await call("operations/monitoring", "POST", body)).status, 400, JSON.stringify(body));
    const update = await call(`operations/monitoring/${ok.data.id}`, "PUT", {
      version: ok.data.version,
      state: "ACTIVE",
      baseline: { carrierCode: "HLCU", vesselName: "", polCode: UNVERIFIED, podCode: UNVERIFIED },
    });
    assert.equal(update.status, 400);
  });
});
