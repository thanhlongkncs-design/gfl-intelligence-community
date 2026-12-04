import test from "node:test";
import assert from "node:assert/strict";
import { csrfFailureReason } from "../backend/auth.ts";

const origin = "https://example-3000.app.github.dev";
const csrf = "synthetic-token-not-a-secret";

test("CSRF protection identifies origin mismatches before any token check", () => {
  assert.equal(csrfFailureReason("http://localhost:3000", origin, csrf, csrf), "ORIGIN_MISMATCH");
  assert.equal(csrfFailureReason(undefined, origin, csrf, csrf), "ORIGIN_MISMATCH");
});

test("CSRF protection reports missing session state without disclosing its content", () => {
  assert.equal(csrfFailureReason(origin, origin, undefined, csrf), "SESSION_CSRF_MISSING");
  assert.equal(csrfFailureReason(origin, origin, "", csrf), "SESSION_CSRF_MISSING");
});

test("CSRF protection reports a stale or absent header token", () => {
  assert.equal(csrfFailureReason(origin, origin, csrf, "stale"), "TOKEN_MISMATCH");
  assert.equal(csrfFailureReason(origin, origin, csrf, undefined), "TOKEN_MISMATCH");
});

test("CSRF protection continues to accept only an exact origin and session token", () => {
  assert.equal(csrfFailureReason(origin, origin, csrf, csrf), null);
});

test("CSRF reason is a fixed, non-secret enum", () => {
  const outputs = [
    csrfFailureReason("untrusted-origin", origin, csrf, csrf),
    csrfFailureReason(origin, origin, undefined, csrf),
    csrfFailureReason(origin, origin, csrf, "wrong"),
  ];
  assert.deepEqual(outputs, ["ORIGIN_MISMATCH", "SESSION_CSRF_MISSING", "TOKEN_MISMATCH"]);
  for (const result of outputs) {
    assert.ok(!String(result).includes(csrf));
    assert.ok(!String(result).includes(origin));
  }
});

import { classifyOrigin, csrfDiagnostics, authentication, tunnelRewrittenOriginAllowed } from "../backend/auth.ts";

test("Origin classification is a fixed vocabulary that never echoes host, port or path", () => {
  assert.equal(classifyOrigin(undefined), "ABSENT");
  assert.equal(classifyOrigin("null"), "NULL");
  assert.equal(classifyOrigin("not a url"), "MALFORMED");
  assert.equal(classifyOrigin("http://localhost:3000"), "HTTP:LOOPBACK");
  assert.equal(classifyOrigin("https://127.0.0.1:3300"), "HTTPS:LOOPBACK");
  assert.equal(classifyOrigin(origin), "HTTPS:CODESPACES_FORWARDED");
  assert.equal(classifyOrigin("http://example-3000.app.github.dev"), "HTTP:CODESPACES_FORWARDED");
  assert.equal(classifyOrigin("https://attacker.invalid/secret?x=1"), "HTTPS:OTHER");
  for (const value of [origin, "https://attacker.invalid/secret?x=1"])
    assert.match(classifyOrigin(value), /^[A-Z_]+:[A-Z_]+$/);
});

test("CSRF diagnostics separate scheme-only, host-only and exact differences", () => {
  assert.deepEqual(csrfDiagnostics(origin, origin), {
    originPresent: true, originMatches: true, schemeMatches: true, hostMatches: true,
    receivedOrigin: "HTTPS:CODESPACES_FORWARDED", configuredOrigin: "HTTPS:CODESPACES_FORWARDED",
  });
  const scheme = csrfDiagnostics("http://example-3000.app.github.dev", origin);
  assert.deepEqual([scheme.originMatches, scheme.schemeMatches, scheme.hostMatches], [false, false, true]);
  const loopback = csrfDiagnostics("http://localhost:3000", origin);
  assert.deepEqual([loopback.originMatches, loopback.schemeMatches, loopback.hostMatches], [false, false, false]);
  const missing = csrfDiagnostics(undefined, origin);
  assert.deepEqual([missing.originPresent, missing.originMatches, missing.receivedOrigin], [false, false, "ABSENT"]);
});

