/**
 * Per-user watch settings (stored in `gfl_watch_subscriptions.settings`) and the price-request
 * fingerprint of an option watch (stored in `baseline.request`). Plain validation, no schema
 * library, so the same rules run in the browser and on the server.
 */

export const INTERVAL_MINUTES = [15, 30, 60, 120, 180, 360, 720, 1440] as const;
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 10080;
export const PRICE_ALERT_MODES = ['ALL_CHANGES', 'PERCENT_THRESHOLD', 'STATUS_ONLY'] as const;
export type PriceAlertMode = typeof PRICE_ALERT_MODES[number];
export const CUTOFF_CATEGORIES = ['SI', 'VGM', 'CY', 'DG', 'OTHER'] as const;
export type CutoffCategory = typeof CUTOFF_CATEGORIES[number];
export const REMINDER_HOURS = [48, 24, 12, 6, 4, 2, 1] as const;
export function formatWatchDuration(minutes: number): string {
  if (!Number.isInteger(minutes) || minutes <= 0) return 'Chưa chọn chu kỳ';
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return [hours ? `${hours} giờ` : '', rest ? `${rest} phút` : ''].filter(Boolean).join(' ');
}
export interface WatchMonitoringInfo {
  dataKind: string;
  liveEnabled: boolean;
  schedulerEnabled: boolean;
  sharedIntervalMinutes?: number;
  active?: boolean;
  subscriptionActive?: boolean;
}
export const PUSH_CATEGORIES = ['price', 'deadline', 'schedule', 'system'] as const;
export type PushCategory = typeof PUSH_CATEGORIES[number];
export interface PushPreferences { enabled: boolean; categories: Record<PushCategory, boolean> }
export const DEFAULT_PUSH_PREFERENCES: PushPreferences = {
  enabled: false, categories: { price: true, deadline: true, schedule: true, system: true },
};
export function notificationCategory(type: string): PushCategory {
  return type.startsWith('PRICE_') ? 'price' : type.startsWith('CUTOFF_') ? 'deadline'
    : type === 'WATCH_CHECK_FAILED' ? 'system' : 'schedule';
}
export function resolvePushPreferences(value: unknown): PushPreferences {
  const p = value as Partial<PushPreferences> | null;
  return { enabled: p?.enabled === true, categories: Object.fromEntries(PUSH_CATEGORIES.map(key =>
    [key, typeof p?.categories?.[key] === 'boolean' ? p.categories[key] : true])) as PushPreferences['categories'] };
}
export type IntervalMinutes = number;

export interface WatchSettings {
  /** How often the shared monitor is rechecked (the shortest among its active watchers wins). */
  intervalMinutes: IntervalMinutes;
  /** Which kinds of change this user wants to hear about. */
  alerts: { schedule: boolean; price: boolean; deadlines: boolean };
  /** A price move below this percentage (vs the last notified price) is not reported. */
  priceThresholdPct: number;
  priceAlertMode: PriceAlertMode;
  cutoffCategories: CutoffCategory[];
  /** Hours before a published cut-off at which a reminder is sent. */
  deadlineOffsetsHours: number[];
}

export const DEFAULT_WATCH_SETTINGS: WatchSettings = {
  intervalMinutes: 360,
  alerts: { schedule: true, price: true, deadlines: true },
  priceThresholdPct: 2,
  priceAlertMode: 'PERCENT_THRESHOLD',
  cutoffCategories: [...CUTOFF_CATEGORIES],
  deadlineOffsetsHours: [24, 4],
};

export type WatchSettingsPatch = Partial<Omit<WatchSettings, "alerts">> & {
  alerts?: Partial<WatchSettings["alerts"]>;
};

/** Settings stored for a subscription, filled with defaults. Unknown/invalid stored values fall back. */
export function resolveWatchSettings(raw: unknown): WatchSettings {
  const checked = validateWatchSettings(raw);
  const stored = checked.ok ? checked.value : {};
  const categories = stored.cutoffCategories ?? ((stored.alerts?.deadlines ?? true) ? [...CUTOFF_CATEGORIES] : []);
  return {
    ...DEFAULT_WATCH_SETTINGS,
    ...stored,
    cutoffCategories: categories,
    alerts: { ...DEFAULT_WATCH_SETTINGS.alerts, ...(stored.alerts ?? {}), deadlines: categories.length > 0 },
  };
}

