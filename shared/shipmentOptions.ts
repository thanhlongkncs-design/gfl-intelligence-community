/**
 * One option list for the Planner: "Phương án = một hành trình".
 *
 * The list is the UNION of Schedules point-to-point routes and Prices offers
 * (QQ / QQS), grouped by routing identity:
 *  - an offer the evidence-based matcher (`sourceMatching.ts`) links to exactly
 *    one schedule stays on that schedule ("Giá + lịch đã đối chiếu");
 *  - offers that link to no schedule — or to several (ambiguous, never merged) —
 *    become their own option built from the carrier's offer routing
 *    (`Offer.legs[]`), one option per routing identity, so the QQ and Spot
 *    offers of the same routing share one card ("Hành trình theo báo giá của
 *    hãng"). Every field of such an option is copied from a Prices field;
 *    times stay in UTC because the offer states instants, not port offsets;
 *  - schedules without a linked price stay as they are ("Chưa có giá").
 *
 * An offer-routing option links ONLY its own offers (explicit `scheduleId`) and
 * the carrier answers with its exact routing key; it never takes part in leg
 * matching of other offers. MOCK and LIVE are never grouped together. Pure and
 * deterministic: the browser, the quote endpoint and the Copilot resolver build
 * the same ids from the same recorded search.
 */
import { portRefForCode } from "./ports.ts";
import type {
  ContainerEquipmentType,
  DemoFreightRateOffer,
  MatchedScheduleRate,
  NormalizedOfferLeg,
  QuoteProductFilter,
  PortRef,
  ScheduleOption,
  TransportLeg,
} from './types.ts';
import { matchApplicableRateForSchedule } from './oceanDomain.ts';
import { getOfferValidity, comparableOfferScope, transshipmentCountOf } from "./shipmentInsights.ts";
import { offerRoutingKey, type RoutingProductPrices } from './offerPricePresentation.ts';
import { explicitReferenceHolds, isUnknownVessel, matchOfferAcrossSchedules } from './sourceMatching.ts';

export const PRICES_ROUTE_ID_PREFIX = 'PRICES:';

export interface ShipmentOptions {
  /** Schedules routes first (search order), then offer-routing options. */
  options: ScheduleOption[];
  /** Same offers; those behind an offer-routing option reference it by `scheduleId`. */
  offers: DemoFreightRateOffer[];
}

const vesselLegsOf = (offer: DemoFreightRateOffer) =>
  (offer.legs || []).filter((l) => !l.modeOfTransport || l.modeOfTransport === 'VESSEL');

/** Does the matcher (or an explicit reference) put this offer on exactly one schedule? */
function linksToSchedule(offer: DemoFreightRateOffer, schedules: ScheduleOption[]): boolean {
  if (offer.scheduleId?.trim() && schedules.some((s) => explicitReferenceHolds(offer, s))) return true;
  // No (or no trustworthy) reference: evidence across all candidates; ambiguity links nothing.
  return matchOfferAcrossSchedules({ ...offer, scheduleId: '' }, schedules).status === 'MATCHED';
}

/** ISO instant → UTC wall clock "YYYY-MM-DD HH:mm" (the format of schedule times). */
function utcWallClock(iso?: string): string {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '';
}

function daysBetween(fromIso?: string, toIso?: string): number | undefined {
  const a = Date.parse(fromIso || '');
  const b = Date.parse(toIso || '');
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? Math.round((b - a) / 86_400_000) : undefined;
}

function portOf(locode: string | undefined, name: string | undefined): PortRef {
  const port = portRefForCode(locode, name);
  // Port metadata is distinct from UTC offer instants. A known source name is
  // preserved; absent country/timezone and provider terminals are never guessed.
  return { ...port, name: name?.trim() || port.name, terminals: [] };
}

