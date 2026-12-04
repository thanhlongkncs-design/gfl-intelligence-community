/**
 * Presentation-only summary for carrier offer charges.
 *
 * Preserve carrier currencies and billing units. A comparable per-container
 * subtotal is NOT an all-in quote: other-currency, B/L and non-container fees
 * must remain visible, and already-included surcharges must not be added again.
 */
import type {
  ContainerEquipmentType,
  DemoFreightRateOffer,
  EquipmentRateBreakdown,
  FreightChargeLine,
  MatchedScheduleRate,
  OfferDepartureAvailability,
  ScheduleOption,
  ProductAvailabilityStatus,
  QuoteOfferSelection,
  QuoteProductFilter,
} from "./types.ts";
import { matchApplicableRateForSchedule } from "./oceanDomain.ts";
import { availabilityForSchedule, routingKeyOf } from "./sourceMatching.ts";

export { routingKeyOf };

export interface OfferChargeGroup {
  currency: string;
  basis: FreightChargeLine["basis"];
  unitOfMeasure?: string;
  locationProposal?: FreightChargeLine["locationProposal"];
  amount: number;
  charges: FreightChargeLine[];
}

export interface OfferPriceSummaryData {
  currency: string;
  oceanFreightAmount?: number;
  subtotalPerContainer: number;
  includedInLumpSum: FreightChargeLine[];
  additionalGroups: OfferChargeGroup[];
  nonQuantifiedCharges: FreightChargeLine[];
  hasItemizedOceanFreight: boolean;
}

/** Reuse the adapter's already-normalized inclusion flags; never recalculate its subtotal. */
export function summarizeOfferPrice(
  breakdown: EquipmentRateBreakdown,
): OfferPriceSummaryData {
  const charges = breakdown.charges || [];
  const ocean = charges.find(
    (c) =>
      c.category === "OCEAN_FREIGHT" &&
      typeof c.amount === "number" &&
      Number.isFinite(c.amount),
  );
  const currency = ocean?.currency || breakdown.currency || "UNKNOWN";
  const includedInLumpSum = charges.filter((c) => c.alreadyIncludedInLumpSum);
  const additionalGroups: OfferChargeGroup[] = [];
  const nonQuantifiedCharges: FreightChargeLine[] = [];

  for (const charge of charges) {
    if (
      charge.category === "OCEAN_FREIGHT" ||
      charge.alreadyIncludedInLumpSum ||
      charge.chargeable === false
    ) continue;

    // The adapter's comparableUnitRate includes only same-currency container
    // charges. Even if a foreign-currency charge has includedInComparableTotal
    // set, it is NOT in the subtotal displayed in the primary currency.
    if (
      charge.includedInComparableTotal &&
      charge.currency === currency &&
      charge.basis === "PER_CONTAINER" &&
      charge.unitOfMeasure === "CONTAINER"
    ) continue;

    if (typeof charge.amount !== "number" || !Number.isFinite(charge.amount)) {
      nonQuantifiedCharges.push(charge);
      continue;
    }

    const group = additionalGroups.find(
      (g) =>
        g.currency === charge.currency &&
        g.basis === charge.basis &&
        g.unitOfMeasure === charge.unitOfMeasure &&
        g.locationProposal === charge.locationProposal,
    );
    if (group) {
      group.amount += charge.amount;
      group.charges.push(charge);
    } else {
      additionalGroups.push({
        currency: charge.currency,
        basis: charge.basis,
        unitOfMeasure: charge.unitOfMeasure,
        locationProposal: charge.locationProposal,
        amount: charge.amount,
        charges: [charge],
      });
    }
  }

  return {
    currency,
    oceanFreightAmount: ocean?.amount,
    subtotalPerContainer: breakdown.comparableUnitRate,
    includedInLumpSum,
    additionalGroups,
    nonQuantifiedCharges,
    hasItemizedOceanFreight: Boolean(ocean),
  };
}

export function labelChargeBasis(
  basis: FreightChargeLine["basis"],
  unitOfMeasure?: string,
): string {
  if (basis === "PER_BL") return "B/L";
  if (basis === "PER_CONTAINER" && unitOfMeasure === "CONTAINER") return "container";
  return unitOfMeasure || (basis === "PER_CONTAINER" ? "container (cần xác minh đơn vị)" : "đơn vị hàng");
}

