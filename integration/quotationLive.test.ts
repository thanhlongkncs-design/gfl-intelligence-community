/**
 * Hapag-Lloyd quotation creation over real PostgreSQL + HTTP with a loopback carrier stub
 * (synthetic credentials; no Hapag-Lloyd host is ever contacted). Covers the staff-session +
 * CSRF boundary, the two-step confirmation, Spot refusal, duplicate and uncertain-outcome
 * protection, durable acknowledgement and the local quota gap.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import bcrypt from "bcryptjs";
import os from "node:os";
import path from "node:path";
import { openDatabase, migrate } from "../backend/db.ts";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";
import { b2PointToPoint, b2PricesResponse } from "../tests/fixtures/b2Live.ts";

const DAY = 86_400_000;
const departure = new Date(Date.parse(`${new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10)}T20:00:00Z`));
const ACCOUNT = "contact-18@example.test";
const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw));
  });

type Scenario = "created" | "business409" | "drop" | "http503" | "auth403";

test("LIVE quotation creation: staff session + one-time review confirmation, warnings and uncertain outcomes", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith("_test"));
  const posted: any[] = [];
  let pricesCalls = 0;
  let scenario: Scenario = "created";
  // A pinned suffix makes a later search return the SAME carrier reference with different content.
  let pinnedRef: string | undefined;
  let offerHours = 48;
  const carrier = createServer(async (req, res) => {
    assert.equal(req.headers["x-ibm-client-id"], "SYNTHETIC-CLIENT");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && req.url?.endsWith("/prices")) {
      pricesCalls += 1;
      const response = b2PricesResponse(JSON.parse(await readBody(req)), departure, offerHours);
      // Distinct carrier references per search so each scenario owns its offer.
      for (const offer of response.offers as any[])
        offer.carrierOfferRequestReference = `${offer.carrierOfferRequestReference}-${pinnedRef ?? pricesCalls}`;
      return send(200, response);
    }
    if (req.method === "POST" && req.url?.endsWith("/quotations")) {
      posted.push(JSON.parse(await readBody(req)));
      if (scenario === "drop") return req.socket.destroy();
      if (scenario === "http503") return send(503, { status: 503, title: "Synthetic outage" });
      if (scenario === "auth403") return send(403, { status: 403, title: "Synthetic Quotation entitlement refusal" });
      if (scenario === "business409")
        return send(409, { status: 409, title: "Business error", detail: `Synthetic refusal under ${ACCOUNT.toUpperCase()}`, globalTransactionId: ACCOUNT });
      // The real API answers 200 (spec: 201) with only quotationNumber/validFrom/validTo.
      return send(200, {
        quotationNumber: `QSYN${String(posted.length).padStart(4, "0")}`,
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
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "LIVE",
    NODE_ENV: "test",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3109",
    HAPAG_LLOYD_INTEGRATION_MODE: "LIVE",
    HAPAG_LLOYD_PRICES_MODE: "LIVE",
    HAPAG_LLOYD_SCHEDULES_MODE: "LIVE",
    HAPAG_LLOYD_CLIENT_ID: "SYNTHETIC-CLIENT",
    HAPAG_LLOYD_CLIENT_SECRET: "SYNTHETIC-SECRET",
    HAPAG_LLOYD_CUSTOMER_IDENTIFIER: ACCOUNT,
    HAPAG_LLOYD_PRICES_BASE_URL: stub,
    HAPAG_LLOYD_SCHEDULES_BASE_URL: stub,
    // Synthetic runtime authorization; operator consent is independently persisted through Settings.
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "true",
    GFL_CARRIER_ADMIN_EMAILS: "quotation@gfl.test",
    GFL_DATA_DIR: path.join(os.tmpdir(), `gfl-quotation-live-${randomUUID()}`),
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  delete process.env.HAPAG_LLOYD_QUOTATION_AUTH_TOKEN;
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [
    randomUUID(),
    "quotation@gfl.test",
    await bcrypt.hash("quotation-test-password-only", 12),
  ]);
  await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)", [
    randomUUID(),
    "colleague@gfl.test",
    await bcrypt.hash("quotation-test-password-only", 12),
  ]);
  const { createApplication } = await import("../backend/server.ts");
  const app = await createApplication();
  const server = createServer(app.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
    await pool.end();
    await new Promise<void>((r) => carrier.close(() => r()));
  });
  const client = (options: { login?: boolean; csrf?: boolean } = {}, apiBase = base) => {
    let cookie = "",
      csrf = "";
    const call = async (route: string, method = "GET", body?: unknown) => {
      const r = await fetch(`${apiBase}/api/${route}`, {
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
      async login(email = "quotation@gfl.test") {
        await call("auth/session");
        const r = await call("auth/login", "POST", { email, password: "quotation-test-password-only" });
        assert.equal(r.status, 200);
        return call;
      },
    };
  };
  const staff = await client().login();
  /** Test-only stand-in for the authorized 60 s gap between Prices calls. */
  const elapseGap = () => pool.query("DELETE FROM gfl_quota_calls");
  let search = 0;
  /** A fresh explicit LIVE search: one new Quick Quotes offer and one Spot offer. */
  const freshOffers = async () => {
    await elapseGap();
    const filters = {
      ...buildInitialPlannerSearchFilters("LIVE"),
      polCode: "VNHPH",
      podCode: "DEHAM",
      etdFrom: departure.toISOString().slice(0, 10),
      containerQuantity: 1,
      cargoGrossWeightKg: 10_000 + 100 * ++search,
      carrierFilter: "HLCU" as const,
    };
    const r = await staff("carriers/search", "POST", { filters, livePolicy: "REFRESH" });
    assert.equal(r.status, 200);
    const quick = r.data.offers.find((o: any) => o.productType === "QUICK_QUOTES");
    const spot = r.data.offers.find((o: any) => o.productType === "QUICK_QUOTES_SPOT");
    assert.ok(quick && spot, "search returned a Quick Quotes and a Spot offer");
    return { quick, spot, ref: quick.carrierOfferRequestReference as string, searchId: r.data.provenanceId, schedules: r.data.schedules };
  };
  const attempts = async (ref: string) =>
    (await pool.query("SELECT status,quotation_number,error_code FROM gfl_quotation_attempts WHERE offer_key=$1 ORDER BY created_at", [ref])).rows;

  await t.test("carrier settings: default OFF, admin/CSRF, local status, shared persistence and stale versions", async () => {
    const initial = await staff("carriers/status");
    const settings = initial.data.hapagLloyd.settings;
    assert.equal(settings.quotation.storedEnabled, false);
    assert.equal(initial.data.hapagLloyd.liveQuotationsEnabled, false);
    assert.equal(settings.quotation.effectiveEnabled, false);
    assert.equal(settings.quotation.entitlement, "UNVERIFIED");
    assert.equal(settings.quotation.canManage, true);
    assert.equal(settings.quotation.version, 0);
    assert.equal(settings.products.find((product: any) => product.id === "PRICES").state, "UNVERIFIED");
    assert.equal(initial.text.includes("SYNTHETIC-SECRET"), false);
    assert.equal(initial.text.includes("SYNTHETIC-CLIENT"), false);
    assert.equal((await client().call("carriers/status")).status, 401);
    assert.equal((await client().call("carriers/HLCU/settings", "PATCH", { enabled: true, version: 0 })).status, 401);
    const colleague = await client().login("colleague@gfl.test");
    assert.equal((await colleague("carriers/status")).data.hapagLloyd.settings.quotation.canManage, false);
    assert.equal((await colleague("carriers/HLCU/settings", "PATCH", { enabled: true, version: 0 })).status, 403);
    const csrfOptions = { csrf: true };
    const badCsrf = await client(csrfOptions).login();
    csrfOptions.csrf = false;
    assert.equal((await badCsrf("carriers/HLCU/settings", "PATCH", { enabled: true, version: 0 })).status, 403);
    assert.equal((await staff("carriers/HLCU/settings", "PATCH", { enabled: true, version: 0, mode: "LIVE" })).status, 400);
    const enabled = await staff("carriers/HLCU/settings", "PATCH", { enabled: true, version: 0 });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.data.quotation.effectiveEnabled, true);
    assert.equal(enabled.data.quotation.version, 1);
    for (let i = 0; i < 2; i++) {
      const status = (await staff("carriers/status")).data.hapagLloyd;
      assert.equal(status.liveQuotationsEnabled, status.settings.quotation.effectiveEnabled);
      assert.equal(status.liveQuotationsEnabled, true, "environment resync cannot overwrite persisted consent");
    }
    assert.equal((await staff("carriers/HLCU/settings", "PATCH", { enabled: false, version: 0 })).status, 409);
    // Another application/connection reads the same persisted choice after restart.
    const restarted = await createApplication();
    const restartedServer = createServer(restarted.app);
    await new Promise<void>(r => restartedServer.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(restartedServer.address() as { port: number }).port}`;
      const restored = await client({}, url).login();
      assert.equal((await restored("carriers/status")).data.hapagLloyd.liveQuotationsEnabled, true);
      // Current shared state also wins in an already running process.
      assert.equal((await restored("carriers/HLCU/settings", "PATCH", { enabled: false, version: 1 })).status, 200);
      assert.equal((await staff("carriers/status")).data.hapagLloyd.liveQuotationsEnabled, false);
    } finally {
      await new Promise<void>(r => restartedServer.close(() => r()));
      await restarted.close();
    }
    process.env.HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS = "false";
    const locked = await staff("carriers/HLCU/settings", "PATCH", { enabled: true, version: 2 });
    assert.equal(locked.status, 409);
    assert.equal((await staff("carriers/HLCU/settings", "PATCH", { enabled: false, version: 2 })).status, 200);
    process.env.HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS = "true";
    assert.equal((await staff("carriers/HLCU/settings", "PATCH", { enabled: true, version: 3 })).status, 200);
    const { saveCarrierSetting } = await import("../backend/carrierSettings.ts");
    const actor = (await pool.query("SELECT id,email FROM gfl_users WHERE email='quotation@gfl.test'")).rows[0];
    await assert.rejects(saveCarrierSetting(pool, actor, "TEST", { enabled: true, version: 0 }), { status: 409 });
    await assert.rejects(pool.query("INSERT INTO gfl_carrier_settings(carrier_code,data_kind,live_quotations_enabled,version,updated_by) VALUES('HLCU','TEST',true,1,$1)", [actor.id]), /check constraint/);
    assert.equal(pricesCalls, 0, "settings never contacts Prices or a probe");
    assert.equal(posted.length, 0, "toggles never create a quotation");
    assert.equal((await pool.query("SELECT count(*) FROM gfl_quotation_attempts")).rows[0].count, "0");
    assert.equal((await pool.query("SELECT email FROM gfl_users u JOIN gfl_carrier_settings s ON s.updated_by=u.id")).rows[0].email, "quotation@gfl.test");
  });

  await t.test("authenticated staff session and CSRF protect both steps; nothing reaches the carrier", async () => {
    const { quick } = await freshOffers();
    const anonymous = client();
    assert.equal((await anonymous.call("carriers/quotations/prepare", "POST", { offerId: quick.id })).status, 401);
    const badCsrf = await client({ csrf: false }).login().catch(() => undefined);
    // Logging in itself needs a valid CSRF token, so the wrong-token client cannot even start a session.
    assert.equal(badCsrf, undefined);
    // A real session whose write carries a wrong CSRF token is refused.
    const session = client();
    const call = await session.login();
    const forged = await fetch(`${base}/api/carriers/quotations/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: process.env.APP_ORIGIN!, "X-CSRF-Token": "forged" },
      body: JSON.stringify({ offerId: quick.id }),
    });
    assert.ok([401, 403].includes(forged.status));
    assert.equal((await call("carriers/quotations/confirm", "POST", { confirmationId: randomUUID() })).status, 404);
    assert.equal(posted.length, 0);
  });

  await t.test("prepare shows the exact review without contacting the carrier; no token or secret is involved", async () => {
    const { quick } = await freshOffers();
    const r = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id, receivingEmail: "fixture-contact-10@example.test" });
    assert.equal(r.status, 200);
    const preview = r.data.items[0];
    assert.equal(preview.productType, "QUICK_QUOTES");
    assert.equal(preview.customerIdentifier, ACCOUNT);
    assert.equal(preview.receivingEmail, "fixture-contact-10@example.test");
    assert.equal(preview.offerId, quick.carrierOfferRequestReference);
    assert.match(r.data.confirmation.id, /^[0-9a-f-]{36}$/);
    assert.ok(!r.text.includes("SYNTHETIC-SECRET") && !r.text.toLowerCase().includes("token\":\"s"));
    assert.equal(posted.length, 0, "review alone never sends");
    // Browser-supplied identity / product / extra fields are rejected outright.
    for (const extra of [{ customerIdentifier: "fixture-contact-13@example.test" }, { productType: "QUICK_QUOTES" }, { userConfirmed: true }])
      assert.equal((await staff("carriers/quotations/prepare", "POST", { offerId: quick.id, ...extra })).status, 400);
    assert.equal((await staff("carriers/quotations/prepare", "POST", { offerId: quick.id, receivingEmail: "nope" })).status, 422);
    assert.equal(
      (await staff("carriers/quotations/prepare", "POST", { offerId: quick.id, selectedValueAddedServices: [{ vasId: "NOT-IN-OFFER", requestedEquipmentSizeType: "45GP" }] })).status,
      422,
    );
    // The abandoned review is inert: it never created a carrier quotation.
    assert.equal(posted.length, 0);
    assert.deepEqual((await attempts(quick.carrierOfferRequestReference)).map((a) => a.status), ["PREPARED"]);
  });

  await t.test("Quick Quotes Spot can never be converted, whatever the browser claims", async () => {
    const { spot } = await freshOffers();
    for (const offerId of [spot.id, spot.carrierOfferRequestReference]) {
      const r = await staff("carriers/quotations/prepare", "POST", { offerId });
      assert.equal(r.status, 422);
      assert.equal(r.data.error.code, "QUOTATION_NOT_SUPPORTED_FOR_SPOT");
    }
    assert.equal(posted.length, 0);
    assert.equal((await attempts(spot.carrierOfferRequestReference)).length, 0);
  });

  await t.test("LIVE creation is refused unless the environment explicitly enables it", async () => {
    const { quick } = await freshOffers();
    process.env.HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS = "false";
    try {
      const r = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
      assert.equal(r.status, 403);
      assert.equal(r.data.error.code, "LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT");
      const status = await staff("carriers/status");
      assert.equal(status.data.hapagLloyd.liveQuotationsEnabled, false);
    } finally {
      process.env.HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS = "true";
    }
    assert.equal(posted.length, 0);
  });

  await t.test("operator OFF invalidates a prepared review without a carrier call", async () => {
    const { quick } = await freshOffers();
    const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    assert.equal(prepared.status, 200);
    const settings = (await staff("carriers/status")).data.hapagLloyd.settings;
    assert.equal(settings.quotation.entitlement, "UNVERIFIED", "Prices success is not Quotation entitlement");
    const disabled = await staff("carriers/HLCU/settings", "PATCH", { enabled: false, version: settings.quotation.version });
    assert.equal(disabled.status, 200);
    const refused = await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id });
    assert.equal(refused.status, 403);
    assert.equal(refused.data.error.code, "LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT");
    assert.equal(posted.length, 0);
    assert.equal((await attempts(quick.carrierOfferRequestReference))[0].status, "REJECTED");
    assert.equal((await staff("carriers/HLCU/settings", "PATCH", { enabled: true, version: disabled.data.quotation.version })).status, 200);
  });

  await t.test("a confirmed review creates one quotation per confirmation, stores the acknowledgement and warns on repeats", async () => {
    scenario = "created";
    const { quick, ref, searchId, schedules } = await freshOffers();
    const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id, receivingEmail: "fixture-contact-10@example.test" });
    const id = prepared.data.confirmation.id;
    await elapseGap();
    const before = posted.length;
    // Double click / two tabs: only one send.
    const [x, y] = await Promise.all([
      staff("carriers/quotations/confirm", "POST", { confirmationId: id }),
      staff("carriers/quotations/confirm", "POST", { confirmationId: id }),
    ]);
    assert.deepEqual([x.status, y.status].sort(), [201, 409]);
    assert.equal(posted.length, before + 1);
    assert.deepEqual(posted.at(-1), { offerId: ref, customerIdentifier: ACCOUNT, receivingEmail: "fixture-contact-10@example.test" });
    const ok = x.status === 201 ? x : y;
    const quotation = ok.data.items[0];
    assert.match(quotation.quotationNumber, /^QSYN/);
    assert.equal(quotation.sourceMode, "LIVE");
    assert.equal(ok.data.attempt.status, "CREATED");
    const [row] = await attempts(ref);
    assert.equal(row.status, "CREATED");
    assert.equal(row.quotation_number, quotation.quotationNumber);
    const evidence = (await pool.query("SELECT payload FROM gfl_carrier_quotations WHERE data_kind='LIVE' AND payload->>'quotationNumber'=$1", [quotation.quotationNumber])).rows;
    assert.equal(evidence.length, 1, "acknowledgement stored as immutable evidence");
    // Durable, read-only history: restore after restart, enforce data-kind scope and omit technical identity.
    assert.equal((await client().call('carriers/quotations')).status, 401);
    const saved = await staff(`carriers/quotations?offerId=${encodeURIComponent(ref)}&mode=LIVE`);
    assert.equal(saved.status, 200);
    assert.equal(saved.data.items.length, 1, 'abandoned PREPARED reviews are not business quotations');
    assert.equal(saved.data.items[0].quotation.quotationNumber, quotation.quotationNumber);
    assert.deepEqual(saved.data.items[0].preview.commercial, prepared.data.items[0].commercial);
    assert.equal(saved.data.items[0].preview.customerIdentifier, undefined);
    assert.equal(saved.data.items[0].quotation.customerIdentifier, undefined);
    assert.equal(saved.data.items[0].preview.offerFingerprint, undefined);
    const { savedCarrierQuotations } = await import('../backend/quotationAttempts.ts');
    assert.deepEqual(await savedCarrierQuotations(pool, 'TEST', { id }), { items: [], next: null });
    assert.deepEqual((await savedCarrierQuotations(pool, 'LIVE', { offerId: 'unrelated' })).items, []);
    assert.deepEqual((await savedCarrierQuotations(pool, 'LIVE', { quoteId: randomUUID() })).items, []);
    const customer = await staff('operations/customers', 'POST', { name: 'Snapshot customer' });
    assert.equal(customer.status, 201);
    const schedule = schedules.find((item: any) => item.offerId === quick.id || item.linkedRateOfferId === quick.id) || schedules.find((item: any) => !item.id.startsWith('PRICES:'));
    const customerQuote = await staff('operations/quotes', 'POST', { searchId, scheduleId: schedule.id, customerId: customer.data.id });
    assert.equal(customerQuote.status, 201, customerQuote.text);
    const linked = await staff(`carriers/quotations?quoteId=${customerQuote.data.id}`);
    assert.equal(linked.data.items[0].id, id, 'customer quotation uses its recorded offer, not a current search');
    const { resolveOperationalContext, operationalRefs } = await import('../backend/operationalCopilot.ts');
    assert.equal(operationalRefs.safeParse({ carrierQuotationId: id, customerId: customer.data.id }).success, false);
    const context = await resolveOperationalContext(pool, { carrierQuotationId: id }, 'stored-only');
    assert.match(context.factsVi.join(' '), new RegExp(quotation.quotationNumber));
    assert.deepEqual(context.navigation, [{ label: 'Xem Quotation hãng đã lưu', href: `#carrierQuotations=1&carrierQuotation=${id}` }]);
    await assert.rejects(resolveOperationalContext(pool, { carrierQuotationId: randomUUID() }, ''), { status: 404 });
    const restarted = await createApplication();
    const restoredServer = createServer(restarted.app);
    await new Promise<void>(r => restoredServer.listen(0, '127.0.0.1', r));
    try {
      const restored = await client({}, `http://127.0.0.1:${(restoredServer.address() as { port: number }).port}`).login();
      assert.equal((await restored(`carriers/quotations?id=${id}`)).data.items[0].quotation.quotationNumber, quotation.quotationNumber);
    } finally {
      await new Promise<void>(r => restoredServer.close(() => r()));
      await restarted.close();
    }
    assert.equal(posted.length, before + 1, 'reads, restart, links and AI context never resend a quotation');
    // Re-reviewing the same offer is allowed and warns about the earlier quotation.
    const again = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    assert.equal(again.status, 200);
    assert.equal(again.data.previousAttempts[0].status, "CREATED");
    assert.equal(again.data.previousAttempts[0].quotation.quotationNumber, quotation.quotationNumber);
    // A used review can never be replayed, but a deliberate second confirmation of a new review sends again.
    assert.equal((await staff("carriers/quotations/confirm", "POST", { confirmationId: id })).status, 409);
    assert.equal(posted.length, before + 1);
    await elapseGap();
    const repeat = await staff("carriers/quotations/confirm", "POST", { confirmationId: again.data.confirmation.id });
    assert.equal(repeat.status, 201);
    assert.notEqual(repeat.data.items[0].quotationNumber, quotation.quotationNumber);
    assert.equal(posted.length, before + 2);
    // Booking / customer e-mail endpoints were never involved: only Prices endpoints were called.
    assert.equal(pricesCalls, search);
  });

  await t.test("a carrier refusal is final for that review but allows a corrected retry", async () => {
    const { quick, ref } = await freshOffers();
    scenario = "business409";
    const first = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    await elapseGap();
    const before = posted.length;
    const refused = await staff("carriers/quotations/confirm", "POST", { confirmationId: first.data.confirmation.id });
    assert.equal(refused.status, 422);
    assert.equal(refused.data.error.category, "BUSINESS_RESTRICTION");
    assert.equal(posted.length, before + 1);
    assert.deepEqual((await attempts(ref)).map((a) => a.status), ["REJECTED"]);
    // Same confirmation cannot be replayed.
    assert.equal((await staff("carriers/quotations/confirm", "POST", { confirmationId: first.data.confirmation.id })).status, 409);
    assert.equal(posted.length, before + 1);
    scenario = "created";
    const second = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    assert.equal(second.status, 200);
    await elapseGap();
    assert.equal((await staff("carriers/quotations/confirm", "POST", { confirmationId: second.data.confirmation.id })).status, 201);
    assert.equal(posted.length, before + 2);
  });

  for (const outage of ["drop", "http503"] as const)
    await t.test(`an uncertain outcome (${outage}) is recorded and never retried automatically; a repeat only warns`, async () => {
      const { quick, ref } = await freshOffers();
      scenario = outage;
      const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
      await elapseGap();
      const before = posted.length;
      const r = await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id });
      assert.equal(r.status, 502);
      assert.equal(r.data.error.outcomeUnknown, true);
      assert.equal(r.data.attempt.status, "UNKNOWN");
      assert.equal(posted.length, before + 1, "exactly one dispatch, no automatic retry");
      assert.deepEqual((await attempts(ref)).map((a) => a.status), ["UNKNOWN"]);
      scenario = "created";
      const warned = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
      assert.equal(warned.status, 200);
      assert.equal(warned.data.previousAttempts[0].status, "UNKNOWN");
      assert.equal((await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id })).status, 409);
      assert.equal(posted.length, before + 1);
    });

  await t.test("a carrier acknowledgement that cannot be stored is kept on the ledger and treated as uncertain", async () => {
    scenario = "created";
    const { quick, ref } = await freshOffers();
    const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    await elapseGap();
    await pool.query("ALTER TABLE gfl_carrier_quotations RENAME TO gfl_carrier_quotations_offline");
    let r;
    try {
      r = await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id });
    } finally {
      await pool.query("ALTER TABLE gfl_carrier_quotations_offline RENAME TO gfl_carrier_quotations");
    }
    assert.equal(r.status, 502);
    assert.equal(r.data.error.outcomeUnknown, true);
    assert.deepEqual(r.data.items, []);
    const [row] = await attempts(ref);
    assert.equal(row.status, "UNKNOWN");
    assert.match(row.quotation_number, /^QSYN/, "carrier quotation number survives on the ledger");
    const warned = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    assert.equal(warned.status, 200);
    assert.equal(warned.data.previousAttempts[0].status, "UNKNOWN");
  });

  await t.test("the local carrier-protection gap refuses before sending; the review can be repeated", async () => {
    scenario = "created";
    const { quick, ref } = await freshOffers();
    const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    const before = posted.length;
    // No elapseGap: the search just consumed the Prices slot.
    const r = await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id });
    assert.equal(r.status, 429);
    assert.notEqual(r.data.error.outcomeUnknown, true);
    assert.equal(posted.length, before, "nothing left the process");
    assert.deepEqual((await attempts(ref)).map((a) => a.status), ["REJECTED"]);
  });

  await t.test("an offer that changes after review is refused before any carrier write; a fresh review then succeeds", async () => {
    scenario = "created";
    pinnedRef = "PINNED";
    try {
      const { quick, ref } = await freshOffers();
      const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
      assert.equal(prepared.status, 200);
      const reviewedValidTo = prepared.data.items[0].offerValidTo;
      // The carrier re-issues the same reference with different content (validity) in a new search.
      offerHours = 47;
      const again = await freshOffers();
      assert.equal(again.ref, ref, "same carrier reference, changed offer");
      await elapseGap();
      const before = posted.length;
      const stale = await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id });
      assert.equal(stale.status, 422);
      assert.equal(stale.data.error.code, "QUOTATION_REVIEW_STALE");
      assert.equal(posted.length, before, "zero carrier writes for a mismatched review");
      assert.ok(["REJECTED"].includes((await attempts(ref)).at(-1)!.status));
      // The new review shows the changed terms and can be confirmed.
      const fresh = await staff("carriers/quotations/prepare", "POST", { offerId: again.quick.id });
      assert.notEqual(fresh.data.items[0].offerValidTo, reviewedValidTo);
      await elapseGap();
      assert.equal((await staff("carriers/quotations/confirm", "POST", { confirmationId: fresh.data.confirmation.id })).status, 201);
      assert.equal(posted.length, before + 1);
    } finally {
      pinnedRef = undefined;
      offerHours = 48;
    }
  });

  await t.test("a confirmation expires and belongs to the staff member who reviewed it", async () => {
    const { quick, ref } = await freshOffers();
    const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    const other = await client().login("colleague@gfl.test");
    // Another staff member never sees (or consumes) this review.
    assert.equal((await other("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id })).status, 404);
    await pool.query("UPDATE gfl_quotation_attempts SET expires_at=clock_timestamp()-interval '1 second' WHERE offer_key=$1", [ref]);
    await elapseGap();
    const before = posted.length;
    assert.equal((await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id })).status, 409);
    assert.equal(posted.length, before);
  });
  await t.test("confirm re-reads runtime account configuration and refuses stale reviewed offers", async () => {
    scenario = "created";
    const { quick } = await freshOffers();
    const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    assert.equal(prepared.status, 200);
    const before = posted.length;
    await elapseGap();
    const current = (await staff("carriers/status")).data.hapagLloyd.settings.runtime;
    const runtimeBody = { schedulesMode: null, pricesMode: null, trackingMode: null };
    const changed = await staff("carriers/HLCU/runtime", "PUT", {
      ...runtimeBody, version: current.version, accountEmail: "changed-account@example.invalid",
    });
    assert.equal(changed.status, 200, changed.text);
    try {
      const refused = await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id });
      assert.equal(refused.status, 422);
      assert.equal(refused.data.error.code, "QUOTATION_UNVERIFIED_OFFER_ID");
      assert.equal(posted.length, before);
      const status = (await staff("carriers/status")).data.hapagLloyd.settings;
      assert.equal(status.account.identifier, "changed-account@example.invalid");
      assert.equal(status.quotation.entitlement, "UNVERIFIED");
      const colleague = await client().login("colleague@gfl.test");
      const staffStatus = (await colleague("carriers/status")).data.hapagLloyd.settings;
      assert.equal(staffStatus.account.configured, true);
      assert.equal(staffStatus.account.identifier, null);
      assert.equal(staffStatus.runtime.account.stored, null);
      assert.equal(staffStatus.runtime.account.effective, null);
    } finally {
      const restored = await staff("carriers/HLCU/runtime", "PUT", {
        ...runtimeBody, version: changed.data.runtime.version, accountEmail: null,
      });
      assert.equal(restored.status, 200, restored.text);
    }
  });

  await t.test("Quotation 403 marks its entitlement unavailable without invalidating verified Prices", async () => {
    const { quick } = await freshOffers();
    assert.equal((await staff("carriers/status")).data.hapagLloyd.settings.products.find((product: any) => product.id === "PRICES").state, "VERIFIED");
    const prepared = await staff("carriers/quotations/prepare", "POST", { offerId: quick.id });
    assert.equal(prepared.status, 200);
    await elapseGap();
    const before = posted.length;
    scenario = "auth403";
    try {
      const refused = await staff("carriers/quotations/confirm", "POST", { confirmationId: prepared.data.confirmation.id });
      assert.equal(refused.status, 403);
      const settings = (await staff("carriers/status")).data.hapagLloyd.settings;
      assert.equal(settings.quotation.entitlement, "UNAVAILABLE");
      assert.equal(settings.products.find((product: any) => product.id === "PRICES").state, "VERIFIED");
      assert.equal(posted.length, before + 1, "one refused loopback request, never an automatic retry");
    } finally { scenario = "created"; }
  });

  await t.test("non-admin quotation responses hide the carrier account while preserving the ledger and staff workflow", async () => {
    const colleague = await client().login("colleague@gfl.test");
    const { quick } = await freshOffers();
    const receivingEmail = "fixture-contact-10@example.test";
    const prepare = () => colleague("carriers/quotations/prepare", "POST", { offerId: quick.id, receivingEmail });
    const prepared = await prepare();
    assert.equal(prepared.status, 200);
    assert.equal(prepared.data.items[0].customerIdentifier, undefined);
    assert.equal(prepared.data.items[0].receivingEmail, receivingEmail);
    const id = prepared.data.confirmation.id;
    await elapseGap();
    const before = posted.length;
    const confirmed = await colleague("carriers/quotations/confirm", "POST", { confirmationId: id });
    assert.equal(confirmed.status, 201);
    assert.equal(confirmed.data.items[0].customerIdentifier, undefined);
    assert.equal(confirmed.data.items[0].receivingEmail, receivingEmail);
    assert.equal(posted.length, before + 1);
    assert.equal(posted.at(-1).customerIdentifier, ACCOUNT);
    const row = (await pool.query("SELECT preview, acknowledgement FROM gfl_quotation_attempts WHERE id=$1", [id])).rows[0];
    assert.equal(row.preview.customerIdentifier, ACCOUNT);
    assert.equal(row.acknowledgement.customerIdentifier, ACCOUNT);

    const warned = await prepare();
    assert.equal(warned.status, 200);
    assert.equal(warned.data.previousAttempts[0].quotation.quotationNumber, confirmed.data.items[0].quotationNumber);
    assert.equal(warned.data.previousAttempts[0].quotation.customerIdentifier, undefined);
    const history = await colleague(`carriers/quotations?id=${id}`);
    assert.equal(history.status, 200);
    assert.equal(history.data.items[0].quotation.receivingEmail, receivingEmail);
    for (const response of [prepared, confirmed, warned, history])
      assert.ok(!response.text.toLowerCase().includes(ACCOUNT), "staff response omits carrier account");

    await elapseGap();
    scenario = "business409";
    try {
      const refused = await colleague("carriers/quotations/confirm", "POST", { confirmationId: warned.data.confirmation.id });
      assert.equal(refused.status, 422);
      assert.equal(refused.data.error.code, "BUSINESS_HTTP_409");
      assert.match(refused.data.error.messageVi, /Synthetic refusal/);
      assert.ok(!refused.text.toLowerCase().includes(ACCOUNT), "carrier echoes cannot disclose the account");
    } finally { scenario = "created"; }
  });

});
