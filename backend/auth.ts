import {logEvent,safeErrorCode} from "./runtime.ts";
import { randomBytes } from "node:crypto";
import express, { type RequestHandler } from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import bcrypt from "bcryptjs";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { Pool } from "pg";

declare module "express-session" {
  interface SessionData {
    userId?: string;
    authExpiresAt?: number;
    csrf?: string;
  }
}
export interface Staff {
  id: string;
  email: string;
}
const credentials = z
  .object({ email: z.email().max(254), password: z.string().min(1).max(72) })
  .strict();
const dummyHash = bcrypt.hashSync("not-a-provisioned-account", 12);

/** Browser-controlled evidence used only when a trusted tunnel rewrites Origin. */
export interface TunnelEvidence {
  referer?: string;
  fetchSite?: string;
}
const originOf = (value: string | undefined) => {
  try { return new URL(value ?? "").origin; } catch { return undefined; }
};
/** The Codespaces port-forwarding tunnel replaces the browser's Origin with the
 * loopback origin it connects to (observed: `HTTP:LOOPBACK` while the browser sent
 * the HTTPS forwarded origin). A rewritten Origin cannot prove where a request came
 * from, so it is accepted ONLY with two browser-set, script-unforgeable proofs: the
 * Referer's exact origin equals APP_ORIGIN, and Sec-Fetch-Site (when sent) says
 * same-origin. A cross-site page cannot satisfy either; missing Referer fails closed.
 */
export function tunnelRewrittenOriginAllowed(
  receivedOrigin: string | undefined,
  expectedOrigin: string,
  evidence: TunnelEvidence,
): boolean {
  return (
    receivedOrigin !== undefined &&
    originOf(receivedOrigin) === receivedOrigin &&
    // The scheme of a rewritten loopback Origin carries no information (the tunnel has sent both).
    /^HTTPS?:LOOPBACK$/.test(classifyOrigin(receivedOrigin)) &&
    originOf(evidence.referer) === expectedOrigin &&
    (evidence.fetchSite === undefined || evidence.fetchSite === "same-origin")
  );
}

/** Safe, non-secret classification of failed write protection.
 * Never return the actual Origin, session ID, cookie or CSRF token.
 * `tunnel` is supplied only where a trusted Codespaces tunnel rewrites Origin.
 */
export function csrfFailureReason(
  receivedOrigin: string | undefined,
  expectedOrigin: string,
  sessionCsrf: string | undefined,
  receivedCsrf: string | undefined,
  tunnel?: TunnelEvidence,
): "ORIGIN_MISMATCH" | "SESSION_CSRF_MISSING" | "TOKEN_MISMATCH" | null {
  if (
    receivedOrigin !== expectedOrigin &&
    !(tunnel && tunnelRewrittenOriginAllowed(receivedOrigin, expectedOrigin, tunnel))
  )
    return "ORIGIN_MISMATCH";
  if (!sessionCsrf) return "SESSION_CSRF_MISSING";
  if (receivedCsrf !== sessionCsrf) return "TOKEN_MISMATCH";
  return null;
}

type HostClass = "LOOPBACK" | "CODESPACES_FORWARDED" | "OTHER";
const hostClass = (host: string): HostClass =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]"
    ? "LOOPBACK"
    : /\.app\.github\.dev$/.test(host)
      ? "CODESPACES_FORWARDED"
      : "OTHER";
/** Fixed-vocabulary label (e.g. `HTTPS:CODESPACES_FORWARDED`) for an Origin value.
 * It never contains the Origin, host name, port or any path/query text.
 */
export function classifyOrigin(value: string | undefined): string {
  if (value === undefined) return "ABSENT";
  if (value === "null") return "NULL";
  try {
    const url = new URL(value);
    const scheme = url.protocol === "https:" ? "HTTPS" : url.protocol === "http:" ? "HTTP" : "OTHER_SCHEME";
    return `${scheme}:${hostClass(url.hostname)}`;
  } catch {
    return "MALFORMED";
  }
}
const parts = (value: string | undefined) => {
  try { const url = new URL(value ?? ""); return { scheme: url.protocol, host: url.host }; }
  catch { return undefined; }
};
const fetchSiteLabel = (value: string | undefined) =>
  value === undefined
    ? "ABSENT"
    : ({ "same-origin": "SAME_ORIGIN", "same-site": "SAME_SITE", "cross-site": "CROSS_SITE", none: "NONE" } as Record<string, string>)[value] ?? "OTHER";
/** Non-secret comparison facts for a rejected write; booleans and fixed labels only. */
export function csrfDiagnostics(
  receivedOrigin: string | undefined,
  expectedOrigin: string,
) {
  const received = parts(receivedOrigin), expected = parts(expectedOrigin);
  return {
    originPresent: receivedOrigin !== undefined,
    originMatches: receivedOrigin === expectedOrigin,
    schemeMatches: Boolean(received && expected && received.scheme === expected.scheme),
    hostMatches: Boolean(received && expected && received.host === expected.host),
    receivedOrigin: classifyOrigin(receivedOrigin),
    configuredOrigin: classifyOrigin(expectedOrigin),
  };
}

