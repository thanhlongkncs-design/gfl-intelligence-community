import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";

// Browser-free regression for the Codespaces forwarded-HTTPS login path. The app
// sits behind a single trusted hop (TRUST_PROXY=1) and is addressed over loopback
// HTTP with X-Forwarded-* headers, exactly like the ingress -> Node hop. This does
// not prove the real GitHub Codespaces tunnel; it proves what Express does with
// each Origin / cookie / token combination the tunnel could present.
test("login CSRF: exact HTTPS APP_ORIGIN behind a trusted proxy", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith("_test"), "TEST_DATABASE_URL must identify a disposable database ending in _test");
  const origin = "https://synthetic-codespace-3000.app.github.dev";
  Object.assign(process.env, {
    DATABASE_URL: url, GFL_APP_MODE: "operational", GFL_DATA_MODE: "TEST", NODE_ENV: "test",
    SESSION_SECRET: randomBytes(40).toString("hex"), APP_ORIGIN: origin, TRUST_PROXY: "1",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK", HAPAG_LLOYD_SCHEDULES_MODE: "MOCK", HAPAG_LLOYD_PRICES_MODE: "MOCK",
    GEMINI_API_KEY: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await migrate(pool);
  const email = `csrf-${randomUUID()}@gfl.test`, password = "synthetic-csrf-origin-password";
  await pool.query("INSERT INTO gfl_users(id,email,password_hash,active) VALUES($1,$2,$3,true)", [randomUUID(), email, await bcrypt.hash(password, 4)]);
  const { createApplication } = await import("../backend/server.ts");
  const application = await createApplication();
  const server: Server = createServer(application.app);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const logged: Array<Record<string, unknown>> = [];
  const realLog = console.log;
  console.log = (line?: unknown, ...rest: unknown[]) => {
    try { const e = JSON.parse(String(line)); if (e.event === "auth.csrf_rejected") return void logged.push(e); } catch { /* not JSON */ }
    realLog(line, ...rest);
  };
  t.after(async () => {
    console.log = realLog;
    await new Promise<void>(r => server.close(() => r()));
    await application.close();
    await pool.end();
  });
  const call = (path: string, method: string, headers: Record<string, string | undefined>, body?: unknown) => {
    const clean = Object.fromEntries(Object.entries({
      "Content-Type": "application/json", "X-Forwarded-Proto": "https", "X-Forwarded-Host": new URL(origin).host, ...headers,
    }).filter(([, v]) => v !== undefined)) as Record<string, string>;
    return fetch(base + path, { method, headers: clean, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  const anonymous = await call("/api/auth/session", "GET", {});
  assert.equal(anonymous.status, 200);
  const cookie = anonymous.headers.get("set-cookie")!.split(";")[0];
  const { csrfToken } = await anonymous.json();
  const attempt = async (headers: Record<string, string | undefined>, pw = password) => {
    const response = await call("/api/auth/login", "POST", headers, { email, password: pw });
    return { status: response.status, body: response.status === 204 ? null : await response.json(), response };
  };
  const reason = (r: { body: { reason?: string } }) => r.body.reason;

  await t.test("correct HTTPS Origin + cookie + token reaches credential validation", async () => {
    const r = await attempt({ Origin: origin, Cookie: cookie, "X-CSRF-Token": csrfToken }, "wrong-password");
    assert.equal(r.status, 401);
    assert.equal(logged.length, 0);
  });
  await t.test("incorrect, null, scheme-only and loopback Origins are ORIGIN_MISMATCH", async () => {
    for (const bad of ["https://attacker.invalid", "null", "http://synthetic-codespace-3000.app.github.dev", "http://localhost:3000", `${origin}/`]) {
      const r = await attempt({ Origin: bad, Cookie: cookie, "X-CSRF-Token": csrfToken });
      assert.equal(r.status, 403, bad);
      assert.deepEqual(r.body, { error: "Phiên không hợp lệ. Vui lòng tải lại trang.", code: "CSRF", reason: "ORIGIN_MISMATCH" });
    }
  });
  await t.test("missing Origin is rejected even with a valid session and token", async () => {
    const r = await attempt({ Cookie: cookie, "X-CSRF-Token": csrfToken });
    assert.equal(r.status, 403);
    assert.equal(reason(r), "ORIGIN_MISMATCH");
  });
  await t.test("forwarded headers never substitute for Origin", async () => {
    const r = await attempt({ Cookie: cookie, "X-CSRF-Token": csrfToken, "X-Forwarded-Host": new URL(origin).host, Host: undefined });
    assert.equal(reason(r), "ORIGIN_MISMATCH");
  });
  await t.test("missing session CSRF (no cookie) and missing/mismatched token", async () => {
    assert.equal(reason(await attempt({ Origin: origin, "X-CSRF-Token": csrfToken })), "SESSION_CSRF_MISSING");
    assert.equal(reason(await attempt({ Origin: origin, Cookie: cookie })), "TOKEN_MISMATCH");
    assert.equal(reason(await attempt({ Origin: origin, Cookie: cookie, "X-CSRF-Token": "stale" })), "TOKEN_MISMATCH");
  });
  await t.test("tunnel-rewritten loopback Origin: accepted only with same-origin Referer evidence", async () => {
    const before = logged.length;
    const base = { Origin: "http://localhost:3000", Cookie: cookie, "X-CSRF-Token": csrfToken };
    // The exact shape seen from the real Codespaces tunnel: loopback Origin, https forwarding.
    assert.equal((await attempt({ ...base, Referer: `${origin}/`, "Sec-Fetch-Site": "same-origin" }, "wrong-password")).status, 401);
    assert.equal((await attempt({ ...base, Referer: `${origin}/` }, "wrong-password")).status, 401);
    const rejected: Array<Record<string, string | undefined>> = [
      {}, // no Referer: fail closed
      { Referer: "https://attacker.invalid/", "Sec-Fetch-Site": "same-origin" },
      { Referer: `${origin}/`, "Sec-Fetch-Site": "cross-site" },
      { Referer: `${origin}.attacker.invalid/` },
      { Origin: "http://attacker.invalid", Referer: `${origin}/`, "Sec-Fetch-Site": "same-origin" },
      { Origin: undefined, Referer: `${origin}/`, "Sec-Fetch-Site": "same-origin" },
      { Cookie: undefined, Referer: `${origin}/`, "Sec-Fetch-Site": "same-origin" }, // session still required
      { "X-CSRF-Token": "stale", Referer: `${origin}/`, "Sec-Fetch-Site": "same-origin" }, // token still required
    ];
    const expected = ["ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "SESSION_CSRF_MISSING", "TOKEN_MISMATCH"];
    for (const [i, extra] of rejected.entries()) {
      const r = await attempt({ ...base, ...extra });
      assert.equal(r.status, 403, String(i));
      assert.equal(reason(r), expected[i], String(i));
    }
    const fresh = logged.slice(before);
    assert.deepEqual(fresh.map(e => e.reason), expected);
    assert.ok(fresh.every(e => e.tunnelFallbackEnabled === true));
    assert.deepEqual([fresh[0].refererPresent, fresh[1].refererMatches, fresh[2].fetchSite], [false, false, "CROSS_SITE"]);
    logged.length = before; // keep the later fixed-sequence assertion independent
  });
  await t.test("rejections log only fixed, non-secret diagnostics", () => {
    assert.deepEqual(logged.map(e => e.reason), [
      "ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "ORIGIN_MISMATCH",
      "ORIGIN_MISMATCH", "ORIGIN_MISMATCH", "SESSION_CSRF_MISSING", "TOKEN_MISMATCH", "TOKEN_MISMATCH",
    ]);
    assert.equal(logged[0].receivedOrigin, "HTTPS:OTHER");
    assert.equal(logged[2].receivedOrigin, "HTTP:CODESPACES_FORWARDED");
    assert.equal(logged[2].schemeMatches, false);
    assert.equal(logged[2].hostMatches, true);
    assert.equal(logged[3].receivedOrigin, "HTTP:LOOPBACK");
    assert.equal(logged[5].receivedOrigin, "ABSENT");
    assert.equal(logged[5].originPresent, false);
    assert.equal(logged[7].sessionCsrfPresent, false);
    assert.equal(logged[7].originMatches, true);
    assert.equal(logged[8].tokenPresent, false);
    assert.ok(logged.every(e => e.configuredOrigin === "HTTPS:CODESPACES_FORWARDED" && e.requestProtocol === "HTTPS" && e.route === "/api/auth/login"));
    const text = JSON.stringify(logged);
    for (const secret of [cookie.split("=")[1], csrfToken, password, email, "app.github.dev", "attacker", "synthetic-codespace"]) assert.ok(!text.includes(secret), secret);
  });
  await t.test("successful login rotates the session and persists across 'reload'", async () => {
    const ok = await attempt({ Origin: origin, Cookie: cookie, "X-CSRF-Token": csrfToken });
    assert.equal(ok.status, 200);
    const rotated = ok.response.headers.get("set-cookie")!.split(";")[0];
    assert.notEqual(rotated, cookie);
    assert.notEqual(ok.body.csrfToken, csrfToken);
    const reload = await call("/api/auth/session", "GET", { Cookie: rotated });
    const session = await reload.json();
    assert.equal(session.user.email, email);
    assert.equal(session.csrfToken, ok.body.csrfToken);
    assert.equal((await call("/api/auth/logout", "POST", { Origin: origin, Cookie: rotated, "X-CSRF-Token": csrfToken })).status, 403);
    assert.equal((await call("/api/auth/logout", "POST", { Origin: origin, Cookie: rotated, "X-CSRF-Token": session.csrfToken })).status, 204);
  });
  await t.test("full login / reload / logout cycle works with the tunnel's rewritten Origin", async () => {
    const tunnel = { Origin: "http://localhost:3000", Referer: `${origin}/`, "Sec-Fetch-Site": "same-origin" };
    const first = await call("/api/auth/session", "GET", tunnel);
    const anon = first.headers.get("set-cookie")!.split(";")[0];
    const { csrfToken: token } = await first.json();
    const ok = await attempt({ ...tunnel, Cookie: anon, "X-CSRF-Token": token });
    assert.equal(ok.status, 200);
    const rotated = ok.response.headers.get("set-cookie")!.split(";")[0];
    assert.notEqual(rotated, anon);
    const session = await (await call("/api/auth/session", "GET", { ...tunnel, Cookie: rotated })).json();
    assert.equal(session.user.email, email);
    assert.equal(session.csrfToken, ok.body.csrfToken);
    assert.equal((await call("/api/auth/logout", "POST", { ...tunnel, Cookie: rotated, "X-CSRF-Token": session.csrfToken })).status, 204);
    assert.equal((await (await call("/api/auth/session", "GET", { ...tunnel, Cookie: rotated })).json()).user, null);
  });
});
