import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import { seedTestData, resetTestData } from "../backend/dbCommand.ts";
import { buildInitialPlannerSearchFilters } from '../tests/fixtures/core.ts';
import { quoteRateFor, buildShipmentOptions } from "../shared/shipmentOptions.ts";
import { calculateQuote, resolveSaved } from "../backend/quotations.ts";

test("B2 saved evidence and quotation lifecycle across real DB/HTTP boundaries", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith("_test"));
  Object.assign(process.env, {
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    NODE_ENV: "test",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3102",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  await migrate(pool);
  await seedTestData(pool);
  const actor = randomUUID();
  await pool.query(
    "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
    [actor, "b2@gfl.test", await bcrypt.hash("b2-test-password-only", 12)],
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
    anonymous = client();
  for (const c of [a, b]) {
    await c("auth/session");
    assert.equal(
      (
        await c("auth/login", "POST", {
          email: "b2@gfl.test",
          password: "b2-test-password-only",
        })
      ).status,
      200,
    );
  }
  let q: any, detail: any, run: any, rfq: any;
  await t.test("decimal precision and idempotent fixture seeding", async () => {
    assert.deepEqual(calculateQuote("0.10", "0.20", 3, "USD"), {
      baseUnit: "0.10",
      markup: "0.20",
      sellUnit: "0.30",
      quantity: 3,
      currency: "USD",
      total: "0.90",
    });
    assert.equal(calculateQuote("1.005", "0", 2, "EUR").total, "2.02");
    assert.throws(() => calculateQuote("1", "0.001", 1, "USD"));
    const before = (await pool.query("SELECT count(*) FROM gfl_quotes")).rows[0]
      .count;
    await seedTestData(pool);
    assert.equal(
      (await pool.query("SELECT count(*) FROM gfl_quotes")).rows[0].count,
      before,
    );
  });
  await t.test(
    "authenticated search captures exact RFQ revision and source; quote rejects tampering",
    async () => {
      assert.equal((await anonymous("operations/quotes")).status, 401);
      assert.equal((await a('carriers/search','POST',{rfqId:'invalid',rfqVersion:1})).status,400);
      rfq = (await a("operations/requests")).data.find((r: any) =>
        r.fixtureOrigin?.endsWith("REQ-2026-104"),
      );
      const response = await a("carriers/search", "POST", {
        filters: buildInitialPlannerSearchFilters("MOCK"),
        rfqId: rfq.id,
        rfqVersion: rfq.version,
      });
      assert.equal(response.status, 200);
      run = response.data;
      const search = (
        await pool.query("SELECT * FROM gfl_searches WHERE id=$1", [
          run.provenanceId,
        ])
      ).rows[0];
      assert.equal(search.rfq_version, rfq.version);
      assert.equal(search.rfq_snapshot.original_text, rfq.emailBody);
      assert.ok(search.offers.length);
      assert.equal(
        (
          await a("carriers/search", "POST", {
            filters: buildInitialPlannerSearchFilters("MOCK"),
            rfqId: rfq.id,
            rfqVersion: 999,
          })
        ).status,
        409,
      );
      const customer = (
        await a("operations/customers", "POST", {
          name: "Synthetic wrong quote customer",
        })
      ).data;
      const payload = {
        searchId: run.provenanceId,
        scheduleId: run.schedules[0].id,
        customerId: rfq.customerId,
      };
      assert.equal(
        (
          await a("operations/quotes", "POST", {
            ...payload,
            customerId: customer.id,
          })
        ).status,
        422,
      );
      assert.equal(
        (await a("operations/quotes", "POST", { ...payload, total: "1" }))
          .status,
        400,
      );
      assert.equal(
        (
          await a("operations/quotes", "POST", {
            ...payload,
            scheduleId: "fabricated",
          })
        ).status,
        422,
      );
      const result = await a("operations/quotes", "POST", payload);
      assert.equal(result.status, 201);
      q = result.data;
      detail = (await a(`operations/quotes/${q.id}`)).data;
      assert.equal(detail.evidence.sourceMode, "MOCK");
      assert.equal(detail.evidence.rfqVersion, rfq.version);
    },
  );
  await t.test(
    "concurrent edits, duplicate issuance, immutable issued evidence and revisions",
    async () => {
      const r = detail.revisions[0],
        payload = {
          version: r.version,
          markup: "0.20",
          notes: "TEST scope, no tax/FX assumptions",
        };
      const edited = await Promise.all([
        a(`operations/quotes/${q.id}/draft`, "PUT", payload),
        b(`operations/quotes/${q.id}/draft`, "PUT", {
          ...payload,
          markup: "0.30",
        }),
      ]);
      assert.deepEqual(edited.map((v) => v.status).sort(), [200, 409]);
      const draft = edited.find((v) => v.status === 200)!.data;
      const issues = await Promise.all([
        a(`operations/quotes/${q.id}/issue`, "POST", {
          revisionId: draft.id,
          version: draft.version,
        }),
        b(`operations/quotes/${q.id}/issue`, "POST", {
          revisionId: draft.id,
          version: draft.version,
        }),
      ]);
      assert.ok(issues.every((v) => v.status === 200));
      assert.equal(issues[0].data.issued_at, issues[1].data.issued_at);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM gfl_quote_events WHERE revision_id=$1 AND action='ISSUED_MANUALLY'",
            [draft.id],
          )
        ).rows[0].count,
        "1",
      );
      await assert.rejects(
        pool.query(
          "UPDATE gfl_quote_revisions SET notes='tampered' WHERE id=$1",
          [draft.id],
        ),
        (e: any) => e.code === "23514",
      );
      await assert.rejects(
        pool.query("UPDATE gfl_quotes SET evidence=$1 WHERE id=$2", [{}, q.id]),
        (e: any) => e.code === "23514",
      );
      await assert.rejects(
        pool.query(
          "UPDATE gfl_quote_events SET action='tampered' WHERE revision_id=$1",
          [draft.id],
        ),
        (e: any) => e.code === "23514",
      );
      assert.equal(
        (await a(`operations/quotes/${q.id}/draft`, "PUT", payload)).status,
        409,
      );
      const next = await a(`operations/quotes/${q.id}/revise`, "POST", {
        version: issues[0].data.version,
      });
      assert.equal(next.status, 201);
      assert.equal(next.data.revision, 2);
      assert.equal(
        (
          await a(`operations/quotes/${q.id}/issue`, "POST", {
            revisionId: draft.id,
            version: issues[0].data.version,
          })
        ).status,
        409,
      );
      const exported = await a(`operations/quotes/${q.id}/export/1`);
      assert.match(exported.data.text, /DEMO/);
      assert.match(exported.data.text, /phát hành thủ công/);
    },
  );
  await t.test(
    "restart preserves sources and historical versions; fingerprint mismatch never verifies",
    async () => {
      await stop();
      await start();
      detail = (await b(`operations/quotes/${q.id}`)).data;
      assert.equal(detail.revisions.length, 2);
      assert.ok(detail.revisions[1].issued_at);
      const resolved = await resolveSaved(
        pool,
        run.provenanceId,
        "wrong fingerprint",
      );
      assert.equal(resolved.resolver, undefined);
      const search = (
        await pool.query("SELECT * FROM gfl_searches WHERE id=$1", [
          run.provenanceId,
        ])
      ).rows[0];
      assert.ok(
        (
          await resolveSaved(
            pool,
            run.provenanceId,
            search.context.configFingerprint,
          )
        ).resolver,
      );
    },
  );
  await t.test(
    "changed RFQ prevents issuance; expired LIVE evidence is never issued",
    async () => {
      const row = detail.revisions[0];
      await pool.query("UPDATE gfl_rfqs SET version=version+1 WHERE id=$1", [
        rfq.id,
      ]);
      assert.equal(
        (
          await a(`operations/quotes/${q.id}/issue`, "POST", {
            version: row.version,
            revisionId: row.id,
          })
        ).status,
        409,
      );
      const liveQuote = randomUUID(),
        liveRevision = randomUUID();
      const evidence = {
        ...detail.evidence,
        sourceMode: "LIVE",
        validUntil: "2000-01-01T00:00:00Z",
      };
      await pool.query(
        "INSERT INTO gfl_quotes(id,customer_id,search_id,schedule_id,evidence,data_kind) VALUES($1,$2,$3,$4,$5,'TEST')",
        [
          liveQuote,
          rfq.customerId,
          run.provenanceId,
          detail.schedule_id,
          evidence,
        ],
      );
      await pool.query(
        "INSERT INTO gfl_quote_revisions(id,quote_id,revision,markup,calculation) VALUES($1,$2,1,0,$3)",
        [liveRevision, liveQuote, row.calculation],
      );
      // Source RFQ check is restored only for this isolated expired-source negative case.
      await pool.query("UPDATE gfl_rfqs SET version=version-1 WHERE id=$1", [
        rfq.id,
      ]);
      assert.equal(
        (
          await a(`operations/quotes/${liveQuote}/issue`, "POST", {
            version: 1,
            revisionId: liveRevision,
          })
        ).status,
        422,
      );
    },
  );
  await t.test(
    "quote creation re-checks offer validity on the server (mixed QQ/Spot, LIVE expired refused on direct POST)",
    async () => {
      const recorded = (
        await pool.query("SELECT * FROM gfl_searches WHERE id=$1", [run.provenanceId])
      ).rows[0];
      const schedule = {
        ...recorded.schedules.find((x: any) => x.id === "HL-VNHPH-DEHAM-OPT-A"),
        sourceMode: "LIVE",
      };
      const source = recorded.offers.find((o: any) => o.id === "RATE-VNHPH-DEHAM-OPT-A");
      assert.ok(schedule.id && source);
      const offer = (id: string, productType: string, offerValidTo: string) => ({
        ...source,
        id,
        sourceMode: "LIVE",
        scheduleId: schedule.id,
        productType,
        productLabel: productType === "QUICK_QUOTES" ? "Quick Quotes" : "Quick Quotes Spot",
        offerValidTo,
      });
      const record = async (offers: any[], mode: "LIVE" | "MOCK" = "LIVE") => {
        const id = randomUUID();
        await pool.query(
          "INSERT INTO gfl_searches(id,filters,context,schedules,offers,data_kind) VALUES($1,$2,$3,$4,$5,'TEST')",
          [id, recorded.filters, recorded.context, JSON.stringify([{ ...schedule, sourceMode: mode }]), JSON.stringify(offers)],
        );
        return a("operations/quotes", "POST", {
          searchId: id,
          scheduleId: schedule.id,
          customerId: rfq.customerId,
        });
      };
      const past = "2000-01-01T00:00:00Z",
        future = "2999-01-01T00:00:00Z";
      // QQ expired, Spot valid: the option stays quotable from the valid Spot offer.
      const mixed = await record([offer("LIVE-QQ", "QUICK_QUOTES", past), offer("LIVE-QQS", "QUICK_QUOTES_SPOT", future)]);
      assert.equal(mixed.status, 201);
      const mixedQuote = (await a(`operations/quotes/${mixed.data.id}`)).data;
      assert.equal(mixedQuote.evidence.offer.id, "LIVE-QQS");
      // Browser/server select the same valid QQ even if historical QQ comes first.
      for (const offers of [
        [offer("OLD-QQ", "QUICK_QUOTES", past), offer("VALID-QQ", "QUICK_QUOTES", future), offer("SPOT", "QUICK_QUOTES_SPOT", future)],
        [offer("VALID-QQ", "QUICK_QUOTES", future), offer("OLD-QQ", "QUICK_QUOTES", past)],
        [offer("VALID-QQ", "QUICK_QUOTES", future), offer("SECOND-QQ", "QUICK_QUOTES", future)],
      ]) {
        const unified = buildShipmentOptions([schedule], offers);
        const displayed = quoteRateFor(unified.options[0], recorded.filters, unified.offers, unified.options);
        assert.equal(displayed?.offer.id, "VALID-QQ");
        const created = await record(offers);
        assert.equal(created.status, 201);
        assert.equal((await a(`operations/quotes/${created.data.id}`)).data.evidence.offer.id, displayed!.offer.id);
      }
      // Only expired LIVE prices: refused at creation, even on a direct POST.
      const expired = await record([offer("LIVE-QQ", "QUICK_QUOTES", past)]);
      assert.equal(expired.status, 422);
      assert.match(expired.data.error, /hết hiệu lực/);
      const historicalMock = await record([{ ...offer("HISTORICAL-MOCK", "QUICK_QUOTES", past), sourceMode: "MOCK" }], "MOCK");
      assert.equal(historicalMock.status, 201, "accepted TEST/MOCK historical drafts remain permitted");
      assert.equal((await a(`operations/quotes/${historicalMock.data.id}`)).data.evidence.offer.id, "HISTORICAL-MOCK");
      // Valid, and unknown validity (no offerValidTo) as before.
      assert.equal((await record([offer("LIVE-QQ", "QUICK_QUOTES", future)])).status, 201);
      assert.equal((await record([{ ...offer("LIVE-QQ", "QUICK_QUOTES", future), offerValidTo: undefined }])).status, 201);
    },
  );
  await t.test(
    "source offer expiry and EUR scope survive quotation, legacy reads, issuance, export and Copilot",
    async () => {
      const { commercialDecisionFixture } = await import("../tests/fixtures/core.ts");
      const f = commercialDecisionFixture(Date.now());
      const saved = (await pool.query("SELECT * FROM gfl_searches WHERE id=$1", [run.provenanceId]))
        .rows[0];
      const searchId = randomUUID();
      const source = structuredClone(f.offers[0]);
      source.currency = "EUR";
      source.isCompleteComparable = false;
      const b = source.equipmentRates["40HC"]!;
      b.currency = "EUR";
      b.isComparableInCurrency = true;
      b.charges.forEach((c: any) => (c.currency = "EUR"));
      await pool.query(
        "INSERT INTO gfl_searches(id,filters,context,schedules,offers,data_kind) VALUES($1,$2,$3,$4,$5,'TEST')",
        [
          searchId,
          f.filters,
          saved.context,
          JSON.stringify([f.schedules[0]]),
          JSON.stringify([source]),
        ],
      );
      const created = await a("operations/quotes", "POST", {
        searchId,
        scheduleId: f.schedules[0].id,
        customerId: rfq.customerId,
      });
      assert.equal(created.status, 201);
      const detail = (await a(`operations/quotes/${created.data.id}`)).data;
      assert.equal(detail.evidence.currency, "EUR");
      assert.equal(detail.evidence.comparable, true);
      assert.equal(detail.evidence.warning, "");
      assert.equal(detail.evidence.validUntil, source.offerValidTo);
      const exported = (await a(`operations/quotes/${created.data.id}/export/1`)).data.text;
      assert.match(exported, /EUR/);
      assert.doesNotMatch(exported, /USD/);
      assert.match(exported, /chưa(?: phải)? all-in|không phải.*all-in/i);

      const historical = async (mode: "LIVE" | "MOCK", expiry: string | undefined) => {
        const id = randomUUID(),
          revisionId = randomUUID();
        const evidence = {
          ...detail.evidence,
          sourceMode: mode,
          validUntil: expiry && Date.parse(expiry) > Date.now() ? "2000-01-01" : "2999-12-31",
          comparable: false,
          warning: "Legacy USD-only warning",
          offer: { ...source, sourceMode: mode, offerValidTo: expiry, validTo: "2999-12-31" },
        };
        await pool.query(
          "INSERT INTO gfl_quotes(id,customer_id,search_id,schedule_id,evidence,data_kind) VALUES($1,$2,$3,$4,$5,'TEST')",
          [id, rfq.customerId, searchId, f.schedules[0].id, evidence],
        );
        await pool.query(
          "INSERT INTO gfl_quote_revisions(id,quote_id,revision,markup,calculation) VALUES($1,$2,1,0,$3)",
          [revisionId, id, detail.revisions[0].calculation],
        );
        return { id, revisionId, evidence };
      };
      for (const expiry of [
        undefined,
        "not-a-date",
        "2000-01-01T00:00:00Z",
        new Date(Date.now() + 86400000).toISOString(),
      ]) {
        const old = await historical("LIVE", expiry);
        const result = await a(`operations/quotes/${old.id}/issue`, "POST", {
          version: 1,
          revisionId: old.revisionId,
        });
        assert.equal(result.status, expiry && Date.parse(expiry) > Date.now() ? 200 : 422);
        if (expiry === undefined) assert.match(result.data.error, /thiếu hạn dùng hợp lệ/);
        if (result.status === 422)
          assert.equal(
            (
              await pool.query(
                "SELECT count(*)::int n FROM gfl_quote_events WHERE revision_id=$1 AND action='ISSUED_MANUALLY'",
                [old.revisionId],
              )
            ).rows[0].n,
            0,
          );
      }
      const old = await historical("MOCK", undefined);
      const read = (await a(`operations/quotes/${old.id}`)).data;
      assert.equal(read.evidence.validUntil, undefined);
      assert.equal(read.evidence.comparable, true);
      assert.equal(read.evidence.warning, "");
      const listing = (await a("operations/quotes")).data.find((q: any) => q.id === old.id);
      assert.equal(listing.evidence.validUntil, undefined);
      const text = (await a(`operations/quotes/${old.id}/export/1`)).data.text;
      assert.match(text, /Hạn giá nguồn: Chưa xác định/);
      assert.doesNotMatch(text, /2999-12-31|Legacy USD-only/);
      const copilot = await a("copilot/chat", "POST", {
        query: "Hạn giá nguồn của báo giá đã lưu?",
        operationalContext: { quoteRevisionId: old.revisionId },
      });
      assert.equal(copilot.status, 200);
      assert.match(
        JSON.stringify(copilot.data),
        /hiệu lực ghi nhận chưa rõ|Hạn giá nguồn đã lưu: chưa/,
      );
      assert.doesNotMatch(JSON.stringify(copilot.data), /2999-12-31/);
      assert.deepEqual(
        (await pool.query("SELECT evidence FROM gfl_quotes WHERE id=$1", [old.id])).rows[0].evidence,
        JSON.parse(JSON.stringify(old.evidence)),
        "read views and refusals preserve immutable source history",
      );
      const mockIssue = await a(`operations/quotes/${old.id}/issue`, "POST", {
        version: 1,
        revisionId: old.revisionId,
      });
      assert.equal(mockIssue.status, 200, "accepted TEST/MOCK issuance policy remains unchanged");
    },
  );
  await t.test(
    "controlled reset removes TEST quotation graph and allows repeatable reseed",
    async () => {
      process.env.GFL_ALLOW_TEST_RESET = "true";
      await resetTestData(pool);
      assert.equal(
        (await pool.query("SELECT count(*) FROM gfl_quotes")).rows[0].count,
        "0",
      );
      await seedTestData(pool);
      assert.equal(
        (await pool.query("SELECT count(*) FROM gfl_quotes")).rows[0].count,
        "1",
      );
    },
  );
});
