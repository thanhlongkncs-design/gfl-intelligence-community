import { test, expect } from "@playwright/test";
import { createServer, request, type Server, type IncomingHttpHeaders } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { openDatabase } from "../backend/db";

for (const production of [false, true]) {
  test(`HTTPS forwarded login: ${production ? "production secure cookie" : "Codespaces dev cookie"}`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const database = process.env.TEST_DATABASE_URL;
    expect(database && new URL(database).pathname.endsWith("_test")).toBeTruthy();
    const originalEnv = { ...process.env };
    const directory = mkdtempSync(join(tmpdir(), "gfl-auth-proxy-"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem"),
      "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ], { stdio: "ignore" });
    let backendPort = 0;
    let fault: "NONE" | "ORIGIN_MISMATCH" | "SESSION_CSRF_MISSING" | "TOKEN_MISMATCH" = "NONE";
    const seen: Array<{ cookie: boolean; token: boolean; originMatches: boolean }> = [];
    const proxy = createHttpsServer({ key: readFileSync(join(directory, "key.pem")), cert: readFileSync(join(directory, "cert.pem")) }, (req, res) => {
      const headers: IncomingHttpHeaders = {
        ...req.headers, host: `127.0.0.1:${backendPort}`,
        "x-forwarded-proto": "https", "x-forwarded-host": req.headers.host,
      };
      if (req.url === "/api/auth/login") {
        if (fault === "ORIGIN_MISMATCH" && headers.origin) headers.origin = `http://localhost:${backendPort}`;
        if (fault === "SESSION_CSRF_MISSING") delete headers.cookie;
        if (fault === "TOKEN_MISMATCH") delete headers["x-csrf-token"];
      }
      if (req.url === "/api/auth/login") seen.push({ cookie: Boolean(headers.cookie), token: Boolean(headers["x-csrf-token"]), originMatches: headers.origin === origin });
      const upstream = request({ host: "127.0.0.1", port: backendPort, method: req.method, path: req.url, headers }, (response) => {
        res.writeHead(response.statusCode!, response.headers);
        response.pipe(res);
      });
      upstream.on("error", () => { res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const origin = `https://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    Object.assign(process.env, {
      NODE_ENV: production ? "production" : "test", GFL_APP_MODE: "operational", GFL_DATA_MODE: "TEST",
      DATABASE_URL: database, APP_ORIGIN: origin, TRUST_PROXY: "1",
      SESSION_SECRET: "synthetic-https-proxy-session-secret-at-least-32-chars",
      HAPAG_LLOYD_INTEGRATION_MODE: "MOCK", HAPAG_LLOYD_PRICES_MODE: "MOCK", HAPAG_LLOYD_SCHEDULES_MODE: "MOCK", HAPAG_LLOYD_TRACKING_MODE: "MOCK",
      GEMINI_API_KEY: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
    });
    // Backend runs in-process: capture structured logs to prove what Express received.
    const logged: Array<Record<string, unknown>> = [];
    const realLog = console.log;
    console.log = (line?: unknown, ...rest: unknown[]) => {
      try { const event = JSON.parse(String(line)); if (event.event === "auth.csrf_rejected") return void logged.push(event); } catch { /* not JSON */ }
      realLog(line, ...rest);
    };
    const pool = openDatabase(database);
    const email = `proxy-${randomUUID()}@gfl.test`;
    const password = "synthetic-proxy-browser-password";
    await pool.query("INSERT INTO gfl_users(id,email,password_hash,active) VALUES($1,$2,$3,true)", [randomUUID(), email, await bcrypt.hash(password, 4)]);
    const { createApplication } = await import("../backend/server");
    let application: Awaited<ReturnType<typeof createApplication>> | undefined;
    let server: Server | undefined;
    const start = async () => {
      application = await createApplication();
      server = createServer(application.app);
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      backendPort = (server.address() as { port: number }).port;
    };
    const stop = async () => {
      await new Promise<void>((r) => server!.close(() => r()));
      await application!.close();
      server = undefined;
      application = undefined;
    };
    const context = await browser.newContext({
      ignoreHTTPSErrors: true, viewport: info.project.use.viewport,
      isMobile: Boolean(info.project.use.isMobile), hasTouch: Boolean(info.project.use.hasTouch),
    });
    // No external resources are needed for this isolated authentication proof.
    await context.route(/https:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com)\//, r => r.abort());
    try {
      await start();
      const page = await context.newPage();
      await page.goto(origin);
      await expect(page.getByRole("button", { name: "Đăng nhập", exact: true })).toBeVisible();
      const session = async () => {
        const response = await context.request.get(`${origin}/api/auth/session`);
        expect(response.status()).toBe(200);
        expect(response.headers()["cache-control"]).toBe("no-store");
        return response.json();
      };
      const first = await session();
      expect((await session()).csrfToken).toBe(first.csrfToken);
      const name = production ? "__Host-gfl.sid" : "gfl.sid";
      const anonymous = (await context.cookies()).find(c => c.name === name)!;
      expect(anonymous).toMatchObject({ httpOnly: true, sameSite: "Lax", secure: production, path: "/" });
      // Persisted in PostgreSQL, not just a process-local session map.
      expect((await pool.query("SELECT count(*) FROM gfl_sessions WHERE sess->>'csrf'=$1", [first.csrfToken])).rows[0].count).toBe("1");
      await stop();
      await start();
      expect((await session()).csrfToken).toBe(first.csrfToken);
      expect((await context.cookies()).find(c => c.name === name)?.value).toBe(anonymous.value);
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Mật khẩu", { exact: true }).fill("incorrect-password");
      let response = page.waitForResponse(r => r.url().endsWith("/api/auth/login"));
      await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
      expect((await response).status()).toBe(401);
      await expect(page.getByRole("alert")).toContainText("Email hoặc mật khẩu không đúng");
      expect(seen).toEqual([{ cookie: true, token: true, originMatches: true }]);

      // All three server-side failures can fit the browser-side symptom. Merely
      // reproducing one by injecting a fault does not diagnose a real Codespace.
      for (const reason of ["ORIGIN_MISMATCH", "SESSION_CSRF_MISSING", "TOKEN_MISMATCH"] as const) {
        fault = reason;
        seen.length = 0;
        const rejected: string[] = [];
        const collect = async (r: import("@playwright/test").Response) => {
          if (r.url().endsWith("/api/auth/login")) rejected.push((await r.json()).reason);
        };
        page.on("response", collect);
        await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
        await expect.poll(() => rejected).toEqual([reason, reason]);
        await expect(page.getByRole("button", { name: "Đăng nhập", exact: true })).toBeEnabled();
        expect(seen).toEqual(Array(2).fill({
          cookie: reason !== "SESSION_CSRF_MISSING", token: reason !== "TOKEN_MISMATCH", originMatches: reason !== "ORIGIN_MISMATCH",
        }));
        expect((await session()).csrfToken).toBe(first.csrfToken);
        page.off("response", collect);
        // The backend's own diagnostic must agree with the injected fault and stay non-secret.
        expect(logged.splice(0).map(e => [e.reason, e.originMatches, e.receivedOrigin, e.configuredOrigin, e.cookiePresent, e.tokenPresent, e.requestProtocol])).toEqual(
          Array(2).fill([
            reason, reason !== "ORIGIN_MISMATCH", reason === "ORIGIN_MISMATCH" ? "HTTP:LOOPBACK" : "HTTPS:LOOPBACK", "HTTPS:LOOPBACK",
            reason !== "SESSION_CSRF_MISSING", reason !== "TOKEN_MISMATCH", "HTTPS",
          ]));
        // Same persisted cookie/token reaches credential validation directly.
        const direct = await fetch(`http://127.0.0.1:${backendPort}/api/auth/login`, {
          method: "POST", headers: {
            Origin: origin, Cookie: `${name}=${anonymous.value}`, "X-CSRF-Token": first.csrfToken,
            "Content-Type": "application/json", "X-Forwarded-Proto": "https",
          }, body: JSON.stringify({ email, password: "incorrect-password" }),
        });
        expect(direct.status).toBe(401);
      }
      fault = "NONE";

      const post = (headers: Record<string, string>) => context.request.post(`${origin}/api/auth/login`, { headers, data: { email, password } });
      for (const [headers, reason] of [
        [{ Origin: "https://attacker.invalid", "X-CSRF-Token": first.csrfToken }, "ORIGIN_MISMATCH"],
        [{ Origin: "null", "X-CSRF-Token": first.csrfToken }, "ORIGIN_MISMATCH"],
        [{ "X-CSRF-Token": first.csrfToken }, "ORIGIN_MISMATCH"],
        [{ Origin: origin, "X-CSRF-Token": "stale" }, "TOKEN_MISMATCH"],
        [{ Origin: origin }, "TOKEN_MISMATCH"],
      ] as const) {
        const attack = await post(headers);
        expect(attack.status()).toBe(403);
        const failure = await attack.json();
        expect(failure).toMatchObject({ code: "CSRF", reason });
        expect(Object.keys(failure).sort()).toEqual(["code", "error", "reason"]);
        expect(JSON.stringify(failure)).not.toContain(first.csrfToken);
        expect(JSON.stringify(failure)).not.toContain(anonymous.value);
      }
      // Missing cookie is not repaired by sending another session's token.
      const fresh = await browser.newContext({ ignoreHTTPSErrors: true });
      const missing = await fresh.request.post(`${origin}/api/auth/login`, { headers: { Origin: origin, "X-CSRF-Token": first.csrfToken }, data: { email, password } });
      expect(missing.status()).toBe(403);
      expect(await missing.json()).toMatchObject({ reason: "SESSION_CSRF_MISSING" });
      await fresh.close();

      await page.getByLabel("Mật khẩu", { exact: true }).fill(password);
      response = page.waitForResponse(r => r.url().endsWith("/api/auth/login"));
      await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
      const success = await response;
      expect(success.status()).toBe(200);
      const loggedIn = await success.json();
      expect(loggedIn.user.email).toBe(email);
      expect(loggedIn.csrfToken).not.toBe(first.csrfToken);
      expect((await context.cookies()).find(c => c.name === name)?.value).not.toBe(anonymous.value);
      await expect(page.getByRole("banner")).toBeVisible();
      await page.reload();
      await expect(page.getByRole("banner")).toBeVisible();
      expect((await session()).user.email).toBe(email);
      const expired = await context.request.post(`${origin}/api/auth/logout`, { headers: { Origin: origin, "X-CSRF-Token": first.csrfToken } });
      expect(expired.status()).toBe(403);
      const logout = await context.request.post(`${origin}/api/auth/logout`, { headers: { Origin: origin, "X-CSRF-Token": loggedIn.csrfToken } });
      expect(logout.status()).toBe(204);
      expect((await session()).user).toBeNull();
      await page.reload();
      await expect(page.getByRole("button", { name: "Đăng nhập", exact: true })).toBeVisible();
    } finally {
      console.log = realLog;
      await context.close();
      if (server) await stop();
      await new Promise<void>(r => proxy.close(() => r()));
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
      for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
      Object.assign(process.env, originalEnv);
    }
  });
}