function legOf(l: NormalizedOfferLeg, index: number, count: number): TransportLeg {
  const unknown = isUnknownVessel(l.vesselName, l.vesselImoNumber);
  return {
    legSequence: index + 1,
    role: count === 1 ? "DIRECT" : index === count - 1 ? "MOTHER" : "FEEDER",
    vesselName: unknown ? "" : (l.vesselName || "").trim(),
    imoNumber: (l.vesselImoNumber || "").trim(),
    voyageNumber: (l.scheduleVoyageNumber || "").trim(),
    polCode: (l.departureLocode || "").toUpperCase(),
    polName: l.departureLocationName || l.departureLocode || "",
    podCode: (l.arrivalLocode || "").toUpperCase(),
    podName: l.arrivalLocationName || l.arrivalLocode || "",
    etd: utcWallClock(l.departureDateTime),
    etdTimezone: "UTC",
    eta: utcWallClock(l.arrivalDateTime),
    etaTimezone: "UTC",
    transitDays: daysBetween(l.departureDateTime, l.arrivalDateTime),
    modeOfTransport: "VESSEL",
    carrierServiceName: l.carrierServiceName,
    ...(l.vesselFlag ? { vesselFlag: l.vesselFlag } : {}),
    ...(l.vesselCallSign ? { vesselCallSign: l.vesselCallSign } : {}),
    isDummyVessel: unknown,
  };
}

/** The itinerary the carrier priced, as an option (every field from the offer). */
function routeFromOffers(group: DemoFreightRateOffer[], routingKey: string): ScheduleOption {
  // QQ first: its routing carries vessels more often than QQS (real pilot data).
  const offer =
    group.find((o) => o.productType === 'QUICK_QUOTES' && vesselLegsOf(o).some((l) => !isUnknownVessel(l.vesselName, l.vesselImoNumber))) ||
    group.find((o) => vesselLegsOf(o).length) ||
    group[0];
  const vesselLegs = vesselLegsOf(offer);
  const legs = vesselLegs.map((l, i) => legOf(l, i, vesselLegs.length));
  const departure = (vesselLegs[0]?.departureLocode === offer.polCode ? vesselLegs[0].departureDateTime : undefined) || offer.portOfLoadingDateTime || offer.placeOfReceiptDate;
  const arrival =
    (vesselLegs.at(-1)?.arrivalLocode === offer.podCode ? vesselLegs.at(-1)!.arrivalDateTime : undefined) || offer.portOfDischargeDateTime || offer.placeOfDeliveryDateTime;
  const mother = legs[legs.length - 1];
  const feeder = legs.length > 1 ? legs[0] : undefined;
  const receipt = offer.receiptTypeAtOrigin;
  const delivery = offer.deliveryTypeAtDestination;
  const ids = group.map((o) => o.id).sort();
  return {
    id: `${PRICES_ROUTE_ID_PREFIX}${ids[0]}`,
    optionLabel: "",
    corridorKey: `${offer.polCode}-${offer.podCode}`,
    carrierCode: offer.carrierCode,
    carrierName: offer.carrierName,
    sourceProvider: offer.sourceProvider,
    sourceMode: offer.sourceMode || "MOCK",
    sourceLabelVi: offer.sourceLabelVi,
    ...(receipt ? { receiptTypeAtOrigin: receipt } : {}),
    ...(delivery ? { deliveryTypeAtDestination: delivery } : {}),
    vesselName: mother?.vesselName || "",
    voyageNumber: mother?.voyageNumber || "",
    dataSource:
      offer.sourceMode === "LIVE" ? "LIVE_API" : "HISTORICAL_SNAPSHOT_DEMO",
    snapshotDate: "",
    pol: portOf(offer.polCode, vesselLegs[0]?.departureLocode === offer.polCode ? vesselLegs[0].departureLocationName : undefined),
    pod: portOf(
      offer.podCode,
      vesselLegs.at(-1)?.arrivalLocode === offer.podCode ? vesselLegs.at(-1)!.arrivalLocationName : undefined,
    ),
    etd: utcWallClock(departure),
    etdTimezone: "UTC",
    eta: utcWallClock(arrival),
    etaTimezone: "UTC",
    transitDays: offer.transitTimeDays ?? daysBetween(departure, arrival),
    transshipmentCount: transshipmentCountOf({
      routeSource: "PRICES",
      pol: portOf(offer.polCode, undefined),
      pod: portOf(offer.podCode, undefined),
      legs,
      transshipmentCount: legs.length - 1,
    }),
    ...(legs.length > 1
      ? {
          transshipmentPort: legs[0].podName,
          transshipmentLocode: legs[0].podCode,
        }
      : {}),
    ...(feeder
      ? { feederVessel: feeder.vesselName, feederVoyage: feeder.voyageNumber }
      : {}),
    motherVessel: mother?.vesselName || "",
    motherVoyage: mother?.voyageNumber || "",
    serviceMode:
      `${receipt || "CY"}/${delivery || "CY"}` as ScheduleOption["serviceMode"],
    legs,
    // Offer deadlines (cutOffDateTime, VGM, documentation) come from the linked offer itself.
    cutOffs: [],
    routeSource: "PRICES",
    routingKey,
    sourceOfferIds: ids,
  };
}

