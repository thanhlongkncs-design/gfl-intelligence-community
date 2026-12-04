import { z } from "zod";
import { formatOceanCurrency, formatViDate, formatViDateTime } from "./intelligence.ts";
import type { DemoFreightRateOffer, MatchedScheduleRate, ScheduleOption } from "./types.ts";
import { getCarrierDisplayName, matchApplicableRateForSchedule } from "./oceanDomain.ts";
import { quoteProductIdentifiers } from "./carrierCore.ts";
import { isUnknownVessel } from "./sourceMatching.ts";
import { snapshotOffer } from "./watchEvaluators.ts";

const date = z.iso.date();
function orderedRange<T extends z.ZodType<string | number>>(bound: T) {
  return z.strictObject({ from: bound.optional(), to: bound.optional() })
    .refine(({ from, to }) => from != null || to != null, "Nhập ít nhất một giới hạn hoặc tắt điều kiện.")
    .refine(({ from, to }) => from == null || to == null || from <= to, "Giới hạn bắt đầu phải nhỏ hơn hoặc bằng giới hạn kết thúc.");
}

const amount = z.number().nonnegative();
const range = orderedRange(amount);
const buyingRate = range.safeExtend({
  currency: z.string().regex(/^[A-Z]{3}$/),
  equipmentType: z.enum(["20GP", "40GP", "40HC"]),
  quantity: z.number().int().min(1).max(20),
  productType: z.enum(["ALL", "QUICK_QUOTES", "QUICK_QUOTES_SPOT"]).default("ALL"),
  cargo: z.strictObject({
    receiptType: z.enum(["CY", "SD"]),
    deliveryType: z.enum(["CY", "SD"]),
    cargoGrossWeightKg: z.number().int().positive().max(1_000_000).optional(),
    commodityTypeGroup: z.string().trim().toUpperCase().min(1).max(20).optional(),
    commodityTypeGroupNumber: z.number().int().min(0).max(99999).optional(),
    isHazardous: z.literal(true).optional(),
    imoClass: z.string().trim().min(1).max(10).optional(),
    unNumber: z.string().trim().min(1).max(10).optional(),
  }).optional(),
});

const filteredRule = z.strictObject({
  mode: z.literal("MATCH_NEW"),
  etd: orderedRange(date).optional(),
  eta: orderedRange(date).optional(),
  transit: orderedRange(z.number().int().nonnegative()).optional(),
  maxTransshipments: z.number().int().min(0).max(10).optional(),
  carriers: z.array(z.string().regex(/^[A-Z0-9]{2,10}$/)).min(1).transform((codes) => [...new Set(codes)].sort()).optional(),
  buyingRate: buyingRate.optional(),
});

export const routeWatchRule = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("ALL_NEW") }), // Mode A discards draft filters.
  filteredRule,
]);
export type RouteWatchRule = z.output<typeof routeWatchRule>;
export type FilteredRouteWatchRule = z.output<typeof filteredRule>;
export type RouteWatchCriteria = { polCode: string; podCode: string; rule: RouteWatchRule };
export type RouteWatchMatch = { schedule: ScheduleOption; rate?: MatchedScheduleRate };

export const ROUTE_WATCH_LIVE_NOTICE_VI = "Tự động tìm chuyến theo tuyến hiện chỉ dùng dữ liệu TEST/MOCK.";
export const ROUTE_WATCH_RATE_LABEL_VI = "Đơn giá mua so sánh";
export const ROUTE_WATCH_RATE_SCOPE_VI = "chưa all-in";

export function formatRouteWatchBuyingRate(rate: MatchedScheduleRate): string {
  const product = { QUICK_QUOTES: "Quick Quotes", QUICK_QUOTES_SPOT: "Quick Quotes Spot" }[rate.offer.productType];
  const unitRate = `${ROUTE_WATCH_RATE_LABEL_VI} ${formatOceanCurrency(rate.unitPrice, rate.currency)}/container ${rate.equipmentType} (${ROUTE_WATCH_RATE_SCOPE_VI})`;
  return [unitRate, product].filter(Boolean).join(" · ");
}

