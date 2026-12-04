import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { api, OperationError } from "../frontend/src/api/operationsApi.ts";

// No DB or network: exercise the browser-facing auth wrapper with a fake fetch.
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

type Call = { path: string; method: string; csrf: string | null };
function mockFetch(handler: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      path: String(input),
      method: init?.method || "GET",
      csrf: new Headers(init?.headers).get("X-CSRF-Token"),
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return calls;
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const loginBody = { email: "pilot@example.test", password: "synthetic-password" };

test("login fetches a fresh CSRF token immediately before sending credentials", async () => {
  const calls = mockFetch(({ path, csrf }) => {
    if (path === "/api/auth/session") return json({ user: null, csrfToken: "fresh" });
    assert.equal(path, "/api/auth/login");
    assert.equal(csrf, "fresh");
    return json({ user: { id: "pilot", email: loginBody.email }, csrfToken: "authenticated" });
  });

  const result = await api<{ user: { email: string } }>("auth/login", "POST", loginBody);
  assert.equal(result.user.email, loginBody.email);
  assert.deepEqual(calls.map((c) => c.path), ["/api/auth/session", "/api/auth/login"]);
});

test("login recovers once from CSRF 403 with a new session token", async () => {
  let sessionCount = 0, loginCount = 0;
  const calls = mockFetch(({ path, csrf }) => {
    if (path === "/api/auth/session")
      return json({ user: null, csrfToken: ++sessionCount === 1 ? "stale" : "fresh" });
    assert.equal(path, "/api/auth/login");
    if (++loginCount === 1) {
      assert.equal(csrf, "stale");
      return json({ error: "Phiên không hợp lệ", code: "CSRF" }, 403);
    }
    assert.equal(csrf, "fresh");
    return json({ user: { id: "pilot", email: loginBody.email }, csrfToken: "authenticated" });
  });

  await api("auth/login", "POST", loginBody);
  assert.equal(sessionCount, 2);
  assert.equal(loginCount, 2);
  assert.deepEqual(calls.map((c) => c.path), [
    "/api/auth/session", "/api/auth/login", "/api/auth/session", "/api/auth/login",
  ]);
});

test("invalid credentials 401 are not retried", async () => {
  let loginCount = 0;
  mockFetch(({ path }) => {
    if (path === "/api/auth/session") return json({ csrfToken: "fresh" });
    loginCount++;
    return json({ error: "Email hoặc mật khẩu không đúng." }, 401);
  });
  await assert.rejects(
    api("auth/login", "POST", loginBody),
    (error: unknown) => error instanceof OperationError && error.status === 401,
  );
  assert.equal(loginCount, 1);
});

test("CSRF 403 from non-login write is never retried or replayed", async () => {
  const calls = mockFetch(() => json({ code: "CSRF", error: "CSRF" }, 403));
  await assert.rejects(
    api("operations/customers", "POST", { name: "synthetic" }),
    (error: unknown) => error instanceof OperationError && error.status === 403,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/operations/customers");
});

test("login stops after at most one retry even if CSRF stays rejected", async () => {
  let sessionCount = 0, loginCount = 0;
  mockFetch(({ path }) => {
    if (path === "/api/auth/session") {
      sessionCount++;
      return json({ csrfToken: "token-" + sessionCount });
    }
    loginCount++;
    return json({ code: "CSRF", error: "Phiên không hợp lệ." }, 403);
  });
  await assert.rejects(
    api("auth/login", "POST", loginBody),
    (error: unknown) => error instanceof OperationError && error.status === 403,
  );
  assert.equal(loginCount, 2);
  assert.equal(sessionCount, 2);
});
