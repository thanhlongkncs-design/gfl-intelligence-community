import { isSimulationTest } from "./simulationTransport.ts";
/** Shared process configuration and privacy-preserving operational logs. */
import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

const secretNames = [
  "VAPID_PRIVATE_KEY",
  "DATABASE_URL",
  "SESSION_SECRET",
  "GFL_SETTINGS_ENCRYPTION_KEY",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "HAPAG_LLOYD_CLIENT_ID",
  "HAPAG_LLOYD_CLIENT_SECRET",
  "HAPAG_LLOYD_SCHEDULES_CLIENT_ID",
  "HAPAG_LLOYD_SCHEDULES_CLIENT_SECRET",
  "HAPAG_LLOYD_PRICES_CLIENT_ID",
  "HAPAG_LLOYD_PRICES_CLIENT_SECRET",
  "HAPAG_LLOYD_TRACKING_CLIENT_ID",
  "HAPAG_LLOYD_TRACKING_CLIENT_SECRET",
];
export class ConfigurationError extends Error {
  readonly code = "CONFIG_INVALID";
  constructor(
    message: string,
    readonly setting?: string,
  ) {
    super(message);
  }
}
export function loadSecretFiles(env = process.env): void {
  for (const name of secretNames) {
    const file = env[`${name}_FILE`];
    if (!file) continue;
    if (env[name])
      throw new ConfigurationError(
        `${name}: use a value or a file, not both`,
        name,
      );
    try {
      const value = fs.readFileSync(file, "utf8").trim();
      if (!value) throw new Error();
      env[name] = value;
      // Subsequent application creation in tests must not reload the same binding.
      delete env[`${name}_FILE`];
    } catch {
      throw new ConfigurationError(
        `${name}_FILE could not be loaded`,
        `${name}_FILE`,
      );
    }
  }
}
export function validateEnvironment(role: "web" | "worker", env = process.env) {
  const fail = (name: string): never => {
    throw new ConfigurationError(`Invalid ${name}`, name);
  };
  const integer = (
    key: string,
    fallback: number,
    low: number,
    high: number,
  ) => {
    const raw = env[key];
    const value = raw === undefined || raw === "" ? fallback : Number(raw);
    if (!Number.isSafeInteger(value) || value < low || value > high) fail(key);
    return value;
  };
  const mode = env.GFL_APP_MODE || "operational",
    kind = env.GFL_DATA_MODE || "TEST";
  if (mode !== "operational" || (role === "worker" && mode !== "operational"))
    fail("GFL_APP_MODE");
  if (kind !== "TEST" && !(kind === "LIVE" && isSimulationTest(env)))
    fail("GFL_DATA_MODE");
  if (
    env.NODE_ENV &&
    !["development", "test", "production"].includes(env.NODE_ENV)
  )
    fail("NODE_ENV");
  if (env.TRUST_PROXY && !["0", "1"].includes(env.TRUST_PROXY))
    fail("TRUST_PROXY");
  for (const key of [
    "HAPAG_LLOYD_INTEGRATION_MODE",
    "HAPAG_LLOYD_SCHEDULES_MODE",
    "HAPAG_LLOYD_PRICES_MODE",
    "HAPAG_LLOYD_TRACKING_MODE",
  ]) {
    if (env[key] && !["MOCK", "LIVE"].includes(env[key]!.trim().toUpperCase()))
      fail(key);
    if (
      (mode === "demo" || kind === "TEST") &&
      env[key]?.trim().toUpperCase() === "LIVE"
    )
      throw new ConfigurationError(
        "LIVE carriers require operational mode with GFL_DATA_MODE=LIVE",
        key,
      );
  }
  if (mode === "operational") {
    try {
      const url = new URL(env.DATABASE_URL || "");
      if (
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        !url.hostname ||
        url.pathname.length < 2
      )
        fail("DATABASE_URL");
    } catch {
      fail("DATABASE_URL");
    }
    if (role === "web") {
      if (!env.SESSION_SECRET || env.SESSION_SECRET.trim().length < 32)
        fail("SESSION_SECRET");
      const origin = env.APP_ORIGIN || "http://localhost:3000";
      try {
        const url = new URL(origin);
        if (
          url.origin !== origin ||
          !["http:", "https:"].includes(url.protocol) ||
          (env.NODE_ENV === "production" && url.protocol !== "https:")
        )
          fail("APP_ORIGIN");
      } catch {
        fail("APP_ORIGIN");
      }
    }
  }
  integer("SESSION_TTL_SECONDS", 28800, 1, 604800);
  // Independent per API. The 60 s gap is the currently authorized minimum: a
  // shorter interval needs written carrier/account confirmation (plan D2).
  for (const product of ["SCHEDULES", "PRICES", "TRACKING"]) {
    const prefix = `HAPAG_LLOYD_${product}_`;
    const daily = integer(
      prefix + "DAILY_LIMIT",
      40,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    integer(prefix + "MIN_INTERVAL_MS", 60000, 60000, Number.MAX_SAFE_INTEGER);
    integer(
      prefix + "CACHE_TTL_MS",
      product === "SCHEDULES" ? 21600000 : product === "PRICES" ? 1800000 : 900000,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    if (env[prefix + "ALLOCATION"]) {
      const parts = env[prefix + "ALLOCATION"]!.split(",");
      const allocation: Record<string, number> = {};
      for (const part of parts) {
        const pair = /^(monitoring|reserve)\s*:\s*([0-9]+)$/.exec(
          part.trim().toLowerCase(),
        );
        if (!pair) return fail(prefix + "ALLOCATION");
        if (pair[1] in allocation) fail(prefix + "ALLOCATION");
        allocation[pair[1]] = Number(pair[2]);
      }
      if ((allocation.monitoring || 0) + (allocation.reserve || 0) > daily)
        fail(prefix + "ALLOCATION");
    }
  }
  if (
    env.AI_SELECTION_MODE &&
    !["AUTO", "MANUAL"].includes(env.AI_SELECTION_MODE.trim().toUpperCase())
  )
    fail("AI_SELECTION_MODE");
  for (const name of [
    "AI_TIMEOUT_MS",
    "AI_MAX_REQUESTS_PER_HOUR",
    "AI_MAX_INPUT_CHARS",
    "HAPAG_LLOYD_TIMEOUT_MS",
  ])
    integer(
      name,
      name.endsWith("TIMEOUT_MS")
        ? 20000
        : name === "AI_MAX_INPUT_CHARS"
          ? 40000
          : 60,
      1,
      name.endsWith("TIMEOUT_MS") ? 2147483647 : Number.MAX_SAFE_INTEGER,
    );
  if (
    env.HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS &&
    !["true", "false"].includes(
      env.HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS.trim().toLowerCase(),
    )
  )
    fail("HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS");
  if (
    env.HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS?.trim().toLowerCase() === "true" &&
    (mode !== "operational" || kind !== "LIVE")
  )
    fail("HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS");
  return {
    mode,
    kind,
    port: integer("PORT", 3000, 1, 65535),
    shutdownMs: integer("SHUTDOWN_GRACE_MS", 30000, 1000, 120000),
  };
}

const scope = new AsyncLocalStorage<{ requestId: string }>();
const errorCodes = new Set([
  "CONFIG_INVALID",
  "INTERNAL",
  "ECONNREFUSED",
  "EADDRINUSE",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "28P01",
  "57P01",
  "42P01",
  "23503",
  "23505",
  "23514",
  "53300",
  "57014",
  "LEASE_LOST",
  "BACKGROUND_LIVE_PROHIBITED",
  "MONITORING_ERROR",
  "MIGRATIONS_NOT_CURRENT",
]);
export function safeErrorCode(error: unknown): string {
  const value = (error as { code?: unknown })?.code;
  if (typeof value === "string" && errorCodes.has(value)) return value;
  const message = (error as Error)?.message;
  return errorCodes.has(message) ? message : "INTERNAL";
}
export function logEvent(event: string, fields: Record<string, unknown> = {}) {
  // Only fixed event names/metadata are logged. No request bodies, URLs, headers,
  // raw provider/SQL errors, emails, prompts, secrets or customer identifiers.
  const events = new Set([
    "http.completed",
    "auth.csrf_rejected",
    "runtime.ready",
    "runtime.failed",
    "runtime.stopping",
    "runtime.stopped",
    "runtime.forced_shutdown",
    "database.error",
    "worker.ready",
    "worker.stopped",
    "worker.job_failed",
    "worker.job_succeeded",
    "ai.attempt_failed",
  ]);
  const data: Record<string, unknown> = {
    time: new Date().toISOString(),
    event: events.has(event) ? event : "runtime.failed",
    requestId: scope.getStore()?.requestId || randomUUID(),
  };
  for (const key of ["status", "durationMs", "port", "attempt"])
    if (typeof fields[key] === "number" && Number.isFinite(fields[key]))
      data[key] = fields[key];
  const settings = new Set([
    ...secretNames,
    ...secretNames.map((n) => n + "_FILE"),
    "PORT",
    "FRONTEND_BUILD",
    "APP_ORIGIN",
    "GFL_APP_MODE",
    "GFL_DATA_MODE",
    "NODE_ENV",
    "TRUST_PROXY",
    "SESSION_TTL_SECONDS",
    "SHUTDOWN_GRACE_MS",
    "AI_SELECTION_MODE",
    "AI_TIMEOUT_MS",
    "AI_MAX_REQUESTS_PER_HOUR",
    "AI_MAX_INPUT_CHARS",
    "HAPAG_LLOYD_TIMEOUT_MS",
    "HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS",
    ...["SCHEDULES", "PRICES", "TRACKING"].flatMap((p) =>
      [
        "DAILY_LIMIT",
        "MIN_INTERVAL_MS",
        "CACHE_TTL_MS",
        "ALLOCATION",
        "MODE",
      ].map((k) => "HAPAG_LLOYD_" + p + "_" + k),
    ),
    "HAPAG_LLOYD_INTEGRATION_MODE",
  ]);
  if (settings.has(String(fields.setting))) data.setting = fields.setting;
  if (["web", "worker", "database", "ai"].includes(String(fields.component)))
    data.component = fields.component;
  // Fixed-vocabulary CSRF rejection diagnostics (never raw headers/values).
  if (event === "auth.csrf_rejected") {
    if (["ORIGIN_MISMATCH", "SESSION_CSRF_MISSING", "TOKEN_MISMATCH"].includes(String(fields.reason)))
      data.reason = fields.reason;
    for (const key of [
      "originPresent", "originMatches", "schemeMatches", "hostMatches",
      "cookiePresent", "sessionCsrfPresent", "tokenPresent", "forwardedProtoPresent", "forwardedHostPresent",
      "tunnelFallbackEnabled", "refererPresent", "refererMatches",
    ])
      if (typeof fields[key] === "boolean") data[key] = fields[key];
    for (const key of ["receivedOrigin", "configuredOrigin", "requestProtocol", "fetchSite"])
      if (typeof fields[key] === "string" && /^[A-Z0-9_:-]{1,40}$/.test(fields[key] as string))
        data[key] = fields[key];
  }
  if (["gemini", "openai", "anthropic"].includes(String(fields.provider)))
    data.provider = fields.provider;
  if (["SIGTERM", "SIGINT"].includes(String(fields.signal)))
    data.signal = fields.signal;
  if (errorCodes.has(String(fields.code))) data.code = fields.code;
  if (typeof fields.jobId === "string" && /^[a-f0-9-]{36}$/.test(fields.jobId))
    data.jobId = fields.jobId;
  if (
    typeof fields.route === "string" &&
    /^\/[a-zA-Z0-9/:_-]{0,150}$/.test(fields.route)
  )
    data.route = fields.route;
  if (
    ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(
      String(fields.method),
    )
  )
    data.method = fields.method;
  console.log(JSON.stringify(data));
}
export const requestLogging: RequestHandler = (req, res, next) => {
  const requestId = randomUUID(),
    started = performance.now();
  res.setHeader("X-Request-Id", requestId);
  scope.run({ requestId }, () => {
    res.once("finish", () =>
      scope.run({ requestId }, () =>
        logEvent("http.completed", {
          method: req.method,
          route:
            typeof req.route?.path === "string" ? req.route.path : undefined,
          status: res.statusCode,
          durationMs: Math.round(performance.now() - started),
        }),
      ),
    );
    next();
  });
};