export function labelChargeLocation(
  location?: FreightChargeLine["locationProposal"],
): string {
  if (location === "BASE_PORT_FROM") return "Đầu đi";
  if (location === "BASE_PORT_TO") return "Đầu đến";
  if (location === "MAIN_CARRIAGE") return "Vận tải biển";
  return location || "Khác";
}

/**
 * Prices v2.1.4 FAQ: both products fix the sea freight; Quick Quotes refreshes
 * surcharges at booking, Quick Quotes Spot locks freight and surcharges but must
 * be booked immediately on the carrier portal (no API booking, nothing reserved).
 */
export function offerProductSemanticsVi(productType: DemoFreightRateOffer["productType"]): string {
  return productType === "QUICK_QUOTES_SPOT"
    ? "Giá khóa (cước + phụ phí) — đặt ngay trên portal, chưa giữ chỗ"
    : "Cước biển cố định · phụ phí cập nhật khi booking";
}

/** DGP line and the DG declaration it was estimated from (final DGP is set at booking). */
export function describeOfferDgp(
  offer: DemoFreightRateOffer,
  breakdown: EquipmentRateBreakdown,
): { charge?: FreightChargeLine; labelVi: string } | null {
  const charge = (breakdown.charges || []).find((c) => c.code === "DGP");
  if (!offer.dangerousGoods && !charge) return null;
  const dg = offer.dangerousGoods;
  const basis =
    dg?.requestMode === "UN_NUMBER"
      ? `theo UN ${dg.unNumber}`
      : dg?.requestMode === "IMO_CLASS"
        ? `mức cao nhất IMO ${dg.imoClass}`
        : dg?.requestMode === "FLAG_ONLY"
          ? "mức mặc định (chỉ khai báo DG)"
          : "theo hãng";
  return { charge, labelVi: `DGP ${basis} · mức cuối khi booking` };
}

export interface PreviousOfferComparison {
  previousOfferId: string;
  previousSeenAt: string;
  previousDeparture?: string;
  /** The previous offer's own `offerValidTo` (≈ 6 h in LIVE): usually expired by now. */
  previousOfferValidTo?: string;
  currency: string;
  previousOceanFreight: number;
  deltaOceanFreight: number;
}

/**
 * "So với lần tra trước": only for the same route, equipment, product and source
 * mode, comparing the itemized SEA amount in the same currency. Returns null
 * whenever any of these differ — never mixes MOCK/LIVE, products or equipment.
 */
export function comparePreviousOffer(
  current: DemoFreightRateOffer,
  previous: DemoFreightRateOffer | undefined,
  equipmentType: ContainerEquipmentType,
  previousSeenAt: string,
): PreviousOfferComparison | null {
  if (!previous || previous.id === current.id) return null;
  if ((current.sourceMode || "MOCK") !== (previous.sourceMode || "MOCK")) return null;
  if (
    current.carrierCode !== previous.carrierCode ||
    current.polCode !== previous.polCode ||
    current.podCode !== previous.podCode ||
    current.productType !== previous.productType
  )
    return null;
  const a = current.equipmentRates[equipmentType];
  const b = previous.equipmentRates[equipmentType];
  if (!a || !b) return null;
  const sa = summarizeOfferPrice(a);
  const sb = summarizeOfferPrice(b);
  if (sa.oceanFreightAmount === undefined || sb.oceanFreightAmount === undefined) return null;
  if (sa.currency !== sb.currency) return null;
  return {
    previousOfferId: previous.id,
    previousSeenAt,
    previousDeparture: previous.legs?.[0]?.departureDateTime || previous.placeOfReceiptDate,
    ...(previous.offerValidTo ? { previousOfferValidTo: previous.offerValidTo } : {}),
    currency: sa.currency,
    previousOceanFreight: sb.oceanFreightAmount,
    deltaOceanFreight: sa.oceanFreightAmount - sb.oceanFreightAmount,
  };
}