test("protectWrites rejects safely, logs only fixed diagnostics and accepts the exact Origin", async () => {
  const env = { ...process.env };
  Object.assign(process.env, { SESSION_SECRET: "s".repeat(40), APP_ORIGIN: origin, NODE_ENV: "development" });
  const auth = authentication({ query: async () => ({ rows: [] }) } as never);
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => void lines.push(String(line));
  const secrets = ["secret-session-cookie", "secret-session-token", "secret-header-token", "secret-password"];
  const run = (headers: Record<string, string>, sessionCsrf?: string) => {
    let status = 0, body: unknown, nexted = false;
    const res = { status(c: number) { status = c; return this; }, json(b: unknown) { body = b; return this; } };
    auth.protectWrites(
      {
        method: "POST", baseUrl: "/api/auth", path: "/login", protocol: "http",
        headers: { ...headers, cookie: `gfl.sid=${secrets[0]}` },
        get: (name: string) => ({ ...headers })[Object.keys(headers).find(k => k.toLowerCase() === name.toLowerCase()) ?? ""],
        session: { csrf: sessionCsrf },
        body: { password: secrets[3] },
      } as never, res as never, () => { nexted = true; },
    );
    return { status, body, nexted };
  };
  try {
    const bad = run({ origin: "http://localhost:3000", "x-csrf-token": secrets[2], "x-forwarded-proto": "https" }, secrets[1]);
    assert.equal(bad.status, 403);
    assert.deepEqual(bad.body, { error: "Phiên không hợp lệ. Vui lòng tải lại trang.", code: "CSRF", reason: "ORIGIN_MISMATCH" });
    run({ "x-csrf-token": secrets[2] }, secrets[1]);
    run({ origin, "x-csrf-token": secrets[2] }, undefined);
    run({ origin, "x-csrf-token": "stale" }, secrets[1]);
    run({ origin }, secrets[1]);
    assert.deepEqual(run({ origin, "x-csrf-token": secrets[1] }, secrets[1]), { status: 0, body: undefined, nexted: true });
  } finally {
    console.log = log;
    await auth.close();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
  const events = lines.map(l => JSON.parse(l));
  assert.deepEqual(events.map(e => [e.event, e.reason]), [
    ["auth.csrf_rejected", "ORIGIN_MISMATCH"], ["auth.csrf_rejected", "ORIGIN_MISMATCH"],
    ["auth.csrf_rejected", "SESSION_CSRF_MISSING"], ["auth.csrf_rejected", "TOKEN_MISMATCH"], ["auth.csrf_rejected", "TOKEN_MISMATCH"],
  ]);
  assert.deepEqual(events[0], {
    time: events[0].time, event: "auth.csrf_rejected", requestId: events[0].requestId,
    method: "POST", route: "/api/auth/login", reason: "ORIGIN_MISMATCH",
    originPresent: true, originMatches: false, schemeMatches: false, hostMatches: false,
    cookiePresent: true, sessionCsrfPresent: true, tokenPresent: true,
    forwardedProtoPresent: true, forwardedHostPresent: false,
    receivedOrigin: "HTTP:LOOPBACK", configuredOrigin: "HTTPS:CODESPACES_FORWARDED", requestProtocol: "HTTP",
    tunnelFallbackEnabled: false, refererPresent: false, refererMatches: false, fetchSite: "ABSENT",
  });
  assert.equal(events[1].receivedOrigin, "ABSENT");
  assert.equal(events[3].originMatches, true);
  const serialized = lines.join("\n");
  for (const secret of [...secrets, "app.github.dev", "localhost", "example-3000"]) assert.ok(!serialized.includes(secret), secret);
});

const loopback = "http://localhost:3000";
const same = { referer: `${origin}/`, fetchSite: "same-origin" };

test("tunnel-rewritten loopback Origin needs a same-origin Referer; nothing else is relaxed", () => {
  const allowed = (received: string | undefined, evidence: { referer?: string; fetchSite?: string }) =>
    tunnelRewrittenOriginAllowed(received, origin, evidence);
  assert.equal(allowed(loopback, same), true);
  assert.equal(allowed("http://127.0.0.1:3000", { referer: origin }), true); // Sec-Fetch-Site may be stripped
  assert.equal(allowed("https://localhost:3000", same), true); // the tunnel has also sent an https loopback Origin
  assert.equal(allowed("https://127.0.0.1:3000", { referer: origin, fetchSite: "cross-site" }), false);
  assert.equal(allowed("https://localhost:3000", { referer: "https://attacker.invalid/" }), false);
  // Cross-site evidence, missing evidence and look-alike Referers fail closed.
  assert.equal(allowed(loopback, { referer: "https://attacker.invalid/", fetchSite: "same-origin" }), false);
  assert.equal(allowed(loopback, { fetchSite: "same-origin" }), false);
  assert.equal(allowed(loopback, {}), false);
  assert.equal(allowed(loopback, { referer: `${origin}.attacker.invalid/` }), false);
  assert.equal(allowed(loopback, { referer: `https://x.${origin.slice(8)}/` }), false);
  assert.equal(allowed(loopback, { referer: "http://example-3000.app.github.dev/" }), false);
  for (const site of ["cross-site", "same-site", "none", ""]) assert.equal(allowed(loopback, { referer: origin, fetchSite: site }), false, site);
  // Only a loopback Origin qualifies: absent, null, foreign and path-bearing values do not.
  for (const received of [undefined, "null", "https://attacker.invalid", "http://example-3000.app.github.dev", `${loopback}/x`, "http://localhost.attacker.invalid"])
    assert.equal(allowed(received, same), false, String(received));
});

test("csrfFailureReason applies the tunnel rule only when enabled and still checks session and token", () => {
  assert.equal(csrfFailureReason(loopback, origin, csrf, csrf), "ORIGIN_MISMATCH"); // not enabled
  assert.equal(csrfFailureReason(loopback, origin, csrf, csrf, same), null);
  assert.equal(csrfFailureReason(loopback, origin, csrf, csrf, { referer: "https://attacker.invalid/" }), "ORIGIN_MISMATCH");
  assert.equal(csrfFailureReason(loopback, origin, undefined, csrf, same), "SESSION_CSRF_MISSING");
  assert.equal(csrfFailureReason(loopback, origin, csrf, "stale", same), "TOKEN_MISMATCH");
  assert.equal(csrfFailureReason(loopback, origin, csrf, undefined, same), "TOKEN_MISMATCH");
  assert.equal(csrfFailureReason(undefined, origin, csrf, csrf, same), "ORIGIN_MISMATCH");
});