export function authentication(pool: Pool) {
  const secret = process.env.SESSION_SECRET;
  const origin = process.env.APP_ORIGIN || "http://localhost:3000";
  const production = process.env.NODE_ENV === "production";
  if (!secret || secret.length < 32)
    throw new Error("SESSION_SECRET must contain at least 32 characters");
  if (
    new URL(origin).origin !== origin ||
    (production && !origin.startsWith("https://"))
  )
    throw new Error("APP_ORIGIN must be an exact origin (HTTPS in production)");
  // Scoped to the Codespaces tunnel only: one trusted hop, a forwarded-port origin,
  // never production. Real ingresses keep the strict exact-Origin rule.
  const tunnelOrigin =
    process.env.TRUST_PROXY === "1" &&
    !production &&
    origin.startsWith("https://") &&
    new URL(origin).hostname.endsWith(".app.github.dev");
  const ttl = Number(process.env.SESSION_TTL_SECONDS || 28800);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 604800)
    throw new Error("Invalid SESSION_TTL_SECONDS");
  const cookieName = production ? "__Host-gfl.sid" : "gfl.sid";
  const store = new (connectPgSimple(session))({
    pool,
    tableName: "gfl_sessions",
    pruneSessionInterval: 60,
    errorLog: error => logEvent("database.error",{component:"database",code:safeErrorCode(error)}),
  });
  const middleware = session({
    name: cookieName,
    secret,
    store,
    resave: false,
    saveUninitialized: false,
    rolling: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: production,
      maxAge: ttl * 1000,
      path: "/",
    },
  });
  const protectWrites: RequestHandler = (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const evidence: TunnelEvidence = {
      referer: req.get("referer"),
      fetchSite: req.get("sec-fetch-site"),
    };
    const reason = csrfFailureReason(
      req.get("origin"),
      origin,
      req.session.csrf,
      req.get("x-csrf-token"),
      tunnelOrigin ? evidence : undefined,
    );
    if (reason) {
      logEvent("auth.csrf_rejected", {
        reason,
        method: req.method,
        route: req.baseUrl === "/api/auth" ? req.baseUrl + req.path : "/api",
        ...csrfDiagnostics(req.get("origin"), origin),
        cookiePresent: Boolean(req.headers.cookie),
        sessionCsrfPresent: Boolean(req.session.csrf),
        tokenPresent: Boolean(req.get("x-csrf-token")),
        requestProtocol: req.protocol.toUpperCase(),
        forwardedProtoPresent: Boolean(req.headers["x-forwarded-proto"]),
        forwardedHostPresent: Boolean(req.headers["x-forwarded-host"]),
        tunnelFallbackEnabled: tunnelOrigin,
        refererPresent: evidence.referer !== undefined,
        refererMatches: originOf(evidence.referer) === origin,
        fetchSite: fetchSiteLabel(evidence.fetchSite),
      });
      res
        .status(403)
        .json({
          error: "Phiên không hợp lệ. Vui lòng tải lại trang.",
          code: "CSRF",
          reason,
        });
      return;
    }
    next();
  };
  const staff = async (id?: string, expiresAt?: number): Promise<Staff | null> =>
    id && Number.isFinite(expiresAt) && expiresAt! > Date.now()
      ? (
          await pool.query<Staff>(
            "SELECT id, email FROM gfl_users WHERE id=$1 AND active=true",
            [id],
          )
        ).rows[0] || null
      : null;
  const requireStaff: RequestHandler = (req, res, next) => {
    staff(req.session.userId, req.session.authExpiresAt)
      .then((user) => {
        if (!user) {
          res
            .status(401)
            .json({ error: "Vui lòng đăng nhập.", code: "UNAUTHENTICATED" });
          return;
        }
        res.locals.staff = user;
        next();
      })
      .catch(next);
  };
  const router = express.Router();
  router.get("/session", (req, res, next) => {
    staff(req.session.userId, req.session.authExpiresAt)
      .then((user) => {
        if (!user) { delete req.session.userId; delete req.session.authExpiresAt; }
        req.session.csrf ||= randomBytes(32).toString("hex");
        res
          .set("Cache-Control", "no-store")
          .json({ user, csrfToken: req.session.csrf });
      })
      .catch(next);
  });
  router.post(
    "/login",
    rateLimit({
      windowMs: 15 * 60000,
      // 30 per 15 min. Only a disposable NODE_ENV=test server (browser suites that
      // log in once per journey) may raise it; production always keeps 30.
      limit:
        process.env.NODE_ENV === "test" &&
        Number(process.env.GFL_TEST_LOGIN_RATE_LIMIT) > 30
          ? Number(process.env.GFL_TEST_LOGIN_RATE_LIMIT)
          : 30,
      standardHeaders: true,
      legacyHeaders: false,
    }),
    protectWrites,
    (req, res, next) => {
      (async () => {
        const parsed = credentials.safeParse(req.body);
        if (!parsed.success || Buffer.byteLength(parsed.data.password) > 72) {
          res.status(400).json({ error: "Email hoặc mật khẩu không hợp lệ." });
          return;
        }
        const { email, password } = parsed.data;
        const user = (
          await pool.query<Staff & { password_hash: string; active: boolean }>(
            "SELECT id, email, password_hash, active FROM gfl_users WHERE email=$1",
            [email.toLowerCase()],
          )
        ).rows[0];
        const valid = await bcrypt.compare(
          password,
          user?.password_hash || dummyHash,
        );
        if (!valid || !user?.active) {
          res.status(401).json({ error: "Email hoặc mật khẩu không đúng." });
          return;
        }
        await new Promise<void>((resolve, reject) =>
          req.session.regenerate((e) => (e ? reject(e) : resolve())),
        );
        req.session.userId = user.id;
        req.session.authExpiresAt = Date.now() + ttl * 1000;
        req.session.csrf = randomBytes(32).toString("hex");
        await new Promise<void>((resolve, reject) =>
          req.session.save((e) => (e ? reject(e) : resolve())),
        );
        res.json({
          user: { id: user.id, email: user.email },
          csrfToken: req.session.csrf,
        });
      })().catch(next);
    },
  );
  router.post("/logout", protectWrites, (req, res, next) => {
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie(cookieName, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: production,
      });
      res.sendStatus(204);
    });
  });
  return {
    middleware,
    router,
    protectWrites,
    requireStaff,
    close: () => store.close(),
  };
}
