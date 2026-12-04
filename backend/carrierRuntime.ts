/**
 * Admin-managed Hapag-Lloyd runtime settings: per-product MOCK/LIVE, the customer account e-mail and
 * server-side credentials, persisted in PostgreSQL and layered over the environment.
 *
 * Invariants (each is covered by integration/carrierRuntimeSettings.test.ts):
 *  - Reading or saving settings never contacts a carrier; saving only changes what the NEXT explicit,
 *    reviewed carrier workflow would use. "Configured" is never "verified".
 *  - Secrets are accepted once, stored as AES-256-GCM ciphertext (key from the environment, bound to the
 *    row context) and are never returned, logged or placed in the audit trail.
 *  - Production keeps environment-only control; TEST data can never be switched to LIVE.
 *  - Only the allowlisted admin (GFL_CARRIER_ADMIN_EMAILS) may change anything; versions prevent stale overwrites.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "./db.ts";
import { ApiError } from "./operations.ts";
import type { Staff } from "./auth.ts";
import { canManageCarrierSettings } from "./carrierSettings.ts";
import { isSimulationTest } from "./simulationTransport.ts";
import { logEvent } from "./runtime.ts";
import type { CarrierCredentialScope, CarrierMode, CarrierProductId, CarrierRuntimeSettings as RuntimeSettingsView } from "../shared/carrierCore.ts";

export const CARRIER = "HLCU";
export type ProductId = CarrierProductId;
export type CredentialScope = CarrierCredentialScope;
export type Mode = CarrierMode;
export const PRODUCTS: ProductId[] = ["SCHEDULES", "PRICES", "TRACKING"];
export const SCOPES: CredentialScope[] = ["SHARED", ...PRODUCTS];

// --- effective environment ----------------------------------------------------------------------

interface Overrides {
  env: Record<string, string>;
  loadedAt: number;
}
let overrides: Overrides = { env: {}, loadedAt: 0 };

/** Environment value as the application should see it: persisted admin settings win, then process.env. */
export function runtimeEnv(name: string): string | undefined {
  return overrides.env[name] ?? process.env[name];
}
/** Whole effective environment (for policy checks that take an env object). */
export function runtimeEnvObject(): NodeJS.ProcessEnv {
  return { ...process.env, ...overrides.env };
}

/** Production stays environment-controlled: this screen cannot loosen what the deployment decided. */
export const settingsLocked = (env: NodeJS.ProcessEnv = process.env) => !isSimulationTest(env);

// --- credential encryption ----------------------------------------------------------------------

const FORMAT = 1;
function masterKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = env.GFL_SETTINGS_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  const key = Buffer.from(raw, "base64");
  // 32 random bytes, base64. Anything shorter is refused rather than silently weakened.
  return key.length >= 32 ? key : null;
}
export const credentialEncryptionAvailable = (env: NodeJS.ProcessEnv = process.env) => masterKey(env) !== null;

const context = (kind: string, scope: string, field: string) => `${CARRIER}:${kind}:${scope}:${field}`;
function fieldKey(key: Buffer, ctx: string) {
  return Buffer.from(hkdfSync("sha256", key, "gfl-carrier-credentials", ctx, 32));
}
/** Layout: format(1) | iv(12) | tag(16) | ciphertext. The row context is authenticated, so rows cannot be swapped. */
export function sealSecret(plain: string, key: Buffer, ctx: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", fieldKey(key, ctx), iv);
  cipher.setAAD(Buffer.from(ctx));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([FORMAT]), iv, cipher.getAuthTag(), body]);
}
export function openSecret(sealed: Buffer, key: Buffer, ctx: string): string {
  if (sealed[0] !== FORMAT) throw new Error("UNSUPPORTED_FORMAT");
  const decipher = createDecipheriv("aes-256-gcm", fieldKey(key, ctx), sealed.subarray(1, 13));
  decipher.setAAD(Buffer.from(ctx));
  decipher.setAuthTag(sealed.subarray(13, 29));
  return Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]).toString("utf8");
}

// --- reading + the override cache ---------------------------------------------------------------