/** Builds the unified option list from one search's schedules and offers. */
export function buildShipmentOptions(
  schedules: ScheduleOption[] = [],
  offers: DemoFreightRateOffer[] = [],
): ShipmentOptions {
  const independent = schedules.filter((s) => s.routeSource !== 'PRICES');
  const groups = new Map<
    string,
    { key: string; routingKey: string; offers: DemoFreightRateOffer[] }
  >();
  for (const offer of offers) {
    if (linksToSchedule(offer, independent)) continue;
    const routingKey = offerRoutingKey(offer);
    const key = JSON.stringify([
      offer.carrierCode,
      offer.sourceMode || 'MOCK',
      offer.polCode,
      offer.podCode,
      offer.receiptTypeAtOrigin || 'CY',
      offer.deliveryTypeAtDestination || 'CY',
      routingKey,
    ]);
    // Routing keys intentionally omit vessels (Spot often leaves them unknown).
    // Check every member: an unknown vessel must not bridge conflicting QQ vessels.
    const group = [...groups.values()].find(
      (g) =>
        g.key === key &&
        g.offers.every((peer) => {
          const route = routeFromOffers([peer], routingKey);
          return explicitReferenceHolds(
            { ...offer, scheduleId: route.id },
            { ...route, routeSource: 'SCHEDULES' },
          );
        }),
    ) || { key, routingKey, offers: [] };
    group.offers.push(offer);
    groups.set(JSON.stringify([key, group.offers[0].id]), group);
  }
  const routes: ScheduleOption[] = [];
  const pinned = new Map<string, DemoFreightRateOffer>();
  const buckets = [...groups.values()];
  // Conflicting named vessels make an unnamed Spot routing ambiguous too.
  // Keep each offer's itinerary rather than assigning it to the first bucket.
  const routeGroups = buckets.flatMap((g) =>
    buckets.some((other) => other !== g && other.key === g.key)
      ? g.offers.map((o) => ({ ...g, offers: [o] }))
      : [g],
  );
  for (const { routingKey, offers: group } of routeGroups) {
    const route = routeFromOffers(group, routingKey);
    routes.push(route);
    for (const o of group) pinned.set(o.id, { ...o, scheduleId: route.id });
  }
  return {
    options: [...independent, ...routes],
    offers: offers.map((o) => pinned.get(o.id) ?? o),
  };
}

export type OptionSourceKind = 'MATCHED' | 'PRICES_ONLY' | 'CARRIER_REFUSED' | 'SCHEDULES_ONLY';

export const OPTION_SOURCE_VI: Record<OptionSourceKind, { label: string; meaning: string; tone: 'success' | 'info' | 'neutral' }> = {
  MATCHED: {
    label: 'Giá + lịch đã đối chiếu',
    meaning: 'Giá (Prices) và lịch tàu (Schedules) được đối chiếu khớp từng chặng.',
    tone: 'success',
  },
  PRICES_ONLY: {
    label: 'Hành trình theo báo giá của hãng',
    meaning: 'Tàu, chuyến và thời gian lấy từ offer Prices (hiển thị giờ VN, nguồn UTC); chưa có lịch Schedules khớp riêng.',
    tone: 'info',
  },
  CARRIER_REFUSED: {
    label: 'Hãng không chào giá',
    meaning: 'Hãng đã trả lời cho đúng hành trình này nhưng không chào giá cho mọi sản phẩm đã tra (xem lý do).',
    tone: 'neutral',
  },
  SCHEDULES_ONLY: {
    label: 'Chưa có giá',
    meaning: 'Lịch tàu từ Schedules; hãng chưa trả giá cho đúng hành trình này.',
    tone: 'neutral',
  },
};

