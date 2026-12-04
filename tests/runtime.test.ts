import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadSecretFiles,
  validateEnvironment,
  logEvent,
  safeErrorCode,
} from "../backend/runtime.ts";

const configuration = () => ({
  GFL_APP_MODE: "operational",
  GFL_DATA_MODE: "TEST",
  DATABASE_URL: "postgres://synthetic:synthetic@127.0.0.1/pilot_test",
  SESSION_SECRET: "synthetic-session-secret-32-characters",
  APP_ORIGIN: "http://localhost:3000",
});
test("B5 environment validation refuses invalid settings without reflecting secret values", () => {
  assert.equal(validateEnvironment("web", configuration()).kind, "TEST");
  assert.doesNotThrow(() => validateEnvironment("web", {
    ...configuration(),
    AI_SELECTION_MODE: "manual",
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "FALSE",
    HAPAG_LLOYD_PRICES_ALLOCATION: "Monitoring: 10, Reserve: 5",
  }));
  for (const settings of [
    { PORT: "NaN" },
    { PORT: "70000" },
    { SHUTDOWN_GRACE_MS: "-1" },
    { TRUST_PROXY: "true" },
    { GFL_DATA_MODE: "TYPO" },
    { GFL_APP_MODE: "unknown" },
    { DATABASE_URL: "super-secret-invalid-url" },
    { SESSION_SECRET: "super-secret-short" },
    { APP_ORIGIN: "https://user:password@host.test" },
    { NODE_ENV: "production", APP_ORIGIN: "http://host.test" },
    { HAPAG_LLOYD_PRICES_MODE: "LIVVE" },
    { HAPAG_LLOYD_PRICES_MODE: "LIVE" },
    { HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "true" },
    { HAPAG_LLOYD_PRICES_ALLOCATION: "monitoring:30,reserve:30" },
    { HAPAG_LLOYD_PRICES_ALLOCATION: "reserve:2,reserve:2" },
    { HAPAG_LLOYD_PRICES_DAILY_LIMIT: "0" },
    // B2: a gap shorter than the authorized 60 s needs written carrier confirmation (D2).
    { HAPAG_LLOYD_PRICES_MIN_INTERVAL_MS: "15000" },
    { HAPAG_LLOYD_SCHEDULES_MIN_INTERVAL_MS: "0" },
    { HAPAG_LLOYD_TRACKING_MIN_INTERVAL_MS: "59999" },
    { AI_SELECTION_MODE: "unknown" },
  ]) {
    assert.throws(
      () => validateEnvironment("web", { ...configuration(), ...settings }),
      (error) => {
        assert.ok(!String(error).includes("super-secret"));
        assert.ok(!String(error).includes("user:password"));
        return true;
      },
    );
  }
  // Per-API limits are independent; raising one daily limit never touches the others.
  assert.doesNotThrow(() =>
    validateEnvironment("web", {
      ...configuration(),
      HAPAG_LLOYD_PRICES_DAILY_LIMIT: "800",
      HAPAG_LLOYD_SCHEDULES_MIN_INTERVAL_MS: "120000",
      HAPAG_LLOYD_TRACKING_DAILY_LIMIT: "10",
    }),
  );
  assert.throws(() => validateEnvironment("worker", { GFL_APP_MODE: "demo" }));
  assert.doesNotThrow(() =>
    validateEnvironment("worker", {
      ...configuration(),
      SESSION_SECRET: undefined,
    }),
  );
});
test("B5 file bindings and allowlisted structured logs never expose payloads or credentials", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gfl-runtime-"));
  try {
    const file = path.join(directory, "secret");
    fs.writeFileSync(file, "private-file-value\n", { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_FILE: file };
    loadSecretFiles(env);
    assert.equal(env.SESSION_SECRET, "private-file-value");
    assert.throws(
      () =>
        loadSecretFiles({
          SESSION_SECRET: "inline-secret",
          SESSION_SECRET_FILE: file,
        }),
      /use a value or a file/,
    );
    assert.throws(
      () =>
        loadSecretFiles({
          SESSION_SECRET_FILE: path.join(directory, "missing-sensitive-path"),
        }),
      (error) => !String(error).includes("missing-sensitive-path"),
    );
    const output: string[] = [];
    const previous = console.log;
    console.log = (s) => output.push(s);
    try {
      logEvent("http.completed", {
        status: 500,
        method: "POST",
        route: "/?secret=private",
        password: "private",
        message: "customer@example.test",
        code: "private",
        headers: { authorization: "private" },
        body: "private",
        url: "postgres://private",
      });
      logEvent("private-customer-name", {
        component: "web",
        code: safeErrorCode(new Error("private")),
      });
    } finally {
      console.log = previous;
    }
    assert.ok(!output.join("").includes("private"));
    assert.ok(!output.join("").includes("customer@example.test"));
    for (const line of output) {
      const row = JSON.parse(line);
      assert.match(row.requestId, /^[a-f0-9-]{36}$/);
      assert.ok(row.time);
    }
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});