/** One-line source basis for quote handoff: SEA separate from the partial subtotal. */
export function describeSourceBasisVi(
  offer: DemoFreightRateOffer,
  equipmentType?: ContainerEquipmentType,
): string | undefined {
  const keys = Object.keys(offer.equipmentRates || {}) as ContainerEquipmentType[];
  const eq = equipmentType || (keys.length === 1 ? keys[0] : undefined);
  const breakdown = eq ? offer.equipmentRates[eq] : undefined;
  if (!breakdown) return undefined;
  const s = summarizeOfferPrice(breakdown);
  const sea =
    s.oceanFreightAmount !== undefined
      ? `Cước biển SEA ${s.oceanFreightAmount} ${s.currency}/${eq}`
      : "Chưa có giá SEA riêng";
  const extra = s.additionalGroups.length + s.nonQuantifiedCharges.length;
  return `${sea}; phần phí ${s.currency}/container ${s.subtotalPerContainer} (chưa all-in${extra ? `, còn ${extra} nhóm phí khác tiền tệ/theo B/L/chưa định lượng` : ""}) · ${offer.productLabel}: ${offerProductSemanticsVi(offer.productType)}`;
}

/** True when the previous offer used for "so với lần tra trước" is past its offerValidTo. */
export function isPreviousOfferExpired(
  comparison: Pick<PreviousOfferComparison, "previousOfferValidTo">,
  now: number = Date.now(),
): boolean {
  const t = Date.parse(comparison.previousOfferValidTo || "");
  return Number.isFinite(t) && t <= now;
}

/**
 * One status dictionary for product availability (QQ / Spot) — every screen,
 * the quote handoff and Copilot text use these labels. Reasons are always the
 * carrier's per-response reason; nothing is inferred from cargo type.
 */
export const SPOT_STATUS_VI: Record<
  ProductAvailabilityStatus,
  { chipVi: string; lineVi: string; tone: "success" | "info" }
> = {
  OFFERED: { chipVi: "có giá", lineVi: "có giá", tone: "success" },
  CAPACITY: { chipVi: "hết chỗ", lineVi: "hết chỗ cho yêu cầu này", tone: "info" },
  RESTRICTIONS: { chipVi: "có hạn chế", lineVi: "hãng báo có hạn chế (không nêu thời hạn)", tone: "info" },
  NOT_OFFERED: { chipVi: "không chào", lineVi: "hãng không chào giá", tone: "info" },
};

const PRODUCT_SHORT_VI = { QUICK_QUOTES: "Quick Quotes", QUICK_QUOTES_SPOT: "Spot" } as const;

/** Extra carrier detail for NOT_OFFERED (e.g. "hàng DG"); generic codes add nothing. */
function reasonSuffix(entry: Pick<OfferDepartureAvailability, "status" | "reasonCode" | "reasonShortVi">): string {
  if (entry.status !== "NOT_OFFERED" || !entry.reasonShortVi) return "";
  if (!entry.reasonCode || entry.reasonCode === "CAN_NOT_BE_OFFERED") return "";
  return ` (${entry.reasonShortVi})`;
}

/** Short chip label, e.g. "Spot: hết chỗ" / "Spot: không chào (hàng DG)". */
export function availabilityChipVi(entry: Pick<OfferDepartureAvailability, "productType" | "status" | "reasonCode" | "reasonShortVi">): string {
  return `${PRODUCT_SHORT_VI[entry.productType]}: ${SPOT_STATUS_VI[entry.status].chipVi}${reasonSuffix(entry)}`;
}

/** Full status line, e.g. "Spot: hết chỗ cho yêu cầu này" / "Quick Quotes: có giá". */
export function availabilityStatusVi(entry: Pick<OfferDepartureAvailability, "productType" | "status" | "reasonCode" | "reasonShortVi">): string {
  return `${PRODUCT_SHORT_VI[entry.productType]}: ${SPOT_STATUS_VI[entry.status].lineVi}${reasonSuffix(entry)}`;
}

export interface AvailabilityRoutingRow {
  routingKey: string;
  departureDateTime?: string;
  firstVesselName?: string;
  /** "VS1 426X → SE4 420X". */
  routingVi: string;
  quickQuotes?: OfferDepartureAvailability;
  spot?: OfferDepartureAvailability;
}

/**
 * Groups by source and full leg identity (ports, service/voyage and instants).
 * One departure may have multiple distinct port-call chains.
 */