interface RuntimeRow {
  schedules_mode: Mode | null;
  prices_mode: Mode | null;
  tracking_mode: Mode | null;
  account_email: string | null;
  background_monitoring: boolean | null;
  version: number;
  updated_at: Date;
}
interface CredentialRow {
  scope: CredentialScope;
  client_id_enc: Buffer;
  client_secret_enc: Buffer;
  version: number;
  updated_at: Date;
}
async function readRuntimeRow(db: Pool | PoolClient, kind: string): Promise<RuntimeRow | undefined> {
  return (
    await db.query<RuntimeRow>(
      "SELECT schedules_mode,prices_mode,tracking_mode,account_email,background_monitoring,version,updated_at FROM gfl_carrier_runtime_settings WHERE carrier_code=$1 AND data_kind=$2",
      [CARRIER, kind],
    )
  ).rows[0];
}
async function readCredentialRows(db: Pool | PoolClient, kind: string): Promise<CredentialRow[]> {
  return (
    await db.query<CredentialRow>(
      "SELECT scope,client_id_enc,client_secret_enc,version,updated_at FROM gfl_carrier_credentials WHERE carrier_code=$1 AND data_kind=$2",
      [CARRIER, kind],
    )
  ).rows;
}

/**
 * Builds the environment overlay. Credential precedence is: stored product > stored shared > environment,
 * so a stored shared pair also replaces product-specific values from the environment (no hidden mixing).
 */
function buildOverlay(row: RuntimeRow | undefined, credentials: Map<CredentialScope, { id: string; secret: string }>) {
  const env: Record<string, string> = {};
  if (row?.schedules_mode) env.HAPAG_LLOYD_SCHEDULES_MODE = row.schedules_mode;
  if (row?.prices_mode) env.HAPAG_LLOYD_PRICES_MODE = row.prices_mode;
  if (row?.tracking_mode) env.HAPAG_LLOYD_TRACKING_MODE = row.tracking_mode;
  if (row?.account_email) env.HAPAG_LLOYD_CUSTOMER_IDENTIFIER = row.account_email;
  // Admin choice for background LIVE monitoring overrides the deployment default (NULL = follow it).
  if (typeof row?.background_monitoring === "boolean") env.MONITOR_LIVE_ENABLED = String(row.background_monitoring);
  const shared = credentials.get("SHARED");
  if (shared) {
    env.HAPAG_LLOYD_CLIENT_ID = shared.id;
    env.HAPAG_LLOYD_CLIENT_SECRET = shared.secret;
  }
  for (const product of PRODUCTS) {
    const own = credentials.get(product) ?? shared;
    if (!own) continue;
    env[`HAPAG_LLOYD_${product}_CLIENT_ID`] = own.id;
    env[`HAPAG_LLOYD_${product}_CLIENT_SECRET`] = own.secret;
  }
  return env;
}
function decryptAll(kind: string, rows: CredentialRow[], key: Buffer | null) {
  const out = new Map<CredentialScope, { id: string; secret: string }>();
  let failed = false;
  for (const row of rows) {
    if (!key) {
      failed = true;
      continue;
    }
    try {
      out.set(row.scope, {
        id: openSecret(row.client_id_enc, key, context(kind, row.scope, "id")),
        secret: openSecret(row.client_secret_enc, key, context(kind, row.scope, "secret")),
      });
    } catch {
      failed = true; // wrong key or tampered row: fail closed, fall back to the environment
    }
  }
  return { out, failed };
}

let decryptionProblem = false;
let refreshing: Promise<void> | undefined;
/** Refreshes the web process cache. A forced refresh after a save must read after any older refresh. */
export async function refreshRuntimeOverrides(pool: Pool, kind: string, maxAgeMs = 1000, force = false) {
  if (settingsLocked()) {
    overrides = { env: {}, loadedAt: Date.now() };
    decryptionProblem = false;
    return;
  }
  while (refreshing) await refreshing;
  if (!force && Date.now() - overrides.loadedAt < maxAgeMs) return;
  refreshing = (async () => {
    const [row, credentialRows] = await Promise.all([readRuntimeRow(pool, kind), readCredentialRows(pool, kind)]);
    const { out, failed } = decryptAll(kind, credentialRows, masterKey());
    decryptionProblem = failed;
    if (failed) logEvent("runtime.failed", { component: "web", code: "CONFIG_INVALID", setting: "GFL_SETTINGS_ENCRYPTION_KEY" });
    overrides = { env: buildOverlay(row, out), loadedAt: Date.now() };
  })();
  try {
    await refreshing;
  } finally {
    refreshing = undefined;
  }
}
/** Test seam: forget the overlay (a restart starts empty and reloads from PostgreSQL). */
export function resetRuntimeOverridesForTests() {
  overrides = { env: {}, loadedAt: 0 };
  decryptionProblem = false;
}