/** Validates a (partial) settings object from a client. Rejects unknown keys and out-of-range values. */
export function validateWatchSettings(
  raw: unknown,
): { ok: true; value: WatchSettingsPatch } | { ok: false; error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "Cài đặt không hợp lệ." };
  const input = raw as Record<string, unknown>;
  const value: WatchSettingsPatch = {};
  for (const key of Object.keys(input)) {
    const v = input[key];
    if (key === "intervalMinutes") {
      if (!Number.isInteger(v) || Number(v) < MIN_INTERVAL_MINUTES || Number(v) > MAX_INTERVAL_MINUTES)
        return { ok: false, error: 'Chu kỳ phải là số phút nguyên từ 15 phút đến 168 giờ. Tần suất thực tế còn phụ thuộc worker và giới hạn hãng.' };
      value.intervalMinutes = v as IntervalMinutes;
    } else if (key === "priceThresholdPct") {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0.1 || v > 50)
        return { ok: false, error: "Ngưỡng giá phải từ 0,1% đến 50%." };
      value.priceThresholdPct = v;
    } else if (key === "deadlineOffsetsHours") {
      if (
        !Array.isArray(v) ||
        v.length > 7 ||
        !v.every((h) => Number.isInteger(h) && h >= 1 && h <= 168)
      )
        return { ok: false, error: "Chọn tối đa 7 mốc nhắc, mỗi mốc từ 1 đến 168 giờ; có thể bỏ chọn tất cả." };
      value.deadlineOffsetsHours = [...new Set(v as number[])].sort((a, b) => b - a);
    } else if (key === 'priceAlertMode') {
      if (!PRICE_ALERT_MODES.includes(v as PriceAlertMode)) return { ok: false, error: 'Chế độ cảnh báo giá không hợp lệ.' };
      value.priceAlertMode = v as PriceAlertMode;
    } else if (key === 'cutoffCategories') {
      if (!Array.isArray(v) || v.length > CUTOFF_CATEGORIES.length || !v.every(c => CUTOFF_CATEGORIES.includes(c)))
        return { ok: false, error: 'Loại hạn chót không hợp lệ.' };
      value.cutoffCategories = [...new Set(v)] as CutoffCategory[];
    } else if (key === "alerts") {
      if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "Loại cảnh báo không hợp lệ." };
      const alerts: Partial<WatchSettings["alerts"]> = {};
      for (const [k, flag] of Object.entries(v as Record<string, unknown>)) {
        if (!["schedule", "price", "deadlines"].includes(k) || typeof flag !== "boolean")
          return { ok: false, error: "Loại cảnh báo không hợp lệ." };
        alerts[k as keyof WatchSettings["alerts"]] = flag;
      }
      value.alerts = alerts;
    } else return { ok: false, error: `Cài đặt không hỗ trợ: ${key}` };
  }
  return { ok: true, value };
}

/** Applies a validated patch to stored settings (alerts merge key by key). */
export function mergeWatchSettings(current: unknown, patch: WatchSettingsPatch): WatchSettings {
  const base = resolveWatchSettings(current);
  const cutoffCategories = patch.cutoffCategories ?? (patch.alerts?.deadlines === undefined ? base.cutoffCategories
    : patch.alerts.deadlines ? [...CUTOFF_CATEGORIES] : []);
  return resolveWatchSettings({ ...base, ...patch, cutoffCategories, alerts: { ...base.alerts, ...(patch.alerts ?? {}) } });
}

/** The monitor is rechecked as often as its most demanding ACTIVE watcher wants. */
export function monitorIntervalMinutes(subscriptions: Array<{ settings: unknown }>): IntervalMinutes {
  if (!subscriptions.length) return DEFAULT_WATCH_SETTINGS.intervalMinutes;
  return Math.min(...subscriptions.map((s) => resolveWatchSettings(s.settings).intervalMinutes)) as IntervalMinutes;
}

// ---------------------------------------------------------------------------------------------
// Price-request fingerprint
// ---------------------------------------------------------------------------------------------

/**
 * What the price was asked for. It is part of the watch identity: a different cargo, equipment,
 * DG declaration or product is a different watch, so two prices are only ever compared like for
 * like. Contains no customer identifier or credential (the carrier account is server configuration).
 */
export interface WatchPriceRequest {
  equipmentType: string;
  quantity: number;
  cargoGrossWeightKg?: number;
  commodityTypeGroup?: string;
  commodityTypeGroupNumber?: number;
  imoClass?: string;
  unNumber?: string;
  isHazardous?: boolean;
  receiptType: "CY" | "SD";
  deliveryType: "CY" | "SD";
  productType: "QUICK_QUOTES" | "QUICK_QUOTES_SPOT";
}