export function groupOfferAvailability(
  availability: OfferDepartureAvailability[] | undefined,
): {
  rows: AvailabilityRoutingRow[];
  hasUnavailable: boolean;
  offeredCount: number;
} {
  const rows = new Map<string, AvailabilityRoutingRow>();
  for (const a of availability || []) {
    const identity = routingKeyOf(a.departureDateTime, a.legs);
    const key = `${a.sourceMode}|${a.carrierCode}|${identity}`;
    const row = rows.get(key) || {
      routingKey: identity,
      departureDateTime: a.departureDateTime,
      firstVesselName: a.firstVesselName,
      routingVi:
        a.legs
          .map((l) => [l.serviceName, l.voyageNumber].filter(Boolean).join(" "))
          .filter(Boolean)
          .join(" → ") ||
        a.firstVoyageNumber ||
        "",
    };
    if (a.productType === "QUICK_QUOTES") row.quickQuotes = a;
    else row.spot = a;
    rows.set(key, row);
  }
  const list = [...rows.values()].sort(
    (x, y) =>
      (Date.parse(x.departureDateTime || "") || 0) -
        (Date.parse(y.departureDateTime || "") || 0) ||
      x.routingVi.localeCompare(y.routingVi),
  );
  return {
    rows: list,
    hasUnavailable: (availability || []).some((a) => !a.offered),
    offeredCount: (availability || []).filter((a) => a.offered).length,
  };
}

export interface SpotAvailabilitySummary {
  total: number;
  offered: number;
  allRefused: boolean;
  /** Every refused routing has the same status + reason → per-card chips are redundant. */
  uniformRefusal: boolean;
  /** "Spot chưa khả dụng cho tuyến này: 5 hết chỗ · 4 có hạn chế" (only when all refused). */
  summaryVi?: string;
  /** "thử ít cont hơn" — only for CAPACITY and more than one unit. */
  capacityHintVi?: string;
}

export function summarizeSpotAvailability(
  availability: OfferDepartureAvailability[] | undefined,
): SpotAvailabilitySummary | null {
  const spot = (availability || []).filter((a) => a.productType === "QUICK_QUOTES_SPOT");
  if (spot.length === 0) return null;
  const refused = spot.filter((a) => !a.offered);
  const groups = new Map<string, number>();
  for (const a of refused) {
    const label = `${SPOT_STATUS_VI[a.status].chipVi}${reasonSuffix(a)}`;
    groups.set(label, (groups.get(label) || 0) + 1);
  }
  const allRefused = refused.length === spot.length;
  const capacity = refused.some((a) => a.status === "CAPACITY" && (a.requestedUnits || 1) > 1);
  return {
    total: spot.length,
    offered: spot.length - refused.length,
    allRefused,
    uniformRefusal: refused.length > 0 && groups.size === 1,
    summaryVi: allRefused
      ? `Spot chưa khả dụng cho tuyến này: ${[...groups].map(([label, n]) => `${n} ${label}`).join(" · ")}`
      : undefined,
    capacityHintVi: capacity ? "Một số chuyến hết chỗ Spot — thử ít cont hơn." : undefined,
  };
}

/** Spot terms in one line; fees only when the carrier sent them. */
export function spotTermsVi(breakdown?: EquipmentRateBreakdown): string {
  const fee = (label: string, amount?: number, currency?: string) =>
    typeof amount === "number" ? `${label} ${amount.toLocaleString("en-US")} ${currency || ""}`.trim() : undefined;
  const fees = [
    fee("phí hủy", breakdown?.cancellationFeeAmount, breakdown?.cancellationFeeCurrency),
    fee("no-show", breakdown?.noShowFeeAmount, breakdown?.noShowFeeCurrency),
    fee("bồi thường", breakdown?.compensationFeeAmount, breakdown?.compensationFeeCurrency),
  ].filter(Boolean);
  return `giá khóa · có phí hủy/no-show${fees.length ? ` (${fees.join(", ")})` : ""} · đặt ngay trên portal`;
}

/** QQ terms in one line. */
export const QQ_TERMS_VI = "phụ phí cập nhật khi booking";

/**
 * One product (QQ or Spot) on one routing, stated truthfully:
 * - PRICED: a usable price linked to exactly this routing;
 * - REFUSED: the carrier answered for exactly this routing without a price;
 * - NOT_REQUESTED: the search did not ask for this product;
 * - NOT_LINKED: the carrier answered, but the answer cannot be attributed to
 *   this routing alone (fits several schedules, or conflicting answers);
 * - NO_ANSWER: requested, but the carrier returned nothing for this routing.
 */
export type ProductSlot = "PRICED" | "REFUSED" | "NOT_REQUESTED" | "NOT_LINKED" | "NO_ANSWER";

