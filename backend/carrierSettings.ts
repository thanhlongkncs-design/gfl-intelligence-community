import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "./db.ts";
import { ApiError } from "./operations.ts";
import type { Staff } from "./auth.ts";
import type { CarrierIntegrationSettings } from "../shared/carrierCore.ts";
import type { HapagLloydCarrierAdapter } from "./carriers/hapagLloydCarrierAdapter.ts";
import type { HapagLloydTrackingAdapter } from "./carriers/hapagLloydTrackingAdapter.ts";
import { resolveCarrierCredentials, runtimeEnvObject, runtimeSettingsView } from "./carrierRuntime.ts";

const value = (env: NodeJS.ProcessEnv, key: string) => env[key]?.trim() || "";
export function canManageCarrierSettings(staff: Staff, env = process.env) {
  const emails = value(env, "GFL_CARRIER_ADMIN_EMAILS")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  // A malformed allowlist fails closed, never grants a partially parsed role.
  return (
    emails.length > 0 &&
    emails.every((email) => z.email().safeParse(email).success) &&
    emails.includes(staff.email.toLowerCase())
  );
}

/** Deployment authorization is deliberately separate from persisted operator consent. */
export function quotationPrerequisites(env: NodeJS.ProcessEnv = runtimeEnvObject()) {
  const pricesMode =
    value(env, "HAPAG_LLOYD_PRICES_MODE") ||
    value(env, "HAPAG_LLOYD_INTEGRATION_MODE") ||
    "MOCK";
  const account = value(env, "HAPAG_LLOYD_CUSTOMER_IDENTIFIER");
  const accountConfigured =
    z.email().safeParse(account).success &&
    !account.toLowerCase().endsWith(".demo");
  const credentialsConfigured = Boolean(resolveCarrierCredentials("PRICES", env));
  const environmentAuthorized =
    (env.GFL_APP_MODE || "operational") === "operational" &&
    env.GFL_DATA_MODE === "LIVE" &&
    env.NODE_ENV !== "production" &&
    value(env, "HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS").toLowerCase() === "true";
  const blockers: string[] = [];
  if (env.GFL_DATA_MODE !== "LIVE")
    blockers.push(
      "Môi trường TEST không được tạo Quotation LIVE. Chỉ Owner được cấu hình môi trường LIVE riêng.",
    );
  if (env.NODE_ENV === "production")
    blockers.push(
      "Tạo Quotation LIVE bị khóa trên production; màn hình này không thể mở khóa.",
    );
  if (!environmentAuthorized && !blockers.length)
    blockers.push(
      "Runtime chưa được Owner cho phép tạo Quotation LIVE (HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS).",
    );
  if (pricesMode.toUpperCase() !== "LIVE")
    blockers.push(
      "Prices API đang ở MOCK. Owner cần cấu hình Prices LIVE trong runtime được phê duyệt.",
    );
  if (!credentialsConfigured)
    blockers.push(
      "Chưa cấu hình đủ credentials Prices trên server. Liên hệ quản trị; không gửi khóa qua giao diện.",
    );
  if (!accountConfigured)
    blockers.push(
      "Chưa cấu hình email tài khoản Hapag-Lloyd hợp lệ trên server.",
    );
  return {
    environmentAuthorized,
    blockers,
    accountConfigured,
    account,
    credentialsConfigured,
  };
}

export async function readCarrierSetting(db: Pool | PoolClient, kind: string) {
  const row = (
    await db.query(
      "SELECT live_quotations_enabled,version,updated_at FROM gfl_carrier_settings WHERE carrier_code=$1 AND data_kind=$2",
      ["HLCU", kind],
    )
  ).rows[0];
  return {
    storedEnabled: row?.live_quotations_enabled === true,
    version: row?.version || 0,
    updatedAt: row?.updated_at?.toISOString() || null,
  };
}

export async function effectiveLiveQuotations(
  db: Pool,
  kind: string,
  env: NodeJS.ProcessEnv = runtimeEnvObject(),
) {
  const requirements = quotationPrerequisites(env);
  // Always read current shared state. No per-process cache or environment overwrite of consent.
  const setting = await readCarrierSetting(db, kind);
  return {
    ...setting,
    ...requirements,
    effectiveEnabled:
      kind === "LIVE" &&
      setting.storedEnabled &&
      requirements.blockers.length === 0,
  };
}