/** Notification evidence comes from the same saved match that opens in the watch detail. */
export function formatRouteWatchDiscovery({ schedule, rate }: RouteWatchMatch): string {
  const present = (value?: string) => value?.trim().replace(/^(?:not provided|chưa cung cấp|—)$/i, "") || "";
  const timestamp = (label: string, value?: string, zone?: string) => {
    if (!value || !day(value)) return "";
    const text = formatViDateTime(value);
    const explicitOffset = /T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
    const suffix = explicitOffset ? "" : present(zone);
    return `${label} ${text}${suffix ? ` ${suffix}` : ""}`;
  };
  const vesselName = present(schedule.vesselName);
  const voyage = present(schedule.voyageNumber);
  const carrierName = present(schedule.carrierName);
  const carrierCode = present(schedule.carrierCode);
  return [
    !isUnknownVessel(vesselName) && `Tàu ${vesselName}`,
    voyage && `Chuyến ${voyage}`,
    (carrierName || carrierCode) && getCarrierDisplayName(carrierCode, carrierName),
    timestamp("ETD", schedule.etd, schedule.etdTimezone),
    timestamp("ETA", schedule.eta, schedule.etaTimezone),
    typeof schedule.transitDays === "number" && Number.isFinite(schedule.transitDays) && schedule.transitDays >= 0 && `Transit ${schedule.transitDays} ngày`,
    rate && formatRouteWatchBuyingRate(rate),
  ].filter(Boolean).join(" · ");
}

export const ROUTE_WATCH_MODES = {
  ALL_NEW: { label: "Có chuyến mới", description: "Thông báo mọi chuyến mới trên tuyến." },
  MATCH_NEW: { label: "Có chuyến mới đáp ứng điều kiện", description: "Chỉ thông báo chuyến mới phù hợp với yêu cầu của tôi." },
} satisfies Record<RouteWatchRule["mode"], { label: string; description: string }>;

/** Adapt unreleased TEST rules on read. Flat legacy watches keep their separate worker path. */
export function routeWatchRuleFromBaseline(baseline: {
  rule?: unknown; etdFrom?: string; etdTo?: string; latestEta?: string; maxTransshipments?: number; carrierCode?: string;
}): RouteWatchRule {
  const current = routeWatchRule.safeParse(baseline.rule);
  if (current.success) return current.data;
  const old = (baseline.rule ?? baseline) as typeof baseline & { maxTransitDays?: number; buyingRate?: Record<string, unknown> };
  const { maximum, ...pricing } = old.buyingRate ?? {};
  const rule = filteredRule.parse({
    mode: "MATCH_NEW",
    etd: old.etdFrom || old.etdTo ? { from: old.etdFrom || undefined, to: old.etdTo || undefined } : undefined,
    eta: old.latestEta ? { to: old.latestEta } : undefined,
    transit: old.maxTransitDays != null ? { to: old.maxTransitDays } : undefined,
    maxTransshipments: old.maxTransshipments,
    carriers: old.carrierCode && old.carrierCode !== "ALL" ? [old.carrierCode] : undefined,
    buyingRate: maximum != null ? { ...pricing, to: maximum } : undefined,
  });
  return hasRouteWatchFilters(rule) ? rule : { mode: "ALL_NEW" };
}

export function hasRouteWatchFilters(rule: FilteredRouteWatchRule): boolean {
  return Boolean(rule.etd || rule.eta || rule.transit || rule.maxTransshipments != null || rule.carriers || rule.buyingRate);
}

function rangeLabel<T>(r: { from?: T; to?: T }, format: (value: T) => string) {
  return [r.from != null && `từ ${format(r.from)}`, r.to != null && `đến ${format(r.to)}`].filter(Boolean).join(" ");
}

export function routeWatchSummary(r: RouteWatchRule): string {
  if (r.mode === "ALL_NEW") return "Mọi chuyến mới trên tuyến";
  const p = r.buyingRate;
  const conditions = [
    r.etd && `ETD ${rangeLabel(r.etd, formatViDate)}`,
    r.eta && `ETA ${rangeLabel(r.eta, formatViDate)}`,
    r.transit && `Transit ${rangeLabel(r.transit, String)} ngày`,
    p && `${ROUTE_WATCH_RATE_LABEL_VI} ${rangeLabel(p, (v) => v.toLocaleString("vi-VN"))} ${p.currency}/${p.equipmentType} (${ROUTE_WATCH_RATE_SCOPE_VI})`,
    r.maxTransshipments != null && (r.maxTransshipments === 0 ? "Đi thẳng" : `Tối đa ${r.maxTransshipments} lần chuyển tải`),
    r.carriers?.map((code) => getCarrierDisplayName(code)).join(", "),
  ].filter(Boolean);
  return conditions.length ? conditions.join(" · ") : "Chưa chọn điều kiện";
}

const day = (value?: string) => {
  const result = date.safeParse(value?.slice(0, 10));
  return result.success ? result.data : undefined;
};
export const routeSailingKey = (s: ScheduleOption) => `${s.carrierCode}:${s.id}`;

function inRange<T extends number | string>(value: T | undefined, r?: { from?: T; to?: T }): boolean | null {
  if (!r) return true;
  if (value == null) return null;
  return (r.from == null || value >= r.from) && (r.to == null || value <= r.to);
}