// --- status for the Settings screen (never contains a secret) -----------------------------------

const asMode = (v: string | undefined): Mode => (v?.trim().toUpperCase() === "LIVE" ? "LIVE" : "MOCK");
const environmentMode = (product: ProductId): Mode =>
  asMode(process.env[`HAPAG_LLOYD_${product}_MODE`] || (product === "TRACKING" ? "" : process.env.HAPAG_LLOYD_INTEGRATION_MODE));


function credentialPair(scope: CredentialScope, env: NodeJS.ProcessEnv) {
  const prefix = scope === "SHARED" ? "HAPAG_LLOYD" : `HAPAG_LLOYD_${scope}`;
  const id = env[`${prefix}_CLIENT_ID`]?.trim();
  const secret = env[`${prefix}_CLIENT_SECRET`]?.trim();
  return id && secret ? { id, secret } : undefined;
}

const hasEnvCredentials = (scope: CredentialScope) => Boolean(credentialPair(scope, process.env));

/** Resolve a complete pair from one scope. A partial override cannot borrow the other half. */
export function resolveCarrierCredentials(product: ProductId, env = runtimeEnvObject()) {
  return credentialPair(product, env) ?? credentialPair("SHARED", env);
}

const validAccount = (value: string | undefined) =>
  z.email().safeParse(value ?? "").success && !(value ?? "").toLowerCase().endsWith(".demo");

function liveBlocker(kind: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (kind !== "LIVE" || env.GFL_DATA_MODE !== "LIVE")
    return "Dữ liệu TEST không được chuyển sang hãng LIVE. Chỉ Owner cấu hình môi trường LIVE riêng.";
  if ((env.GFL_APP_MODE || "operational") !== "operational") return "Chỉ chế độ operational được dùng hãng LIVE.";
  return undefined;
}

export async function runtimeSettingsView(pool: Pool, kind: string): Promise<RuntimeSettingsView> {
  const [row, credentialRows] = await Promise.all([readRuntimeRow(pool, kind), readCredentialRows(pool, kind)]);
  const locked = settingsLocked();
  const blocker = liveBlocker(kind);
  const stored = { SCHEDULES: row?.schedules_mode ?? null, PRICES: row?.prices_mode ?? null, TRACKING: row?.tracking_mode ?? null };
  const storedScopes = new Map(credentialRows.map((c) => [c.scope, c]));
  const account = locked ? null : row?.account_email ?? null;
  const envAccount = process.env.HAPAG_LLOYD_CUSTOMER_IDENTIFIER?.trim() || null;
  return {
    locked,
    lockedReason: locked ? "Production: cấu hình hãng tàu chỉ đổi bằng biến môi trường của deployment." : undefined,
    version: row?.version ?? 0,
    updatedAt: row?.updated_at?.toISOString() ?? null,
    encryptionAvailable: credentialEncryptionAvailable(),
    credentialProblem: decryptionProblem,
    liveAllowed: !blocker,
    liveBlocker: blocker,
    modes: PRODUCTS.map((id) => ({
      id,
      stored: locked ? null : stored[id],
      environment: environmentMode(id),
      effective: asMode(runtimeEnv(`HAPAG_LLOYD_${id}_MODE`) || (id === "TRACKING" ? "" : runtimeEnv("HAPAG_LLOYD_INTEGRATION_MODE"))),
      source: !locked && stored[id] ? "SETTINGS" : "ENVIRONMENT",
    })),
    backgroundMonitoring: {
      stored: locked ? null : row?.background_monitoring ?? null,
      environment: process.env.MONITOR_LIVE_ENABLED?.trim().toLowerCase() === "true",
      effective: runtimeEnv("MONITOR_LIVE_ENABLED")?.trim().toLowerCase() === "true",
      source: !locked && typeof row?.background_monitoring === "boolean" ? "SETTINGS" : "ENVIRONMENT",
    },
    account: {
      stored: account,
      effective: runtimeEnv("HAPAG_LLOYD_CUSTOMER_IDENTIFIER")?.trim() || null,
      source: account ? "SETTINGS" : envAccount ? "ENVIRONMENT" : "NONE",
    },
    credentials: SCOPES.map((scope) => {
      const row = locked ? undefined : storedScopes.get(scope);
      return {
        scope,
        configured: Boolean(row) || hasEnvCredentials(scope),
        source: row ? "SETTINGS" : hasEnvCredentials(scope) ? "ENVIRONMENT" : "NONE",
        version: row?.version ?? 0,
        updatedAt: row?.updated_at.toISOString() ?? null,
      };
    }),
  };
}