export interface RoutingSpotState {
  product: "QUICK_QUOTES" | "QUICK_QUOTES_SPOT";
  slot: ProductSlot;
  /** Carrier status when the slot is PRICED / REFUSED. */
  status?: ProductAvailabilityStatus;
  reasonCode?: string;
  reasonVi?: string;
  chipVi: string;
  lineVi: string;
  price: MatchedScheduleRate | null;
}

const SLOT_VI: Record<Exclude<ProductSlot, "PRICED" | "REFUSED">, { chipVi: string; lineVi: string }> = {
  NOT_REQUESTED: { chipVi: "không tra", lineVi: "không nằm trong yêu cầu tra cứu" },
  NOT_LINKED: { chipVi: "chưa ghép được", lineVi: "hãng có trả lời nhưng chưa ghép chắc chắn với hành trình này" },
  NO_ANSWER: { chipVi: "không có phản hồi", lineVi: "hãng không trả lời cho hành trình này" },
};

function slotState(
  product: RoutingSpotState["product"],
  slot: Exclude<ProductSlot, "PRICED" | "REFUSED">,
): RoutingSpotState {
  return {
    product,
    slot,
    chipVi: `${PRODUCT_SHORT_VI[product]}: ${SLOT_VI[slot].chipVi}`,
    lineVi: `${PRODUCT_SHORT_VI[product]}: ${SLOT_VI[slot].lineVi}`,
    price: null,
  };
}

function pricedState(product: RoutingSpotState["product"], price: MatchedScheduleRate): RoutingSpotState {
  const e = { productType: product, status: "OFFERED" as const };
  return { product, slot: "PRICED", status: "OFFERED", chipVi: availabilityChipVi(e), lineVi: availabilityStatusVi(e), price };
}

/**
 * Product state from the carrier answers linked to one routing. Several linked
 * answers must agree; otherwise (or when only ambiguous answers exist) the
 * state is NOT_LINKED — never "first entry wins".
 */
export function productStateOf(
  product: RoutingSpotState["product"],
  linkedEntries: OfferDepartureAvailability[],
  ambiguousEntries: OfferDepartureAvailability[] = [],
): RoutingSpotState {
  const linked = linkedEntries.filter((a) => a.productType === product);
  const ambiguous = ambiguousEntries.filter((a) => a.productType === product);
  if (linked.length === 0) return slotState(product, ambiguous.length ? "NOT_LINKED" : "NO_ANSWER");
  const refused = linked.filter((a) => !a.offered);
  const key = (a: OfferDepartureAvailability) => `${a.status}|${a.reasonCode || ""}`;
  // An "offered" answer without a linked price (e.g. the price matched elsewhere) is not attributable here.
  if (refused.length !== linked.length || new Set(refused.map(key)).size !== 1) return slotState(product, "NOT_LINKED");
  const first = refused[0];
  return {
    product,
    slot: "REFUSED",
    status: first.status,
    reasonCode: first.reasonCode,
    reasonVi: first.reasonVi,
    chipVi: availabilityChipVi(first),
    lineVi: availabilityStatusVi(first),
    price: null,
  };
}

/** @deprecated name kept for callers: the Spot state of one routing. */
export function spotStateOf(entries: OfferDepartureAvailability[], hasSpotPrice: boolean): RoutingSpotState | null {
  if (hasSpotPrice) {
    const e = { productType: "QUICK_QUOTES_SPOT" as const, status: "OFFERED" as const };
    return { product: "QUICK_QUOTES_SPOT", slot: "PRICED", status: "OFFERED", chipVi: availabilityChipVi(e), lineVi: availabilityStatusVi(e), price: null };
  }
  if (!entries.some((a) => a.productType === "QUICK_QUOTES_SPOT")) return null;
  return productStateOf("QUICK_QUOTES_SPOT", entries);
}

export interface RoutingProductPrices {
  qq: RoutingSpotState;
  qqs: RoutingSpotState;
  /** The cheaper SEA (same currency only), for a subtle highlight; never "all-in". */
  cheaper?: "QQ" | "QQS";
}

type RoutingPriceCriteria = {
  equipmentType?: ContainerEquipmentType;
  containerQuantity?: number;
  quoteProductFilter?: QuoteProductFilter;
};