/** Source tag of one option, from where its itinerary and prices come from. */
export function optionSourceOf(option: ScheduleOption, prices: RoutingProductPrices): OptionSourceKind {
  if (option.routeSource === 'PRICES') return 'PRICES_ONLY';
  if (prices.qq.slot === 'PRICED' || prices.qqs.slot === 'PRICED') return 'MATCHED';
  // Every requested product explicitly refused for this routing (no answer / not linked stay "Chưa có giá").
  const requested = [prices.qq, prices.qqs].filter((p) => p.slot !== 'NOT_REQUESTED');
  return requested.length > 0 && requested.every((p) => p.slot === 'REFUSED') ? 'CARRIER_REFUSED' : 'SCHEDULES_ONLY';
}

/** API that produced an option's itinerary (legs, vessels, times). */
export function itinerarySourceVi(option: ScheduleOption): string {
  return option.routeSource === 'PRICES'
    ? `Prices API · offer legs (${option.sourceMode || 'MOCK'}, nguồn UTC, hiển thị giờ VN)`
    : `Schedules API · point-to-point (${option.sourceMode || 'MOCK'}, giờ địa phương)`;
}

/**
 * The price a quote is created from, for one option. Products are tried in a
 * fixed order (QQ, then Spot) within the requested filter; an expired product
 * never blocks a still-valid one. Unknown validity (no `offerValidTo`) is
 * usable as before. `expired` is the first expired candidate when nothing is
 * usable — the quote endpoint refuses it for LIVE and keeps TEST/MOCK history
 * drafts (accepted master-plan policy). Browser and server use this same rule.
 */
export function selectQuotableRate(
  schedule: ScheduleOption,
  criteria: {
    equipmentType?: ContainerEquipmentType;
    containerQuantity?: number;
    quoteProductFilter?: QuoteProductFilter;
  },
  offers: DemoFreightRateOffer[] = [],
  candidates?: ScheduleOption[],
  now: number = Date.now(),
): { rate: MatchedScheduleRate | null; expired: MatchedScheduleRate | null } {
  const filter = criteria.quoteProductFilter || 'ALL';
  const products: QuoteProductFilter[] =
    filter === 'ALL' ? ['QUICK_QUOTES', 'QUICK_QUOTES_SPOT'] : [filter];
  const rates = products
    .map((quoteProductFilter) =>
      matchApplicableRateForSchedule(schedule, { ...criteria, quoteProductFilter }, offers, candidates, now),
    )
    .filter((r): r is MatchedScheduleRate => Boolean(r));
  const isExpired = (r: MatchedScheduleRate) => getOfferValidity(r.offer, now).state === 'EXPIRED';
  return {
    rate: rates.find((r) => !isExpired(r)) ?? null,
    expired: rates.find(isExpired) ?? null,
  };
}

/**
 * The one price an option shows as its actionable price, and the one a quote is
 * created from: the first still-valid product (QQ, then Spot); otherwise the
 * expired candidate, flagged so screens label it as historical and do not offer
 * "Tạo báo giá". Cards, drawer, comparison, recommendation, sorting and the quote
 * endpoint all read this, so the price shown is the price quoted.
 */
export function quoteRateFor(
  schedule: ScheduleOption,
  criteria: {
    equipmentType?: ContainerEquipmentType;
    containerQuantity?: number;
    quoteProductFilter?: QuoteProductFilter;
  },
  offers: DemoFreightRateOffer[] = [],
  candidates?: ScheduleOption[],
  now: number = Date.now(),
): MatchedScheduleRate | null {
  const { rate, expired } = selectQuotableRate(schedule, criteria, offers, candidates, now);
  return rate ?? expired;
}

/**
 * The price an option may be DECIDED on — budget filter, cheapest / best-balance
 * ranking, savings in comparisons: the valid quotable price only. An expired
 * price stays visible through `quoteRateFor` (labelled history) but never
 * counts as available, cheapest or within budget.
 */
export function actionableRateFor(
  schedule: ScheduleOption,
  criteria: {
    equipmentType?: ContainerEquipmentType;
    containerQuantity?: number;
    quoteProductFilter?: QuoteProductFilter;
  },
  offers: DemoFreightRateOffer[] = [],
  candidates?: ScheduleOption[],
  now: number = Date.now(),
): MatchedScheduleRate | null {
  return selectQuotableRate(schedule, criteria, offers, candidates, now).rate;
}

/** Commercial comparison evidence; display/quotation eligibility remains separate. */
export interface CommercialPriceBasis {
  sourceMode: 'MOCK' | 'LIVE';
  currency: string;
  equipmentType: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  comparable: boolean;
  offerValidTo?: string;
  feeScope?: string;
  pricingConditions?: string;
}