export function evaluateRouteWatch(criteria: RouteWatchCriteria, schedules: ScheduleOption[], offers: DemoFreightRateOffer[], now = Date.now()) {
  const route = schedules.filter((s) => s.pol.unlocode === criteria.polCode && s.pod.unlocode === criteria.podCode);
  const r = criteria.rule;
  const known = route.map(routeSailingKey);
  const matching: RouteWatchMatch[] = [];
  const unknown: string[] = [];
  let priceEvidence: ReturnType<typeof eligibleBuyingRates> | undefined;
  for (const schedule of route) {
    if (r.mode === "ALL_NEW") {
      matching.push({ schedule });
      continue;
    }
    const days = schedule.transitDays;
    const transfers = schedule.transshipmentCount;
    const conditions = [
      inRange(day(schedule.etd), r.etd),
      inRange(day(schedule.eta), r.eta),
      inRange(days != null && Number.isFinite(days) && days >= 0 ? days : undefined, r.transit),
      inRange(Number.isInteger(transfers) && transfers! >= 0 ? transfers : undefined,
        r.maxTransshipments != null ? { to: r.maxTransshipments } : undefined),
      r.carriers ? (schedule.carrierCode ? r.carriers.includes(schedule.carrierCode) : null) : true,
    ];
    if (conditions.includes(false)) continue;
    const rate = r.buyingRate && day(schedule.etd)
      ? matchesBuyingRate(schedule, r.buyingRate, priceEvidence ??= eligibleBuyingRates(r.buyingRate, offers, now), route, now)
      : r.buyingRate ? null : undefined;
    if (rate === false) continue;
    if (conditions.includes(null) || rate === null) unknown.push(routeSailingKey(schedule));
    else matching.push({ schedule, ...(rate ? { rate } : {}) });
  }
  return { known, matching, unknown };
}

type BuyingRate = NonNullable<FilteredRouteWatchRule["buyingRate"]>;
function matchesCargo(offer: DemoFreightRateOffer, cargo: BuyingRate["cargo"]): boolean {
  return (offer.receiptTypeAtOrigin ?? "CY") === (cargo?.receiptType ?? "CY")
    && (offer.deliveryTypeAtDestination ?? "CY") === (cargo?.deliveryType ?? "CY")
    && Boolean(offer.dangerousGoods) === Boolean(cargo?.isHazardous)
    && (!cargo?.imoClass || offer.dangerousGoods?.imoClass === cargo.imoClass)
    && (!cargo?.unNumber || offer.dangerousGoods?.unNumber === cargo.unNumber)
    && (!cargo?.commodityTypeGroup || offer.commodityGroup?.toUpperCase() === cargo.commodityTypeGroup)
    && (cargo?.commodityTypeGroupNumber == null || offer.commodityTypeGroupNumber === cargo.commodityTypeGroupNumber)
    && (cargo?.cargoGrossWeightKg == null || (offer.cargoGrossWeightUnit !== "LBS" && offer.cargoGrossWeightKg === cargo.cargoGrossWeightKg));
}

/** Currency, cargo and comparability are common across the route's sailings. */
function eligibleBuyingRates(price: BuyingRate, offers: DemoFreightRateOffer[], now: number) {
  const products = quoteProductIdentifiers(price.productType);
  const eligible: DemoFreightRateOffer[] = [], within: DemoFreightRateOffer[] = [];
  const observedAt = new Date(now).toISOString();
  for (const offer of offers) {
    if (!products.includes(offer.productType)
      || !day(offer.validFrom) || !day(offer.validTo) || !matchesCargo(offer, price.cargo)
      || !Number.isInteger(offer.minQuantity) || !Number.isInteger(offer.maxQuantity)) continue;
    const breakdown = offer.equipmentRates[price.equipmentType];
    const comparable = breakdown?.isComparableInCurrency ?? (offer.isCompleteComparable && breakdown?.isCompleteComparable !== false);
    if (!comparable) continue;
    const snapshot = snapshotOffer(offer, price.equipmentType, observedAt);
    if (!snapshot || (snapshot.offerValidTo && !(Date.parse(snapshot.offerValidTo) > now))
      || snapshot.currency !== price.currency || !Number.isFinite(snapshot.subtotal) || snapshot.subtotal <= 0) continue;
    eligible.push(offer);
    if (inRange(snapshot.subtotal, price)) within.push(offer);
  }
  return { eligible, within };
}

/** Verify each retained offer against the existing schedule-link and quantity rules. */
function matchesBuyingRate(
  schedule: ScheduleOption, price: BuyingRate, offers: ReturnType<typeof eligibleBuyingRates>,
  route: ScheduleOption[], now: number,
): MatchedScheduleRate | false | null {
  const criteria = { equipmentType: price.equipmentType, containerQuantity: price.quantity, quoteProductFilter: price.productType };
  const matched = matchApplicableRateForSchedule(schedule, criteria, offers.within, route, now);
  return matched ?? (matchApplicableRateForSchedule(schedule, criteria, offers.eligible, route, now) ? false : null);
}
