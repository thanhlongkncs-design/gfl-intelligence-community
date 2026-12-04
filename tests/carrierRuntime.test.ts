import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { credentialEncryptionAvailable, openSecret, refreshRuntimeOverrides, resetRuntimeOverridesForTests, runtimeEnv, sealSecret } from "../backend/carrierRuntime.ts";

const key = randomBytes(32);
const ctx = "HLCU:LIVE:SHARED:secret";

test("credential sealing: round trip, random IV, and the row context is authenticated", () => {
  const a = sealSecret("SYNTHETIC-SECRET", key, ctx);
  const b = sealSecret("SYNTHETIC-SECRET", key, ctx);
  assert.notDeepEqual(a, b, "a fresh IV per write");
  assert.equal(openSecret(a, key, ctx), "SYNTHETIC-SECRET");
  assert.ok(!a.toString("utf8").includes("SYNTHETIC-SECRET"));
  assert.throws(() => openSecret(a, key, "HLCU:LIVE:PRICES:secret"), "ciphertext cannot be moved to another scope");
  assert.throws(() => openSecret(a, randomBytes(32), ctx), "wrong key");
  const tampered = Buffer.from(a);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => openSecret(tampered, key, ctx), "tampered ciphertext");
  assert.throws(() => openSecret(Buffer.from([9, ...a.subarray(1)]), key, ctx), "unknown format");
});

test("credential storage needs a real 32-byte key; shorter keys are refused, never padded", () => {
  assert.equal(credentialEncryptionAvailable({ GFL_SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString("base64") }), true);
  assert.equal(credentialEncryptionAvailable({ GFL_SETTINGS_ENCRYPTION_KEY: randomBytes(16).toString("base64") }), false);
  assert.equal(credentialEncryptionAvailable({ GFL_SETTINGS_ENCRYPTION_KEY: "" }), false);
  assert.equal(credentialEncryptionAvailable({}), false);
});

test("a forced refresh after a save reads after an in-flight older snapshot", async () => {
  resetRuntimeOverridesForTests();
  let mode = "MOCK";
  let reads = 0;
  let release!: () => void;
  const oldSnapshot = new Promise<void>(resolve => { release = resolve; });
  const db = {
    query: async (sql: string) => {
      if (sql.includes("FROM gfl_carrier_credentials")) return { rows: [] };
      const snapshot = mode;
      if (++reads === 1) await oldSnapshot;
      return { rows: [{ prices_mode: snapshot }] };
    },
  } as unknown as Pool;
  const first = refreshRuntimeOverrides(db, "LIVE");
  try {
    mode = "LIVE";
    const afterSave = refreshRuntimeOverrides(db, "LIVE", 0, true);
    assert.equal(reads, 1, "the save waits for the older reader");
    release();
    await Promise.all([first, afterSave]);
    assert.equal(reads, 2);
    assert.equal(runtimeEnv("HAPAG_LLOYD_PRICES_MODE"), "LIVE");
  } finally {
    release();
    await first;
    resetRuntimeOverridesForTests();
  }
});