export function commercialPriceBasis(
  rate: MatchedScheduleRate,
): CommercialPriceBasis {
  const { offer, breakdown } = rate;
  return {
    sourceMode: offer.sourceMode || "MOCK",
    currency: rate.currency,
    equipmentType: rate.equipmentType,
    quantity: rate.quantity,
    unitPrice: rate.unitPrice,
    totalPrice: rate.totalEstimatedPrice,
    comparable: comparableOfferScope(offer, breakdown),
    offerValidTo: offer.offerValidTo,
    feeScope: breakdown.charges?.length
      ? JSON.stringify([
          offer.receiptTypeAtOrigin || "UNKNOWN",
          offer.deliveryTypeAtDestination || "UNKNOWN",
          breakdown.charges
            .map((c) => [
              c.code,
              c.category,
              c.currency,
              c.basis,
              c.unitOfMeasure || "",
              c.locationProposal || "",
              Boolean(c.includedInComparableTotal),
              Boolean(c.alreadyIncludedInLumpSum),
              c.chargeable !== false,
            ])
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        ])
      : undefined,
    pricingConditions: JSON.stringify([
      offer.polCode,
      offer.podCode,
      offer.commodityTypeGroupNumber ?? "",
      offer.commodityGroup || "",
      offer.cargoGrossWeightKg ?? "",
      offer.cargoGrossWeightUnit || "",
      offer.dangerousGoods?.requestMode || "",
      offer.dangerousGoods?.imoClass || "",
      offer.dangerousGoods?.unNumber || "",
      Boolean(offer.isOriginLocationExchangedWithTwinCity),
      Boolean(offer.isDestinationLocationExchangedWithTwinCity),
    ]),
  };
}

export function eligibleCommercialPrice(
  price: CommercialPriceBasis | undefined,
  now = Date.now(),
): boolean {
  return Boolean(
    price &&
    ["LIVE", "MOCK"].includes(price.sourceMode) &&
    price.comparable &&
    /^[A-Z]{3}$/.test(price.currency) &&
    Number.isFinite(price.unitPrice) &&
    price.unitPrice > 0 &&
    (price.currency !== "USD" || price.unitPrice <= 100_000) &&
    Number.isFinite(price.totalPrice) &&
    Math.abs(price.totalPrice - price.unitPrice * price.quantity) <= 0.01 &&
    Number.isInteger(price.quantity) &&
    price.quantity >= 1 &&
    price.quantity <= 20 &&
    price.feeScope &&
    price.feeScope !== "[]" &&
    price.pricingConditions &&
    ["VALID", "EXPIRING_SOON"].includes(getOfferValidity(price, now).state),
  );
}

/** Undefined means equivalent, current partial subtotals — never an all-in claim. */
export function commercialComparisonIssue(
  a: CommercialPriceBasis | undefined,
  b: CommercialPriceBasis | undefined,
  now = Date.now(),
): string | undefined {
  if (!eligibleCommercialPrice(a, now) || !eligibleCommercialPrice(b, now))
    return 'Chưa đủ giá còn hiệu lực và phạm vi phí xác định để so sánh.';
  if (a!.sourceMode !== b!.sourceMode)
    return 'Giá LIVE và giá demo không được so sánh với nhau.';
  if (a!.currency !== b!.currency)
    return 'Khác tiền tệ — chưa thể so sánh giá.';
  if (a!.equipmentType !== b!.equipmentType || a!.quantity !== b!.quantity)
    return 'Khác loại hoặc số lượng container — chưa thể so sánh giá.';
  if (a!.feeScope !== b!.feeScope)
    return 'Khác phạm vi phí — chưa thể xếp hạng giá hay tính tiết kiệm.';
  if (a!.pricingConditions !== b!.pricingConditions)
    return 'Khác điều kiện tính giá — chưa thể xếp hạng giá hay tính tiết kiệm.';
  return undefined;
}

/** A USD budget is never an implicit FX conversion or a relaxed comparison policy. */
export function withinUsdBudget(rate: MatchedScheduleRate | null, budget: number, now = Date.now()): boolean {
  if (!rate || !Number.isFinite(budget) || budget < 0) return false;
  const basis = commercialPriceBasis(rate);
  return basis.currency === 'USD' && eligibleCommercialPrice(basis, now) && basis.unitPrice <= budget;
}