const EQUIPMENT = /^[0-9A-Z]{2,6}$/;

/** Canonical (stable key order, no undefined) request or null when it cannot be a price request. */
export function normalizePriceRequest(raw: unknown): WatchPriceRequest | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const int = (v: unknown, min: number, max: number) =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
  const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : undefined);
  const equipmentType = typeof r.equipmentType === "string" && EQUIPMENT.test(r.equipmentType) ? r.equipmentType : undefined;
  const quantity = int(r.quantity, 1, 20);
  if (!equipmentType || quantity === undefined) return null;
  const receipt = r.receiptType === "SD" ? "SD" : "CY";
  const delivery = r.deliveryType === "SD" ? "SD" : "CY";
  const product = r.productType === "QUICK_QUOTES_SPOT" ? "QUICK_QUOTES_SPOT" : "QUICK_QUOTES";
  const out: WatchPriceRequest = {
    cargoGrossWeightKg: int(r.cargoGrossWeightKg, 1, 1_000_000),
    commodityTypeGroup: text(r.commodityTypeGroup, 20),
    commodityTypeGroupNumber: int(r.commodityTypeGroupNumber, 0, 99999),
    deliveryType: delivery,
    equipmentType,
    imoClass: text(r.imoClass, 10),
    isHazardous: r.isHazardous === true ? true : undefined,
    productType: product,
    quantity,
    receiptType: receipt,
    unNumber: text(r.unNumber, 10),
  };
  // Drop undefined so the stored JSON (and its identity hash) is canonical.
  return JSON.parse(JSON.stringify(out)) as WatchPriceRequest;
}

/**
 * The price request a Planner search implies, or null when the cargo is not confirmed (DEMO preset
 * or AI-extracted values): a price is never watched for cargo nobody confirmed.
 */
export function watchPriceRequestFromFilters(f: {
  equipmentType?: string;
  containerQuantity?: number;
  cargoGrossWeightKg?: number;
  commodityTypeGroup?: string;
  commodityTypeGroupNumber?: number;
  isHazardous?: boolean;
  imoClass?: string;
  unNumber?: string;
  serviceMode?: string;
  quoteProductFilter?: string;
  unconfirmedCargoFields?: string[];
}): WatchPriceRequest | null {
  if (f.unconfirmedCargoFields?.length) return null;
  const [receipt, delivery] = (f.serviceMode || "CY/CY").split("/");
  return normalizePriceRequest({
    equipmentType: f.equipmentType || "40HC",
    quantity: f.containerQuantity ?? 1,
    cargoGrossWeightKg: f.cargoGrossWeightKg,
    commodityTypeGroup: f.commodityTypeGroup,
    commodityTypeGroupNumber: f.commodityTypeGroupNumber,
    isHazardous: f.isHazardous,
    imoClass: f.imoClass,
    unNumber: f.unNumber,
    receiptType: receipt,
    deliveryType: delivery,
    productType: f.quoteProductFilter === "QUICK_QUOTES_SPOT" ? "QUICK_QUOTES_SPOT" : "QUICK_QUOTES",
  });
}

/**
 * The conditions the user explicitly chose in the Planner (departure window, latest arrival,
 * transshipment cap). Only these may decide whether another option is an acceptable alternative.
 */
export interface WatchConstraints {
  etdFrom?: string;
  etdTo?: string;
  latestEta?: string;
  maxTransshipments?: number;
}
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export function normalizeConstraints(raw: unknown): WatchConstraints | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const day = (v: unknown) => (typeof v === "string" && DAY.test(v) ? v : undefined);
  const max = typeof r.maxTransshipments === "number" && Number.isInteger(r.maxTransshipments) && r.maxTransshipments >= 0 && r.maxTransshipments <= 10 ? r.maxTransshipments : undefined;
  const out: WatchConstraints = { etdFrom: day(r.etdFrom), etdTo: day(r.etdTo), latestEta: day(r.latestEta), maxTransshipments: max };
  const clean = JSON.parse(JSON.stringify(out)) as WatchConstraints;
  return Object.keys(clean).length ? clean : null;
}
/** Planner filters → constraints (99 = "any number of transshipments" is not a constraint). */
export function watchConstraintsFromFilters(f: { etdFrom?: string; etdTo?: string; latestEta?: string; maxTransshipments?: number }): WatchConstraints | null {
  return normalizeConstraints({ etdFrom: f.etdFrom, etdTo: f.etdTo, latestEta: f.latestEta || undefined, maxTransshipments: f.maxTransshipments });
}