/** Resolve the exact displayed offer against the same schedule and saved pricing conditions. */
export function matchSelectedQuoteRate(
  schedule: ScheduleOption,
  criteria: RoutingPriceCriteria,
  offers: DemoFreightRateOffer[],
  selection: QuoteOfferSelection,
  candidates?: ScheduleOption[],
  now = Date.now(),
) {
  const filter = criteria.quoteProductFilter;
  if (filter && filter !== "ALL" && filter !== selection.productType) return null;
  return matchApplicableRateForSchedule(schedule, { ...criteria, quoteProductFilter: selection.productType },
    offers.filter(offer => offer.id === selection.offerId && offer.productType === selection.productType), candidates, now);
}

/**
 * One normalized per-routing model `{ qq, qqs }` for every screen, with the
 * same candidate-scoped evidence for prices and carrier refusals. Spot never
 * blocks or downgrades a QQ price.
 */
export function buildRoutingProductPrices(
  schedule: ScheduleOption,
  criteria: RoutingPriceCriteria,
  offers: DemoFreightRateOffer[] = [],
  availability: OfferDepartureAvailability[] | undefined,
  candidateSchedules?: ScheduleOption[],
  now: number = Date.now(),
  selection?: QuoteOfferSelection,
): RoutingProductPrices {
  const requested = (p: RoutingSpotState["product"]) =>
    !criteria.quoteProductFilter || criteria.quoteProductFilter === "ALL" || criteria.quoteProductFilter === p;
  const { linked, ambiguous } = availabilityForSchedule(schedule, availability, candidateSchedules);
  const state = (product: RoutingSpotState["product"]): RoutingSpotState => {
    if (!requested(product)) return slotState(product, "NOT_REQUESTED");
    const price = selection?.productType === product
      ? matchSelectedQuoteRate(schedule, criteria, offers, selection, candidateSchedules, now)
      : matchApplicableRateForSchedule(schedule, { ...criteria, quoteProductFilter: product }, offers, candidateSchedules, now);
    return price ? pricedState(product, price) : productStateOf(product, linked, ambiguous);
  };
  const qq = state("QUICK_QUOTES");
  const qqs = state("QUICK_QUOTES_SPOT");
  // "Cheaper" compares usable prices only: an expired offer is history, not an option.
  const usable = (r: MatchedScheduleRate | null) => {
    const t = Date.parse(r?.offer.offerValidTo || "");
    return r && !(Number.isFinite(t) && t <= now) ? r : null;
  };
  const sea = (r: MatchedScheduleRate | null) => (usable(r) ? summarizeOfferPrice(r!.breakdown) : undefined);
  const a = sea(qq.price);
  const b = sea(qqs.price);
  const cheaper =
    a?.oceanFreightAmount !== undefined && b?.oceanFreightAmount !== undefined && a.currency === b.currency && a.oceanFreightAmount !== b.oceanFreightAmount
      ? a.oceanFreightAmount < b.oceanFreightAmount
        ? "QQ"
        : "QQS"
      : undefined;
  return { qq, qqs, ...(cheaper ? { cheaper } : {}) };
}

/** Routing identity of the itinerary an offer describes (same key as its carrier answers). */
export function offerRoutingKey(offer: DemoFreightRateOffer): string {
  const legs = (offer.legs || []).filter(
    (l) => !l.modeOfTransport || l.modeOfTransport === "VESSEL",
  );
  return routingKeyOf(
    offer.placeOfReceiptDate ||
      offer.portOfLoadingDateTime ||
      legs[0]?.departureDateTime,
    legs.map((l) => ({
      ...l,
      serviceName: l.carrierServiceName,
      voyageNumber: l.scheduleVoyageNumber,
    })),
  );
}

/** Spot state for the routing an offer describes. */
export function spotStateForOffer(
  offer: DemoFreightRateOffer,
  availability: OfferDepartureAvailability[] | undefined,
): RoutingSpotState | null {
  if (offer.productType === "QUICK_QUOTES_SPOT") return spotStateOf([], true);
  const key = offerRoutingKey(offer);
  // The offer's own routing (exact identity from the same response), not a schedule guess.
  const own = (availability || []).filter(
    (a) =>
      a.carrierCode === offer.carrierCode &&
      a.sourceMode === (offer.sourceMode || "MOCK") &&
      routingKeyOf(a.departureDateTime, a.legs) === key,
  );
  if (!own.some((a) => a.productType === "QUICK_QUOTES_SPOT")) return null;
  return productStateOf("QUICK_QUOTES_SPOT", own);
}