export async function saveCarrierSetting(
  pool: Pool,
  staff: Staff,
  kind: string,
  raw: unknown,
) {
  if (!canManageCarrierSettings(staff))
    throw new ApiError(
      403,
      "Chỉ quản trị được chỉ định mới được thay đổi tích hợp hãng tàu.",
    );
  const input = z
    .object({ enabled: z.boolean(), version: z.number().int().min(0) })
    .strict()
    .parse(raw);
  const requirements = quotationPrerequisites();
  if (input.enabled && kind !== "LIVE")
    throw new ApiError(409, "Dữ liệu TEST không được bật Quotation LIVE.");
  if (input.enabled && requirements.blockers.length)
    throw new ApiError(409, requirements.blockers.join(" "));
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `carrier-settings:HLCU:${kind}`,
    ]);
    const current = await readCarrierSetting(db, kind);
    if (current.version !== input.version)
      throw new ApiError(
        409,
        "Cài đặt đã thay đổi ở cửa sổ khác. Tải lại trạng thái rồi thử lại.",
      );
    await db.query(
      `INSERT INTO gfl_carrier_settings(carrier_code,data_kind,live_quotations_enabled,version,updated_by)
      VALUES('HLCU',$1,$2,$3,$4) ON CONFLICT(carrier_code,data_kind) DO UPDATE SET
      live_quotations_enabled=EXCLUDED.live_quotations_enabled,version=EXCLUDED.version,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
      [kind, input.enabled, current.version + 1, staff.id],
    );
  });
}

/** Reads local status/evidence only: visiting Settings never probes a carrier. */
export async function carrierIntegrationSettings(
  pool: Pool,
  staff: Staff,
  kind: "TEST" | "LIVE",
  adapter: HapagLloydCarrierAdapter,
  tracking: HapagLloydTrackingAdapter,
): Promise<CarrierIntegrationSettings> {
  const policy = await effectiveLiveQuotations(pool, kind);
  const status = adapter.getStatus();
  const usage = adapter.getLiveQuotaUsage();
  const lastTracking = (
    await pool.query(
      `SELECT http_status,outcome,received_at FROM gfl_tracking_refreshes
    WHERE data_kind=$1 AND source_mode=$2 AND config_fingerprint=$3 ORDER BY received_at DESC,id DESC LIMIT 1`,
      [kind, tracking.mode, tracking.fingerprint],
    )
  ).rows[0];
  const products: CarrierIntegrationSettings["products"] = (
    ["SCHEDULES", "PRICES"] as const
  ).map((id) => {
    const endpoint =
      id === "PRICES"
        ? status.pricesIntegration!
        : status.schedulesIntegration!;
    return {
      id,
      label: id === "PRICES" ? "Prices API" : "Lịch tàu",
      mode: endpoint.mode,
      credentialsConfigured: Boolean(endpoint.credentialsConfigured),
      state:
        endpoint.mode === "MOCK"
          ? "MOCK"
          : !endpoint.credentialsConfigured
            ? "UNCONFIGURED"
            : endpoint.liveVerifiedRuntime
              ? "VERIFIED"
              : endpoint.lastErrorMessageVi
                ? "UNAVAILABLE"
                : "UNVERIFIED",
      lastVerifiedAt: endpoint.lastVerifiedAt,
      quota: id === "PRICES" ? usage.prices! : usage.schedules!,
    };
  });
  products.push({
    id: "TRACKING",
    label: "Tracking · DCSA Track & Trace",
    mode: tracking.mode,
    credentialsConfigured: tracking.credentialsConfigured,
    state:
      tracking.mode === "MOCK"
        ? "MOCK"
        : !tracking.credentialsConfigured
          ? "UNCONFIGURED"
          : lastTracking?.http_status === 200 &&
              lastTracking?.outcome === "COMPLETE"
            ? "VERIFIED"
            : lastTracking &&
                ![200, 204, 404].includes(lastTracking.http_status)
              ? "UNAVAILABLE"
              : "UNVERIFIED",
    lastVerifiedAt:
      lastTracking?.http_status === 200 && lastTracking?.outcome === "COMPLETE"
        ? lastTracking.received_at.toISOString()
        : undefined,
    quota: tracking.getUsage(),
  });
  const quotation = adapter.getQuotationVerification();
  const canManage = canManageCarrierSettings(staff);
  const runtime = await runtimeSettingsView(pool, kind);
  return {
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    dataKind: kind,
    observedAt: new Date().toISOString(),
    account: {
      configured: policy.accountConfigured,
      identifier: canManage ? policy.account || null : null,
    },
    runtime: canManage ? runtime : { ...runtime, account: { ...runtime.account, stored: null, effective: null } },
    products,
    quotation: {
      storedEnabled: policy.storedEnabled,
      effectiveEnabled: policy.effectiveEnabled,
      version: policy.version,
      canManage,
      environmentAuthorized: policy.environmentAuthorized,
      blockers: policy.blockers,
      entitlement: quotation.state,
      lastVerifiedAt: quotation.lastVerifiedAt,
      updatedAt: policy.updatedAt,
    },
  };
}