// --- writes (admin only) -----------------------------------------------------------------------

function requireAdmin(staff: Staff) {
  if (!canManageCarrierSettings(staff))
    throw new ApiError(403, "Chỉ quản trị được chỉ định mới được thay đổi tích hợp hãng tàu.");
}
function requireEditable() {
  if (settingsLocked())
    throw new ApiError(409, "Production: cấu hình hãng tàu chỉ đổi bằng biến môi trường của deployment.");
}
const modeField = z.enum(["MOCK", "LIVE"]).nullable();
const runtimeInput = z
  .object({
    version: z.number().int().min(0),
    schedulesMode: modeField,
    pricesMode: modeField,
    trackingMode: modeField,
    accountEmail: z.string().trim().toLowerCase().max(254).pipe(z.email()).nullable(),
    /** Optional for older clients: omitted = keep the stored value. */
    backgroundMonitoring: z.boolean().nullable().optional(),
  })
  .strict();

/** Persists modes + account. Validation uses the settings as they WILL be (stored over environment). */
export async function saveRuntimeSettings(pool: Pool, staff: Staff, kind: string, raw: unknown) {
  requireAdmin(staff);
  requireEditable();
  const input = runtimeInput.parse(raw);
  const requested: Record<ProductId, Mode | null> = {
    SCHEDULES: input.schedulesMode,
    PRICES: input.pricesMode,
    TRACKING: input.trackingMode,
  };
  const touchesLive = PRODUCTS.filter((p) => requested[p] === "LIVE");
  const blocker = liveBlocker(kind);
  if (touchesLive.length && blocker) throw new ApiError(409, blocker);
  if (input.backgroundMonitoring === true && blocker)
    throw new ApiError(409, "Kiểm tra nền LIVE chỉ dùng cho dữ liệu LIVE; dữ liệu TEST luôn kiểm tra bằng MOCK.");
  if (input.accountEmail && !validAccount(input.accountEmail))
    throw new ApiError(409, "Email tài khoản Hapag-Lloyd không hợp lệ.");
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`carrier-runtime:${CARRIER}:${kind}`]);
    const current = await readRuntimeRow(db, kind);
    const background = input.backgroundMonitoring === undefined ? current?.background_monitoring ?? null : input.backgroundMonitoring;
    if ((current?.version ?? 0) !== input.version)
      throw new ApiError(409, "Cài đặt đã thay đổi ở cửa sổ khác. Tải lại trạng thái rồi thử lại.");
    const credentialRows = await readCredentialRows(db, kind);
    const { out: stored } = decryptAll(kind, credentialRows, masterKey());
    // LIVE needs credentials that can actually be used (decrypted or complete environment pair).
    for (const product of touchesLive) {
      const hasCredentials =
        stored.has(product) || stored.has("SHARED") || resolveCarrierCredentials(product, process.env);
      if (!hasCredentials)
        throw new ApiError(409, `${label(product)} chưa có credentials dùng được trên server; kiểm tra khóa hoặc nhập lại credentials trước khi chọn LIVE.`);
    }
    const account = input.accountEmail ?? process.env.HAPAG_LLOYD_CUSTOMER_IDENTIFIER?.trim();
    if (touchesLive.includes("PRICES") && !validAccount(account))
      throw new ApiError(409, "Prices LIVE cần email tài khoản Hapag-Lloyd hợp lệ.");
    await db.query(
      `INSERT INTO gfl_carrier_runtime_settings(carrier_code,data_kind,schedules_mode,prices_mode,tracking_mode,account_email,background_monitoring,version,updated_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(carrier_code,data_kind) DO UPDATE SET
       schedules_mode=EXCLUDED.schedules_mode,prices_mode=EXCLUDED.prices_mode,tracking_mode=EXCLUDED.tracking_mode,
       account_email=EXCLUDED.account_email,background_monitoring=EXCLUDED.background_monitoring,
       version=EXCLUDED.version,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
      [CARRIER, kind, input.schedulesMode, input.pricesMode, input.trackingMode, input.accountEmail, background, (current?.version ?? 0) + 1, staff.id],
    );
    await db.query(
      "INSERT INTO gfl_carrier_setting_events(carrier_code,data_kind,actor_id,action,detail) VALUES($1,$2,$3,'RUNTIME',$4)",
      [
        CARRIER,
        kind,
        staff.id,
        JSON.stringify({
          before: { SCHEDULES: current?.schedules_mode ?? null, PRICES: current?.prices_mode ?? null, TRACKING: current?.tracking_mode ?? null },
          after: requested,
          accountChanged: (current?.account_email ?? null) !== input.accountEmail,
          backgroundMonitoring: { before: current?.background_monitoring ?? null, after: background },
        }),
      ],
    );
  });
  await refreshRuntimeOverrides(pool, kind, 0, true);
}

const label = (product: ProductId) => ({ SCHEDULES: "Lịch tàu", PRICES: "Prices API", TRACKING: "Tracking" })[product];
const credentialInput = z
  .object({
    scope: z.enum(["SHARED", "SCHEDULES", "PRICES", "TRACKING"]),
    version: z.number().int().min(0),
    clientId: z.string().trim().min(1).max(200),
    clientSecret: z.string().min(1).max(400),
  })
  .strict()
  .refine((v) => !/[\u0000-\u001f\u007f\s]/.test(v.clientId + v.clientSecret), {
    message: "Credentials không được chứa khoảng trắng hoặc ký tự điều khiển.",
  });

/** Stores a credential pair for one scope. The pair is write-only: nothing in any response contains it. */
export async function saveCredentials(pool: Pool, staff: Staff, kind: string, raw: unknown) {
  requireAdmin(staff);
  requireEditable();
  const input = credentialInput.parse(raw);
  if (kind !== "LIVE") throw new ApiError(409, "Dữ liệu TEST không lưu credentials hãng tàu.");
  const key = masterKey();
  if (!key)
    throw new ApiError(409, "Server chưa có GFL_SETTINGS_ENCRYPTION_KEY nên chưa thể lưu credentials an toàn.");
  const idCipher = sealSecret(input.clientId, key, context(kind, input.scope, "id"));
  const secretCipher = sealSecret(input.clientSecret, key, context(kind, input.scope, "secret"));
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`carrier-credentials:${CARRIER}:${kind}:${input.scope}`]);
    const current = (
      await db.query("SELECT version FROM gfl_carrier_credentials WHERE carrier_code=$1 AND data_kind=$2 AND scope=$3", [CARRIER, kind, input.scope])
    ).rows[0];
    if ((current?.version ?? 0) !== input.version)
      throw new ApiError(409, "Credentials đã thay đổi ở cửa sổ khác. Tải lại trạng thái rồi thử lại.");
    await db.query(
      `INSERT INTO gfl_carrier_credentials(carrier_code,data_kind,scope,client_id_enc,client_secret_enc,version,updated_by)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(carrier_code,data_kind,scope) DO UPDATE SET
       client_id_enc=EXCLUDED.client_id_enc,client_secret_enc=EXCLUDED.client_secret_enc,version=EXCLUDED.version,
       updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
      [CARRIER, kind, input.scope, idCipher, secretCipher, (current?.version ?? 0) + 1, staff.id],
    );
    // The trail records THAT a scope changed and a non-reversible fingerprint, never the value.
    await db.query(
      "INSERT INTO gfl_carrier_setting_events(carrier_code,data_kind,actor_id,action,detail) VALUES($1,$2,$3,'CREDENTIALS',$4)",
      [CARRIER, kind, staff.id, JSON.stringify({ scope: input.scope, fingerprint: createHash("sha256").update(`${kind}:${input.scope}:${input.clientId}`).digest("hex").slice(0, 8) })],
    );
  });
  await refreshRuntimeOverrides(pool, kind, 0, true);
}
