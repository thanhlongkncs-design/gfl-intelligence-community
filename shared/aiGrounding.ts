/**
 * AI grounding — keeps the Copilot honest. Pure functions shared by frontend
 * (building facts) and backend (validating facts and model output):
 *
 *   1. Verified facts: built from computed schedules / rates, then validated
 *      (price, currency, dates, validity, cargo, source identity). Invalid
 *      facts are dropped and reported as uncertainty, never shown as facts.
 *   2. Answer checks: every number the model writes must appear in its inputs
 *      (facts, question, history, retrieved documents); others are flagged.
 *   3. Safety: user/email text is data, not instructions (injection patterns
 *      are detected and reported), and UI actions are whitelisted — the AI can
 *      highlight / sort / filter, never create quotations or bookings.
 */
import { isOptimizationPriority, type OptimizationPriority } from './types.ts';
import { summarizeOfferPrice } from './offerPricePresentation.ts';
import type {
  DemoFreightRateOffer,
  MatchedScheduleRate,
  PlannerSearchFilters,
  ScheduleOption,
} from './types.ts';
import {
  formatTransitDays,
  scheduleDayTime,
  knownTransitDays,
  formatTransshipment,
  transshipmentCountOf,
  getOfferValidity,
  hasGriRisk,
  buildRouteRecommendation,
  type RouteRecommendation,
} from "./shipmentInsights.ts";
import {
  buildInitialPlannerSearchFilters,
  mapPlannerFiltersToCarrierRequests,
  type NormalizedRateSearchRequest,
} from './carrierCore.ts';
import { quoteRateFor, commercialPriceBasis, commercialComparisonIssue, eligibleCommercialPrice } from './shipmentOptions.ts';
import {
  filterPlannerOptions,
  type PlannerDecisionSelection,
  computeRouteIntelligence,
} from "./intelligence.ts";
import {
  summarizeShipmentSituation,
  trackingEtaSourceLabel,
  trackingExceptionView,
} from './trackingPresentation.ts';

export interface GroundedOptionFact {
  scheduleId: string;
  carrierCode: string;
  carrierName: string;
  vessel: string;
  voyage: string;
  pol: string;
  pod: string;
  etd: string;
  eta: string;
  transitDays?: number;
  transshipments?: number;
  sourceMode: "MOCK" | "LIVE";
  /** Present only when a rate was matched to this schedule. */
  rate?: {
    productType: DemoFreightRateOffer["productType"];
    equipmentType: string;
    /** Itemized SEA (ocean freight) per container, when the carrier separated it. */
    oceanFreight?: number;
    /** Partial same-currency per-container subtotal (comparableUnitRate) — not all-in. */
    unitPrice: number;
    totalPrice: number;
    quantity: number;
    currency: string;
    comparable: boolean;
    /** Server-derived charge coverage, excluding amounts. */
    feeScope?: string;
    pricingConditions?: string;
    offerValidTo?: string;
    griRisk: boolean;
    twinCityChanged: boolean;
  };
}

export interface GroundingPayload {
  /** Server-issued id of the search these results came from (scopes provenance). */
  provenanceId?: string;
  selection?: Partial<PlannerDecisionSelection>;
  dataMode: { schedules: "MOCK" | "LIVE"; prices: "MOCK" | "LIVE" };
  route: {
    pol: string;
    pod: string;
    latestEta?: string;
    customerIdentifier?: string;
    priority?: OptimizationPriority;
  };
  cargo: {
    equipmentType?: string;
    containerQuantity?: number;
    cargoGrossWeightKg?: number;
    unconfirmedFields: string[];
  };
  recommendation?: { scheduleId: string; reasonsVi: string[] };
  /**
   * Effective price-determining conditions of the screen (same mapping as the
   * carrier rate request) and material cargo fields still awaiting confirmation.
   */
  pricing?: { conditions: PricingConditions; unconfirmed: string[] };
  options: GroundedOptionFact[];
}

/**
 * Every rate-request field that changes the quoted price, normalized to strings.
 * Recorded with each server search and rebuilt from the screen's filters: a
 * price is only verified when all of them are unchanged.
 */
export interface PricingConditions {
  equipmentType: string;
  quantity: string;
  cargoGrossWeight: string;
  commodity: string;
  hazardous: string;
  containerOwnership: string;
  serviceMode: string;
  earliestDepartureDate: string;
  latestArrivalDate: string;
  products: string;
  customerIdentifier: string;
}

export const PRICING_CONDITION_LABELS_VI: Record<keyof PricingConditions, string> = {
  equipmentType: 'loại cont',
  quantity: 'số lượng cont',
  cargoGrossWeight: 'trọng lượng hàng',
  commodity: 'nhóm hàng',
  hazardous: 'hàng nguy hiểm (IMO/UN)',
  containerOwnership: 'cont SOC / reefer không chạy lạnh',
  serviceMode: 'phương thức nhận/giao (CY/SD)',
  earliestDepartureDate: 'ngày khởi hành sớm nhất',
  latestArrivalDate: 'hạn đến',
  products: 'loại báo giá',
  customerIdentifier: 'khách hàng',
};

/** Price-determining conditions of an effective (already mapped) carrier rate request. */
export function pricingConditionsOf(req: NormalizedRateSearchRequest): PricingConditions {
  const v = (x: unknown) => (x === undefined || x === null ? '' : String(x).trim().toUpperCase());
  return {
    equipmentType: v(req.equipmentType),
    quantity: v(req.quantity),
    cargoGrossWeight: req.cargoGrossWeight === undefined ? '' : `${req.cargoGrossWeight} ${v(req.cargoGrossWeightUnit || 'KG')}`,
    commodity: `${v(req.commodityTypeGroup || 'FAK')}${req.commodityTypeGroupNumber !== undefined ? `#${req.commodityTypeGroupNumber}` : ''}`,
    hazardous: req.isHazardous ? `IMO ${v(req.imoClass)} UN ${v(req.unNumber)}` : 'NO',
    containerOwnership: `SOC:${req.shippersOwnedContainer ? 'Y' : 'N'} NOR:${req.isNonOperatingReefer ? 'Y' : 'N'}`,
    serviceMode: `${v(req.receiptTypeAtOrigin)}/${v(req.deliveryTypeAtDestination)}`,
    earliestDepartureDate: v(req.earliestDepartureDate).slice(0, 10),
    latestArrivalDate: v(req.latestArrivalDate).slice(0, 10),
    products: [...(req.productIdentifiers || [])].map(v).sort().join(','),
    customerIdentifier: v(req.customerIdentifier),
  };
}

/** Price-determining conditions of planner filters, mapped exactly like the carrier rate request. */
export function pricingConditionsForFilters(
  filters: PlannerSearchFilters,
  options?: { strictLivePrices?: boolean }
): PricingConditions {
  return pricingConditionsOf(mapPlannerFiltersToCarrierRequests(filters, options).rateRequest);
}

/** Fields whose recorded and current values differ (missing current conditions = all differ). */
export function diffPricingConditions(recorded: PricingConditions, current?: PricingConditions): Array<keyof PricingConditions> {
  return (Object.keys(PRICING_CONDITION_LABELS_VI) as Array<keyof PricingConditions>).filter(
    (k) => !current || recorded[k] !== current[k]
  );
}

/** Product filter implied by the recorded product identifiers (one product → that product). */
function productFilterOf(conditions?: PricingConditions): 'ALL' | 'QUICK_QUOTES' | 'QUICK_QUOTES_SPOT' {
  const list = conditions?.products ? conditions.products.split(',') : [];
  return list.length === 1 && (list[0] === 'QUICK_QUOTES' || list[0] === 'QUICK_QUOTES_SPOT') ? list[0] : 'ALL';
}

const MAX_OPTIONS = 8;

/** Builds grounding facts from the planner's computed data (frontend side). */
export function buildGroundingPayload(input: {
  filters: PlannerSearchFilters;
  schedules: ScheduleOption[];
  matchRate: (s: ScheduleOption) => MatchedScheduleRate | null;
  recommendation?: RouteRecommendation | null;
  dataMode: GroundingPayload['dataMode'];
  provenanceId?: string;
}): GroundingPayload {
  const { filters, schedules, matchRate, recommendation, dataMode, provenanceId } = input;
  const strictLivePrices = dataMode.prices === 'LIVE' && filters.carrierFilter !== 'MAEU';
  // DEMO preset values are legitimate DEMO conditions; anything else unconfirmed
  // (AI-extracted, or any unconfirmed value in LIVE) blocks price verification.
  const unconfirmedPricing = (filters.unconfirmedCargoFields || []).filter(
    (f) => strictLivePrices || filters.cargoFieldSources?.[f] !== 'DEMO_PRESET'
  );
  const options = schedules.slice(0, MAX_OPTIONS).map((s): GroundedOptionFact => {
    const r = matchRate(s);
    return {
      scheduleId: s.id,
      carrierCode: s.carrierCode,
      carrierName: s.carrierName,
      vessel: s.motherVessel,
      voyage: s.motherVoyage,
      pol: s.pol.unlocode,
      pod: s.pod.unlocode,
      etd: carrierTime(s.etd),
      eta: carrierTime(s.eta),
      transitDays: knownTransitDays(s.transitDays) ? s.transitDays : undefined,
      transshipments: transshipmentCountOf(s),
      sourceMode: s.sourceMode === "LIVE" ? "LIVE" : "MOCK",
      rate: r
        ? {
            productType: r.offer.productType,
            equipmentType: r.equipmentType,
            oceanFreight: summarizeOfferPrice(r.breakdown).oceanFreightAmount,
            unitPrice: r.unitPrice,
            totalPrice: r.totalEstimatedPrice,
            quantity: r.quantity,
            currency: r.currency,
            comparable: commercialPriceBasis(r).comparable,
            offerValidTo: r.offer.offerValidTo,
            griRisk: hasGriRisk(r.breakdown),
            twinCityChanged: Boolean(
              r.offer.isOriginLocationExchangedWithTwinCity ||
              r.offer.isDestinationLocationExchangedWithTwinCity,
            ),
          }
        : undefined,
    };
  });
  return {
    provenanceId,
    dataMode,
    route: {
      pol: filters.polCode,
      pod: filters.podCode,
      priority: filters.priority,
      latestEta: filters.latestEta || undefined,
      customerIdentifier: filters.customerIdentifier || undefined,
    },
    cargo: {
      equipmentType: filters.equipmentType,
      containerQuantity: filters.containerQuantity,
      cargoGrossWeightKg: filters.cargoGrossWeightKg,
      unconfirmedFields: [...(filters.unconfirmedCargoFields || [])],
    },
    recommendation: recommendation
      ? { scheduleId: recommendation.schedule.id, reasonsVi: recommendation.reasonsVi }
      : undefined,
    pricing: { conditions: pricingConditionsForFilters(filters, { strictLivePrices }), unconfirmed: unconfirmedPricing },
    options,
  };
}

const parseTime = (v: string) => scheduleDayTime(v) === undefined ? NaN : Date.parse(v.includes('T') ? v : v.replace(' ', 'T'));

/**
 * Server-side source of truth: what this backend actually returned from carrier
 * searches (see backend/provenance.ts). Only facts matching it are "verified".
 */
export interface ProvenanceResolver {
  getSchedule(id: string): ScheduleOption | undefined;
  /** Every schedule the recorded search returned: the candidate set for matching. */
  getSchedules(): ScheduleOption[];
  getOffers(): DemoFreightRateOffer[];
  /**
   * Context of the recorded search; grounding for another route/customer is not
   * verified, and prices are only verified for the equipment type and container
   * quantity the carrier search was made with.
   */
  context?: {
    pol: string;
    pod: string;
    filters?: PlannerSearchFilters;
    customerIdentifier?: string;
    equipmentType?: string;
    containerQuantity?: number;
    /** Price-determining conditions of the carrier rate request actually sent. */
    pricing?: PricingConditions;
  };
}

export interface ValidatedGrounding {
  /** Facts re-derived from server-recorded carrier data (safe to show as verified). */
  factsVi: string[];
  /** Well-formed browser-supplied facts without server provenance — shown as unverified. */
  unverifiedVi: string[];
  /** Facts rejected by validation or contradicted by server data. */
  rejectedVi: string[];
  /** Server-verified options (values taken from the server, not the browser). */
  options: GroundedOptionFact[];
  /** Each verified option with its fact line (used to check claims per option). */
  optionFacts: Array<{ option: GroundedOptionFact; factVi: string }>;
  /** IDs the AI may target with UI actions (server-verified only). */
  allowedScheduleIds: Set<string>;
}

// DCSA's established missing-date sentinel is absence, not malformed evidence.
function carrierTime(value: string): string {
  return value === 'Not provided' ? '' : value;
}

function formatProblems(o: GroundedOptionFact | undefined): string[] {
  const problems: string[] = [];
  if (!o || typeof o.scheduleId !== 'string' || !o.scheduleId) problems.push('thiếu mã lịch tàu');
  if (!/^[A-Z]{4}$/.test(String(o?.carrierCode))) problems.push('mã hãng tàu không hợp lệ');
  if (o?.sourceMode !== 'MOCK' && o?.sourceMode !== 'LIVE') problems.push('không rõ nguồn dữ liệu');
  const etd = parseTime(String(o?.etd));
  const eta = parseTime(String(o?.eta));
  if (
    (o?.etd && !Number.isFinite(etd)) ||
    (o?.eta && !Number.isFinite(eta)) ||
    (Number.isFinite(etd) && Number.isFinite(eta) && eta < etd)
  )
    problems.push("ngày ETD/ETA không hợp lệ");
  if (
    o?.transitDays !== undefined &&
    (!Number.isInteger(o.transitDays) ||
      o.transitDays < 0 ||
      o.transitDays > 120)
  ) {
    problems.push("số ngày transit bất thường");
  }
  return problems;
}

function rateProblems(rate: NonNullable<GroundedOptionFact['rate']>, sourceMode: string, now: number): string[] {
  const p: string[] = [];
  if (
    !Number.isFinite(rate.unitPrice) ||
    rate.unitPrice <= 0 ||
    (rate.currency === "USD" && rate.unitPrice > 100_000)
  )
    p.push("đơn giá");
  if (!/^[A-Z]{3}$/.test(String(rate.currency))) p.push('tiền tệ');
  if (!Number.isInteger(rate.quantity) || rate.quantity < 1 || rate.quantity > 20) p.push('số lượng cont');
  if (!Number.isFinite(rate.totalPrice) || Math.abs(rate.unitPrice * rate.quantity - rate.totalPrice) > 0.01) p.push('tổng tiền không khớp đơn giá × số lượng');
  const validity = getOfferValidity({ offerValidTo: rate.offerValidTo, sourceMode: sourceMode as 'MOCK' | 'LIVE' }, now);
  if (validity.state === 'EXPIRED' && sourceMode === 'LIVE') p.push('giá LIVE đã hết hiệu lực');
  return p;
}

function describeOption(o: GroundedOptionFact, label: string, now: number): string {
  const r = o.rate;
  const price = r
    ? ` · ${getOfferValidity(r, now).state === 'EXPIRED' ? 'Giá lịch sử đã hết hiệu lực: ' : ''}${r.unitPrice} ${r.currency}/${r.equipmentType} (phần phí theo container${r.oceanFreight !== undefined && r.oceanFreight !== r.unitPrice ? `, trong đó cước biển SEA ${r.oceanFreight} ${r.currency}` : ''}), tổng phần phí theo container ${r.totalPrice} ${r.currency} cho ${r.quantity} cont (không phải all-in)${r.comparable ? '' : ' (chưa so sánh trực tiếp được)'}${r.griRisk ? ' · có thể tăng GRI' : ''}${r.twinCityChanged ? ' · hãng đổi sang thành phố lân cận' : ''}${r.offerValidTo ? ` · hiệu lực đến ${r.offerValidTo.slice(0, 16).replace('T', ' ')}` : ''}`
    : ' · chưa có giá khớp';
  return `${o.vessel || o.scheduleId} ${o.voyage} (${o.carrierName}, id ${o.scheduleId}) ${label}: ${o.pol}→${o.pod}, ETD ${o.etd || "chưa có"}, ETA ${o.eta || "chưa có"}, ${formatTransitDays(o.transitDays)}, ${formatTransshipment({ transshipmentCount: o.transshipments })}${price}.`;
}

/** Builds the fact for a server-recorded schedule, deriving the rate from server-recorded offers. */
function serverFact(
  schedule: ScheduleOption,
  offers: DemoFreightRateOffer[],
  criteria: {
    equipmentType?: string;
    quantity?: number;
    quoteProductFilter?: 'ALL' | 'QUICK_QUOTES' | 'QUICK_QUOTES_SPOT';
  },
  /** All server-recorded schedules: an offer matching several is ambiguous and never attached (same rule as Planner). */
  candidateSchedules: ScheduleOption[],
  now: number = Date.now(),
): GroundedOptionFact {
  // Same price the Planner shows and quotes (valid product first, else labelled history).
  const r = quoteRateFor(
    schedule,
    {
      equipmentType:
        (criteria.equipmentType as MatchedScheduleRate['equipmentType']) ||
        '40HC',
      containerQuantity: criteria.quantity,
      quoteProductFilter: criteria.quoteProductFilter || 'ALL',
    },
    offers,
    // Always candidate-scoped: include the schedule itself so a lone record still matches uniquely.
    candidateSchedules.some((c) => c.id === schedule.id)
      ? candidateSchedules
      : [...candidateSchedules, schedule],
    now,
  );
  const comparisonBasis = r ? commercialPriceBasis(r) : undefined;
  return {
    scheduleId: schedule.id,
    carrierCode: schedule.carrierCode,
    carrierName: schedule.carrierName,
    vessel: schedule.motherVessel,
    voyage: schedule.motherVoyage,
    pol: schedule.pol.unlocode,
    pod: schedule.pod.unlocode,
    etd: carrierTime(schedule.etd),
    eta: carrierTime(schedule.eta),
    transitDays: knownTransitDays(schedule.transitDays)
      ? schedule.transitDays
      : undefined,
    transshipments: transshipmentCountOf(schedule),
    sourceMode: schedule.sourceMode === "LIVE" ? "LIVE" : "MOCK",
    rate: r
      ? {
          productType: r.offer.productType,
          equipmentType: r.equipmentType,
          oceanFreight: summarizeOfferPrice(r.breakdown).oceanFreightAmount,
          unitPrice: r.unitPrice,
          totalPrice: r.totalEstimatedPrice,
          quantity: r.quantity,
          currency: r.currency,
          comparable: comparisonBasis!.comparable,
          feeScope: comparisonBasis?.feeScope,
          pricingConditions: comparisonBasis?.pricingConditions,
          offerValidTo: r.offer.offerValidTo,
          griRisk: hasGriRisk(r.breakdown),
          twinCityChanged: Boolean(
            r.offer.isOriginLocationExchangedWithTwinCity ||
            r.offer.isDestinationLocationExchangedWithTwinCity,
          ),
        }
      : undefined,
  };
}

/**
 * Validates browser-supplied grounding against the server's provenance.
 * - Without a resolver (or for unknown IDs) nothing is "verified": well-formed
 *   facts are returned as unverified, malformed ones are rejected.
 * - For server-recorded schedules, identity must match and the rate is
 *   re-derived from server-recorded offers; browser numbers are only compared.
 * - The recommendation is recomputed on the server from verified options.
 */
export function validateGrounding(
  payload: unknown,
  now: number = Date.now(),
  resolver?: ProvenanceResolver
): ValidatedGrounding {
  const result: ValidatedGrounding = {
    factsVi: [],
    unverifiedVi: [],
    rejectedVi: [],
    options: [],
    optionFacts: [],
    allowedScheduleIds: new Set(),
  };
  const p = payload as Partial<GroundingPayload> | undefined;
  if (!p || !Array.isArray(p.options)) return result;
  // A search recorded for another route or customer must not verify this screen.
  const ctx = resolver?.context;
  if (
    resolver &&
    ctx &&
    (ctx.pol !== p.route?.pol ||
      ctx.pod !== p.route?.pod ||
      (ctx.customerIdentifier || '') !== (p.route?.customerIdentifier || ''))
  ) {
    result.rejectedVi.push(
      'Bộ lọc hiện tại (tuyến hoặc khách hàng) khác lần tìm kiếm đã ghi nhận — không dùng dữ liệu cũ làm căn cứ. Hãy tra cứu lại.'
    );
    resolver = undefined;
  }
  const offers = resolver?.getOffers() ?? [];
  const verifiedSchedules: ScheduleOption[] = [];

  // Prices are only certified for the exact conditions the recorded search was
  // priced with (equipment, quantity, weight, commodity, hazardous, SOC/NOR,
  // CY/SD, dates, quotation products, customer) and only once confirmed.
  const searchedEquipment = resolver?.context?.equipmentType;
  const searchedQuantity = resolver?.context?.containerQuantity;
  const recordedPricing = resolver?.context?.pricing;
  const cargoKnown = Boolean(searchedEquipment) && Number.isInteger(searchedQuantity) && Boolean(recordedPricing);
  const changedPricing = recordedPricing ? diffPricingConditions(recordedPricing, p.pricing?.conditions) : [];
  const unconfirmedPricing = Array.isArray(p.pricing?.unconfirmed) ? p.pricing!.unconfirmed.map(String) : [];
  const pricingBlockedVi = !cargoKnown
    ? ''
    : changedPricing.length
    ? `điều kiện tính giá đã đổi so với lần tra cứu (${changedPricing.map((k) => PRICING_CONDITION_LABELS_VI[k]).join(', ')})`
    : unconfirmedPricing.length
    ? `điều kiện tính giá chưa được xác nhận (${unconfirmedPricing.join(', ')})`
    : '';
  let pricingNoticeDone = false;

  const submitted = p.options.slice(0, MAX_OPTIONS) as GroundedOptionFact[];
  const authority = resolver?.getSchedules() || [];
  // Browser omission, reordering or duplicate IDs cannot change the decision universe.
  const byId = new Map(submitted.map((o) => [o?.scheduleId, o]));
  const inputs = [
    ...authority.map(
      (s) =>
        byId.get(s.id) ??
        serverFact(
          s,
          cargoKnown ? offers : [],
          {
            equipmentType: searchedEquipment,
            quantity: searchedQuantity,
            quoteProductFilter: productFilterOf(recordedPricing),
          },
          authority,
          now,
        ),
    ),
    ...submitted.filter((o) => !resolver?.getSchedule(o?.scheduleId)),
  ];
  for (const o of inputs) {
    const server = resolver?.getSchedule(o?.scheduleId);
    const clientProblems = formatProblems(o);
    if (server && clientProblems.length)
      result.rejectedVi.push(
        `Dữ kiện trình duyệt của ${server.id} không hợp lệ (${clientProblems.join(", ")}); dùng dữ kiện máy chủ.`,
      );
    const problems = formatProblems(
      server ? serverFact(server, [], {}, authority, now) : o,
    );
    if (problems.length) {
      result.rejectedVi.push(
        `Phương án ${o?.vessel || o?.scheduleId || "?"} bị loại (${problems.join(", ")}).`,
      );
      continue;
    }
    if (!server) {
      const clientRate =
        o.rate && rateProblems(o.rate, o.sourceMode, now).length === 0
          ? o.rate
          : undefined;
      result.unverifiedVi.push(
        describeOption(
          { ...o, rate: clientRate },
          "[CHƯA XÁC MINH — do trình duyệt gửi, máy chủ không có bản ghi]",
          now,
        ),
      );
      continue;
    }
    const mismatch =
      server.carrierCode !== o.carrierCode ||
      server.motherVessel !== o.vessel ||
      carrierTime(server.etd) !== carrierTime(o.etd) ||
      carrierTime(server.eta) !== carrierTime(o.eta) ||
      (o.transitDays !== undefined && o.transitDays !== server.transitDays) ||
      (o.transshipments !== undefined &&
        o.transshipments !== transshipmentCountOf(server)) ||
      (server.sourceMode === "LIVE" ? "LIVE" : "MOCK") !== o.sourceMode;
    if (mismatch) {
      result.rejectedVi.push(
        `Phương án ${o.vessel} (id ${o.scheduleId}) không khớp dữ liệu máy chủ đã trả về — dùng bản của máy chủ.`,
      );
    }
    const claimedEquipment = o.rate?.equipmentType ?? p.cargo?.equipmentType;
    const claimedQuantity = o.rate?.quantity ?? p.cargo?.containerQuantity;
    const cargoMismatch =
      cargoKnown &&
      ((p.cargo?.equipmentType !== undefined && p.cargo.equipmentType !== searchedEquipment) ||
        (p.cargo?.containerQuantity !== undefined && p.cargo.containerQuantity !== searchedQuantity));
    if (!cargoMismatch && cargoKnown && (
      (claimedEquipment !== undefined && claimedEquipment !== searchedEquipment) ||
      (claimedQuantity !== undefined && claimedQuantity !== searchedQuantity)
    )) {
      result.rejectedVi.push(`Điều kiện giá trình duyệt của ${server.id} không khớp; dùng điều kiện máy chủ đã tra cứu.`);
    }
    const fact = serverFact(
      server,
      cargoKnown ? offers : [],
      {
        equipmentType: searchedEquipment,
        quantity: searchedQuantity,
        quoteProductFilter: productFilterOf(recordedPricing),
      },
      resolver?.getSchedules() ?? [server],
      now,
    );
    if (!cargoKnown && o.rate) {
      result.rejectedVi.push(
        `Lần tìm kiếm không ghi nhận loại cont / số lượng / điều kiện tính giá — giá của ${o.vessel} không được xác minh.`,
      );
    } else if (cargoMismatch) {
      result.rejectedVi.push(
        `Giá của ${o.vessel} chỉ được xác minh cho ${searchedQuantity} × ${searchedEquipment} (điều kiện đã tra cứu), không cho ${claimedQuantity ?? "?"} × ${claimedEquipment ?? "?"} — hãy tra cứu lại với điều kiện mới.`,
      );
      fact.rate = undefined;
    } else if (pricingBlockedVi && fact.rate) {
      if (!pricingNoticeDone) {
        result.rejectedVi.push(
          `Giá không được xác minh: ${pricingBlockedVi} — hãy xác nhận / tra cứu lại.`,
        );
        pricingNoticeDone = true;
      }
      fact.rate = undefined;
    }
    if (
      !cargoMismatch &&
      !pricingBlockedVi &&
      o.rate &&
      fact.rate &&
      (o.rate.unitPrice !== fact.rate.unitPrice ||
        o.rate.currency !== fact.rate.currency ||
        o.rate.totalPrice !== fact.rate.totalPrice)
    ) {
      result.rejectedVi.push(
        `Giá trình duyệt gửi cho ${o.vessel} khác giá máy chủ đã trả về — dùng giá máy chủ.`,
      );
    } else if (
      cargoKnown &&
      !cargoMismatch &&
      !pricingBlockedVi &&
      o.rate &&
      !fact.rate
    ) {
      result.rejectedVi.push(
        `Máy chủ không có báo giá khớp cho ${o.vessel} — bỏ giá do trình duyệt gửi.`,
      );
    }
    if (fact.rate && rateProblems(fact.rate, fact.sourceMode, now).length) {
      result.rejectedVi.push(
        `Giá của ${fact.vessel} bị loại (${rateProblems(fact.rate, fact.sourceMode, now).join(", ")}).`,
      );
      fact.rate = undefined;
    }
    result.options.push(fact);
    result.allowedScheduleIds.add(fact.scheduleId);
    verifiedSchedules.push(server);
    const factVi = describeOption(
      fact,
      fact.sourceMode === "LIVE"
        ? "[LIVE · máy chủ xác minh]"
        : "[DEMO · máy chủ xác minh]",
      now,
    );
    result.factsVi.push(factVi);
    result.optionFacts.push({ option: fact, factVi });
  }

  // Recommendation recomputed on the server from verified data only. Price-based
  // ranking uses ONLY the recorded search's cargo (equipment × quantity) and its
  // offers; without recorded cargo, price is left out of the recommendation.
  if (verifiedSchedules.length && p.route) {
    const recEquipment = searchedEquipment as PlannerSearchFilters['equipmentType'] | undefined;
    const recQuantity = searchedQuantity;
    // Conditions on screen differ from (or are unconfirmed vs.) the recorded search → no price-based conclusion.
    const screenCargoChanged =
      Boolean(pricingBlockedVi) ||
      (p.cargo?.equipmentType !== undefined && p.cargo.equipmentType !== recEquipment) ||
      (p.cargo?.containerQuantity !== undefined && p.cargo.containerQuantity !== recQuantity);
    const priceable = cargoKnown && !screenCargoChanged;
    const rankingOffers = priceable ? offers : []; // explicit [] — never fall back to DEMO offers
    const filters: PlannerSearchFilters = {
      ...buildInitialPlannerSearchFilters("MOCK", new Date(now)),
      maxTransshipments: 99,
      ...(ctx?.filters || {}),
      polCode: p.route.pol,
      podCode: p.route.pod,
      latestEta: p.route.latestEta || "",
      ...(isOptimizationPriority(p.route.priority)
        ? { priority: p.route.priority }
        : {}),
      equipmentType: recEquipment || "40HC",
      containerQuantity: priceable ? recQuantity : undefined,
      quoteProductFilter: productFilterOf(recordedPricing),
    };
    const decisionFilters = { ...filters, ...(p.selection || {}) };
    const universe = filterPlannerOptions(
      verifiedSchedules,
      decisionFilters,
      rankingOffers,
      now,
      authority,
    );
    const ranking = computeRouteIntelligence(
      universe,
      decisionFilters,
      rankingOffers,
      now,
      authority,
    );
    // Verifier sees every eligible source option; prompt text stays bounded below.
    const universeIds = new Set(universe.map((s) => s.id));
    result.optionFacts = result.optionFacts.filter((f) =>
      universeIds.has(f.option.scheduleId),
    );
    result.options = result.options.filter((o) =>
      universeIds.has(o.scheduleId),
    );
    result.allowedScheduleIds = new Set(
      result.options.map((o) => o.scheduleId),
    );
    const importantIds = [
      ranking.recommendedOption?.id,
      ranking.lowestPriceOption?.id,
      ranking.bestBalanceOption?.id,
      ranking.earliestEtaOption?.id,
      ranking.shortestTransitOption?.id,
      ranking.fewestTransshipmentOption?.id,
      computeRouteIntelligence(
        universe,
        { ...decisionFilters, priority: "EARLIEST_ETD" },
        rankingOffers,
        now,
        authority,
      ).recommendedOption?.id,
    ];
    const shownIds = [
      ...new Set([
        ...importantIds.filter((id): id is string => Boolean(id)),
        ...result.options.map((o) => o.scheduleId),
      ]),
    ].slice(0, MAX_OPTIONS);
    result.factsVi = shownIds.map(
      (id) =>
        result.optionFacts.find((f) => f.option.scheduleId === id)!.factVi,
    );
    if (universe.length > MAX_OPTIONS)
      result.factsVi.unshift(
        `Phạm vi quyết định: toàn bộ ${universe.length} phương án khớp bộ lọc đã xác minh; ngữ cảnh hiển thị tối đa ${MAX_OPTIONS} phương án tiêu biểu.`,
      );
    const rec = buildRouteRecommendation(
      ranking,
      (s) =>
        priceable
          ? quoteRateFor(
              s,
              {
                equipmentType: filters.equipmentType,
                containerQuantity: filters.containerQuantity,
                quoteProductFilter: productFilterOf(recordedPricing),
              },
              rankingOffers,
              // Ambiguity is judged against every recorded schedule, not only the verified subset.
              resolver?.getSchedules() ?? verifiedSchedules,
              now,
            )
          : null,
      now,
    );
    if (rec) {
      const basis = priceable
        ? `theo ${recQuantity} × ${recEquipment} đã tra cứu`
        : screenCargoChanged && cargoKnown
        ? `không xếp hạng theo giá — điều kiện hàng hiện tại khác lần tra cứu (${recQuantity} × ${recEquipment})`
        : 'không xếp hạng theo giá — lần tìm kiếm không ghi nhận loại cont / số lượng';
      result.factsVi.unshift(
        `Khuyến nghị (máy chủ tính lại, tất định, ${basis}): id ${rec.schedule.id} — ${rec.reasonsVi.join('; ')}.`
      );
    }
  }

  const cargo = p.cargo;
  if (cargo) {
    const unconfirmed = new Set(cargo.unconfirmedFields || []);
    const qty = cargo.containerQuantity;
    const kg = cargo.cargoGrossWeightKg;
    // User inputs, not carrier facts: listed separately.
    result.unverifiedVi.push(
      `Thông tin hàng do người dùng nhập: ${qty !== undefined && !unconfirmed.has('containerQuantity') ? `${qty} cont` : 'số lượng chưa xác nhận'} ${cargo.equipmentType || ''}, ${kg !== undefined && !unconfirmed.has('cargoGrossWeightKg') ? `${kg} kg` : 'trọng lượng chưa xác nhận'}.`
    );
  }
  return result;
}

// -----------------------------------------------------------------------------
// Answer checks
// -----------------------------------------------------------------------------

/** Normalized numbers (≥ 10) found in a text; "1,780" / "1.780" → 1780, "12.5" → 12.5. */
export function extractNumbers(text: string, min = 10): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?/g)) {
    const raw = m[0];
    let n: number;
    if (/^\d{1,3}([.,]\d{3})+$/.test(raw)) n = Number(raw.replace(/[.,]/g, ''));
    else if (/^\d{1,3}([.,]\d{3})+[.,]\d+$/.test(raw)) {
      const dec = raw.slice(-3).match(/[.,](\d+)$/);
      n = Number(raw.replace(/[.,]\d+$/, '').replace(/[.,]/g, '') + (dec ? `.${dec[1]}` : ''));
    } else n = Number(raw.replace(',', '.'));
    if (Number.isFinite(n) && n >= min) out.push(n);
  }
  return out;
}

/** Numbers stated in the answer that appear nowhere in the model's inputs. */
export function findUnverifiedNumbers(answer: string, sources: string[]): number[] {
  const allowed = new Set<number>();
  for (const s of sources) for (const n of extractNumbers(s)) allowed.add(n);
  const unverified = extractNumbers(answer).filter((n) => !allowed.has(n));
  return [...new Set(unverified)];
}

/** Money amounts such as "$1,780", "1.780 USD", "1450 EUR", "3.560 đ". */
// An amount is not glued to letters/digits before it (container "HAMU2763773") and the currency word is not the
// start of a longer word after it ("2763773 đã" is not "2763773 đ").
const MONEY_RE = /(?:US\$|\$|€)\s?\d[\d.,]*|(?<![\p{L}\d])\d[\d.,]*\s?(?:USD|EUR|VND|GBP|SGD|đồng|đô|đ|\$)(?![\p{L}])/giu;
/** Amount of one money match, any size (small amounts such as "$5" included). */
const moneyAmount = (m: string): number | undefined => extractNumbers(m, 0)[0];

export type AnswerVerification = 'VERIFIED' | 'PARTIAL' | 'UNVERIFIED';

export interface AnswerAssessment {
  status: AnswerVerification;
  /** Reply with unsupported / wrong-context money amounts replaced by a marker. */
  reply: string;
  /** Interpretation, checked and redacted the same way. */
  interpretation: string;
  unsupportedNumbers: number[];
  wrongContextNumbers: number[];
  notesVi: string[];
  /**
   * Claim sentences NOT grounded by verified carrier facts (0 = plain conversation
   * or answers fully traced to verified options): only these need approved documents.
   */
  ungroundedClaims: number;
}

/** Commercial / schedule vocabulary: such sentences are claims that need a source. */
const COMMERCIAL_RE =
  /(giá|cước|phí|phụ phí|báo giá|chào giá|giảm|tăng|chiết khấu|khuyến mãi|bao gồm|miễn phí|hiệu lực|hết hạn|ưu đãi|đặt chỗ|booking|quotation|offer|rate|freight|surcharge|discount|included|valid|usd|eur|vnd|\$|transit|eta|etd|ngày đi|ngày đến|chuyển tải|cut-?off|vgm|chứng từ)/i;

const fold = (t: string) =>
  t.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase();

/** Dates as comparable keys: "2026-11-04" → ["2026-11-04","11-04"], "04/11" → ["11-04"]. */
function extractDateKeys(text: string): { keys: Set<string>; stripped: string } {
  const keys = new Set<string>();
  // Also ISO date-times ("2026-12-06T00:30:00+03:00"): the date is the key, the clock part is ignored
  // (otherwise the year/month leak out as loose numbers and a wrong day slips through).
  let stripped = text.replace(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?!\d)/g, (_m, y, mo, d) => {
    keys.add(`${y}-${mo}-${d}`);
    keys.add(`${mo}-${d}`);
    return ' ';
  });
  stripped = stripped.replace(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g, (_m, d, mo, y) => {
    const md = `${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    keys.add(y ? `${y}-${md}` : md);
    if (y) keys.add(md);
    return ' ';
  });
  stripped = stripped.replace(/\b\d{1,2}:\d{2}\b/g, ' '); // clock times
  return { keys, stripped };
}

function splitSentences(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?;])\s+(?=[^\d])/)
    .map((x) => x.trim())
    .filter(Boolean);
}

interface SourceIndex {
  nums: Set<number>;
  dates: Set<string>;
  /** Amounts that appear as money ("1780 USD", "$5") in the source. */
  money: Set<number>;
}

interface SentenceVerdict {
  level: 'TRACED' | 'NEUTRAL' | 'PARTIAL' | 'UNVERIFIED';
  noteVi?: string;
  redact: Set<number>;
  unsupported: number[];
  wrongContext: number[];
  /** The single verified option the sentence is about (when there is one). */
  anchor?: GroundedOptionFact;
}

// --- Role-aware checks: a figure must match the field it is stated as ----------

interface RoleIssue {
  /** true = contradicts the verified field; false = cannot be decided (ambiguous). */
  wrong: boolean;
  textVi: string;
  money?: number;
}

const EQUIPMENT_RE = /\b(20gp|40gp|40hc|45hc|20dc|40dc|20rf|40rf|40rh)\b/g;

function currencyOf(m: string): string | undefined {
  const t = m.toLowerCase();
  if (/usd|us\$|\$|đô/.test(t)) return 'USD';
  if (/eur|€/.test(t)) return 'EUR';
  if (/vnd|đồng|đ/.test(t)) return 'VND';
  if (/gbp/.test(t)) return 'GBP';
  if (/sgd/.test(t)) return 'SGD';
  return undefined;
}

const DATE_CUES: Array<['etd' | 'eta' | 'valid', RegExp]> = [
  ['valid', /hieu luc|het han|con han|han bao gia|valid|expir/g],
  ['etd', /etd|khoi hanh|ngay di|roi cang|xuat phat|depart|tau chay|chay ngay/g],
  ['eta', /eta|cap cang|ngay den|du kien den|den cang|toi cang|arriv/g],
];
const DATE_ROLE_VI = { etd: 'ETD', eta: 'ETA', valid: 'ngày hết hiệu lực' } as const;

/** Nearest date cue before a date (the last one mentioned wins). */
function dateCue(before: string): 'etd' | 'eta' | 'valid' | undefined {
  let best: 'etd' | 'eta' | 'valid' | undefined;
  let at = -1;
  for (const [role, re] of DATE_CUES) {
    for (const m of before.matchAll(re)) if (m.index! > at) { at = m.index!; best = role; }
  }
  return best;
}

const near = (a: number, b: number | undefined) => b !== undefined && Math.abs(a - b) < 0.01;

/**
 * Checks each figure of a sentence against the structured field it is stated as
 * (unit vs total price, currency, equipment, quantity, transit days, transshipments,
 * ETD / ETA / validity incl. year, quotation product) of ONE verified option.
 */
function roleIssues(sentence: string, o: GroundedOptionFact): RoleIssue[] {
  const f = fold(sentence);
  const r = o.rate;
  const issues: RoleIssue[] = [];
  const spans: Array<[number, number]> = [];

  let prevEnd = 0;
  for (const m of sentence.matchAll(MONEY_RE)) {
    const start = m.index!;
    const end = start + m[0].length;
    spans.push([start, end]);
    const amount = moneyAmount(m[0]);
    const before = f.slice(Math.max(prevEnd, start - 30), start);
    const after = f.slice(end, end + 24);
    prevEnd = end;
    if (amount === undefined || !r) continue; // unpriced option: amounts already fail upstream
    const cur = currencyOf(m[0]);
    if (cur && cur !== r.currency) {
      issues.push({ wrong: true, money: amount, textVi: `${m[0].trim()} sai tiền tệ (báo giá bằng ${r.currency})` });
      continue;
    }
    const unitCue = /^\s*(\/|moi\b|per\b|each\b)/.test(after) || /(don gia|moi cont|per container|unit)/.test(before);
    const totalCue =
      /(tong|total|ca lo|toan bo)/.test(before) ||
      /^\s*(cho|for)\s+\d+\s*(x|×)?\s*(cont|container|20gp|40gp|40hc|45hc)/.test(after);
    const role = unitCue && !totalCue ? 'unit' : totalCue && !unitCue ? 'total' : undefined;
    const sea = r.oceanFreight !== undefined && role !== 'total' && near(amount, r.oceanFreight);
    const ok =
      sea ||
      (role === 'unit' ? near(amount, r.unitPrice) : role === 'total' ? near(amount, r.totalPrice) : near(amount, r.unitPrice) || near(amount, r.totalPrice));
    if (!ok) {
      issues.push({
        wrong: true,
        money: amount,
        textVi:
          role === 'unit'
            ? `${amount} ${r.currency} không phải đơn giá/cont (${r.unitPrice})`
            : role === 'total'
            ? `${amount} ${r.currency} không phải tổng (${r.totalPrice} cho ${r.quantity} cont)`
            : `${amount} ${r.currency} không khớp đơn giá hay tổng`,
      });
    }
  }

  let prevDate = 0;
  for (const m of sentence.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b|\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g)) {
    const start = m.index!;
    spans.push([start, start + m[0].length]);
    const year = m[1] || m[6];
    const md = m[1] ? `${m[2]}-${m[3]}` : `${m[5].padStart(2, '0')}-${m[4].padStart(2, '0')}`;
    const cue = dateCue(f.slice(Math.max(prevDate, start - 40), start));
    prevDate = start + m[0].length;
    const fields = { etd: o.etd, eta: o.eta, valid: r?.offerValidTo };
    const matches = (v?: string) => Boolean(v) && v!.slice(5, 10) === md && (!year || v!.slice(0, 4) === year);
    if (cue ? !matches(fields[cue]) : !Object.values(fields).some(matches)) {
      issues.push({
        wrong: true,
        textVi: cue
          ? `${m[0]} không phải ${DATE_ROLE_VI[cue]} (${fields[cue]?.slice(0, 10) || 'không có'})`
          : `${m[0]} không khớp ETD/ETA/hiệu lực`,
      });
    }
  }

  // Unit-bearing numbers, with money and dates masked out.
  let masked = f;
  for (const [a, b] of spans) masked = masked.slice(0, a) + ' '.repeat(b - a) + masked.slice(b);
  for (const m of masked.matchAll(/\b(\d+)\s*(ngay|days?)\b/g)) {
    const pre = masked.slice(Math.max(0, m.index! - 14), m.index!);
    if (/(con|sau|truoc|trong vong|hieu luc|han|cach|vong)\s*$/.test(pre)) continue; // not a transit duration
    if (!knownTransitDays(o.transitDays))
      issues.push({
        wrong: false,
        textVi: "chưa có thời gian vận chuyển để xác minh",
      });
    else if (Number(m[1]) !== o.transitDays)
      issues.push({
        wrong: true,
        textVi: `${m[1]} ngày không phải thời gian transit (${o.transitDays} ngày)`,
      });
  }
  if (r) {
    for (const m of masked.matchAll(/\b(\d+)\s*(?:x|×)?\s*(conts?|containers?|teu|20gp|40gp|40hc|45hc)\b/g)) {
      if (Number(m[1]) !== r.quantity) issues.push({ wrong: true, textVi: `${m[1]} cont không phải số lượng đã báo giá (${r.quantity})` });
    }
    for (const m of f.matchAll(EQUIPMENT_RE)) {
      if (m[1].toUpperCase() !== r.equipmentType.toUpperCase()) issues.push({ wrong: true, textVi: `${m[1].toUpperCase()} không phải loại cont đã báo giá (${r.equipmentType})` });
    }
    if (/\bspot\b/.test(f) && r.productType !== 'QUICK_QUOTES_SPOT') issues.push({ wrong: true, textVi: 'báo giá không phải Spot' });
    if (/quick ?quotes?\b(?!\s*spot)/.test(f) && r.productType === 'QUICK_QUOTES_SPOT') issues.push({ wrong: true, textVi: 'báo giá là Spot, không phải Quick Quotes' });
  }
  for (const m of masked.matchAll(/\b(\d+)\s*(chuyen tai|transship)/g)) {
    if (Number(m[1]) !== o.transshipments) issues.push({ wrong: true, textVi: `${m[1]} chuyển tải (thực tế ${o.transshipments})` });
  }
  if (
    /(di thang|khong (co )?chuyen tai|direct|truc tiep)/.test(f) &&
    o.transshipments === undefined
  )
    issues.push({
      wrong: false,
      textVi: "chưa rõ chuyển tải, không xác minh đi thẳng",
    });
  if (
    /(di thang|khong (co )?chuyen tai|direct|truc tiep)/.test(f) &&
    (o.transshipments ?? 0) > 0
  ) {
    issues.push({
      wrong: true,
      textVi: `không đi thẳng (${o.transshipments} chuyển tải)`,
    });
  }
  return issues;
}

/** Superlatives that are checkable against the verified options. */
const RANKING_RE =
  /(re nhat|thap nhat|cheapest|lowest|dat nhat|cao nhat|most expensive|highest|nhanh nhat|ngan nhat|fastest|shortest|som nhat|earliest|it chuyen tai nhat|fewest transshipments)/;

const timeOf = parseTime;

/** Superlative claims ("rẻ nhất", "đến sớm nhất", …) checked against every verified option. */
function eligiblePrice(o: GroundedOptionFact, now: number): boolean {
  return Boolean(
    o.rate &&
    eligibleCommercialPrice({ ...o.rate, sourceMode: o.sourceMode }, now),
  );
}

function comparablePrices(
  a: GroundedOptionFact,
  b: GroundedOptionFact,
  now: number,
): boolean {
  return Boolean(
    a.rate &&
    b.rate &&
    !commercialComparisonIssue(
      { ...a.rate, sourceMode: a.sourceMode },
      { ...b.rate, sourceMode: b.sourceMode },
      now,
    ),
  );
}

function rankingIssues(
  f: string,
  o: GroundedOptionFact,
  peers: GroundedOptionFact[],
  now: number,
): RoleIssue[] {
  const out: RoleIssue[] = [];
  const priced = peers.filter(
    (p) => p.rate && getOfferValidity(p.rate, now).state !== 'EXPIRED',
  );
  const priceRank = (cheapest: boolean, label: string) => {
    if (!o.rate)
      return out.push({
        wrong: true,
        textVi: `phương án chưa có giá nên không thể "${label}"`,
      });
    if (
      !eligiblePrice(o, now) ||
      priced.some((p) => !comparablePrices(o, p, now))
    ) {
      return out.push({
        wrong: false,
        textVi: `giá hết hạn hoặc khác tiền tệ / nguồn / thiết bị / phạm vi phí — không xếp hạng "${label}" được`,
      });
    }
    if (
      priced.some((p) =>
        cheapest
          ? p.rate!.unitPrice < o.rate!.unitPrice
          : p.rate!.unitPrice > o.rate!.unitPrice,
      )
    ) {
      out.push({ wrong: true, textVi: `không phải phương án ${label}` });
    }
  };
  if (/(re nhat|thap nhat|cheapest|lowest)/.test(f)) priceRank(true, 'rẻ nhất');
  if (/(dat nhat|cao nhat|most expensive|highest)/.test(f))
    priceRank(false, 'đắt nhất');
  if (
    /(nhanh nhat|ngan nhat|fastest|shortest)/.test(f) &&
    knownTransitDays(o.transitDays) &&
    peers.some(
      (p) => knownTransitDays(p.transitDays) && p.transitDays < o.transitDays!,
    )
  ) {
    out.push({ wrong: true, textVi: "không phải transit ngắn nhất" });
  }
  if (
    /(nhanh nhat|ngan nhat|fastest|shortest)/.test(f) &&
    !knownTransitDays(o.transitDays)
  )
    out.push({ wrong: false, textVi: "chưa có transit để xếp hạng" });
  if (/(it chuyen tai nhat|fewest transshipments)/.test(f)) {
    if (o.transshipments === undefined)
      out.push({ wrong: false, textVi: "chưa rõ chuyển tải để xếp hạng" });
    else if (
      peers.some(
        (p) =>
          p.transshipments !== undefined &&
          p.transshipments < o.transshipments!,
      )
    )
      out.push({ wrong: true, textVi: "không phải ít chuyển tải nhất" });
  }
  const early = f.match(/(\S+\s+)?(\S+\s+)?(som nhat|earliest)/);
  if (early) {
    const byEtd = /(khoi hanh|etd|di|chay)\s/.test(early[0]);
    const key = (p: GroundedOptionFact) => timeOf(byEtd ? p.etd : p.eta);
    if (!Number.isFinite(key(o)))
      out.push({ wrong: false, textVi: "chưa có ngày để xếp hạng" });
    if (peers.some((p) => Number.isFinite(key(p)) && key(p) < key(o)))
      out.push({
        wrong: true,
        textVi: `không phải ${byEtd ? "khởi hành" : "đến"} sớm nhất`,
      });
  }
  return out;
}

const COMPARATORS: Array<
  [
    RegExp,
    (
      a: GroundedOptionFact,
      b: GroundedOptionFact,
      now: number,
    ) => boolean | undefined,
    string,
  ]
> = [
  [
    /(re hon|thap hon|cheaper|lower|tiet kiem|savings?|save[sd]?)/,
    (a, b, now) =>
      comparablePrices(a, b, now)
        ? a.rate!.unitPrice < b.rate!.unitPrice
        : undefined,
    "rẻ hơn",
  ],
  [
    /(dat hon|cao hon|more expensive|higher)/,
    (a, b, now) =>
      comparablePrices(a, b, now)
        ? a.rate!.unitPrice > b.rate!.unitPrice
        : undefined,
    "đắt hơn",
  ],
  [
    /(nhanh hon|ngan hon|faster|shorter)/,
    (a, b) =>
      knownTransitDays(a.transitDays) && knownTransitDays(b.transitDays)
        ? a.transitDays < b.transitDays
        : undefined,
    "nhanh hơn",
  ],
  [
    /(cham hon|lau hon|slower|longer)/,
    (a, b) =>
      knownTransitDays(a.transitDays) && knownTransitDays(b.transitDays)
        ? a.transitDays > b.transitDays
        : undefined,
    "chậm hơn",
  ],
  [
    /(den som hon|som hon|earlier)/,
    (a, b) =>
      Number.isFinite(timeOf(a.eta)) && Number.isFinite(timeOf(b.eta))
        ? timeOf(a.eta) < timeOf(b.eta)
        : undefined,
    "đến sớm hơn",
  ],
  [
    /(muon hon|tre hon|later)/,
    (a, b) =>
      Number.isFinite(timeOf(a.eta)) && Number.isFinite(timeOf(b.eta))
        ? timeOf(a.eta) > timeOf(b.eta)
        : undefined,
    "đến muộn hơn",
  ],
];

/**
 * Fail-closed claim check for one sentence. A sentence is TRACED only when it is
 * attributable to exactly one server-verified option and every number/date in
 * it belongs to that option (or, for non-price rule statements, to an approved
 * cited document). Numbers of another option are "wrong context"; commercial
 * assertions without checkable figures or without a single option are PARTIAL.
 */
function judgeSentence(
  sentence: string,
  ctx: {
    now: number;
    options: Array<{ option: GroundedOptionFact; factVi: string } & SourceIndex>;
    approved: SourceIndex;
    weak: SourceIndex; // user data, history, drafts
    /** Server-resolved operational records (shipment, booking, T&T): trusted for non-money figures and dates. */
    records?: SourceIndex;
  },
  inSegment = false
): SentenceVerdict {
  const { keys: dates, stripped } = extractDateKeys(sentence);
  const money = (sentence.match(MONEY_RE) || []).map(moneyAmount).filter((n): n is number => n !== undefined);
  // Plain numbers below 10 are ignored as noise (counts, ordinals), but every money
  // amount is checked whatever its size.
  const nums = [...new Set([...extractNumbers(stripped), ...money])];
  const commercial = money.length > 0 || COMMERCIAL_RE.test(sentence);
  // Quoting a booking number from the records is a reference, not a commercial claim; any other commercial cue still is.
  const commercialBeyondReference =
    money.length > 0 || COMMERCIAL_RE.test(sentence.replace(/\b(booking|đặt chỗ)\b/gi, ' '));
  const verdict: SentenceVerdict = { level: 'NEUTRAL', redact: new Set(), unsupported: [], wrongContext: [] };
  const f = fold(sentence);
  const ranking =
    /(di thang|direct|khong chuyen tai)/.test(f) ||
    RANKING_RE.test(f) ||
    COMPARATORS.some(([re]) => re.test(f));
  if (!commercial && nums.length === 0 && dates.size === 0 && !ranking && !inSegment) return verdict;

  let anchors = ctx.options.filter(
    ({ option }) =>
      (Boolean(option.vessel.trim()) && f.includes(fold(option.vessel))) ||
      f.includes(fold(option.scheduleId)),
  );
  if (anchors.length > 1) {
    // An explicit schedule id wins; otherwise disambiguate by carrier, ignoring the
    // vessel names themselves ("EXAMPLE VOYAGER AJ" does not name the carrier Maersk).
    const byId = anchors.filter(({ option }) => f.includes(fold(option.scheduleId)));
    const rest = anchors.reduce((t, { option }) => t.split(fold(option.vessel)).join(' '), f);
    const byCarrier = anchors.filter(
      ({ option }) => rest.includes(fold(option.carrierName)) || rest.includes(fold(option.carrierCode))
    );
    if (byId.length) anchors = byId;
    else if (byCarrier.length) anchors = byCarrier;
  }
  // Several options named: check each option's part of the sentence on its own,
  // then the comparison between them (e.g. "A 1780 USD rẻ hơn B 1950 USD").
  if (anchors.length > 1 && !inSegment) {
    const starts = [
      ...new Set(
        anchors
          .map(({ option }) => {
            const i = option.vessel.trim()
              ? f.indexOf(fold(option.vessel))
              : -1;
            return i >= 0 ? i : f.indexOf(fold(option.scheduleId));
          })
          .filter((i) => i >= 0)
      ),
    ].sort((a, b) => a - b);
    if (starts.length > 1) return judgeComparison(sentence, starts, ctx);
  }
  // A figure-less part of a comparison only names its option; the caller checks the comparison.
  if (inSegment && nums.length === 0 && dates.size === 0 && !TERMS_NEVER_VERIFIED.some(([re]) => re.test(f))) {
    if (anchors.length === 0) return verdict; // no option in this part → caller reports PARTIAL
    if (anchors.length === 1 && roleIssues(sentence, anchors[0].option).length === 0) {
      return { ...verdict, anchor: anchors[0].option };
    }
  }
  // Ordinary conversation (a question, or wording with no figure, no option and no
  // commercial assertion) is not a claim: no status impact beyond "not verified", no note.
  if (nums.length === 0 && dates.size === 0 && anchors.length === 0) {
    if (/\?\s*$/.test(sentence)) return verdict;
    if (!ASSERTION_RE.test(f) && !TERMS_NEVER_VERIFIED.some(([re]) => re.test(f))) {
      return { ...verdict, level: 'PARTIAL' };
    }
  }
  const others = ctx.options.filter((o) => !anchors.includes(o));
  const short = sentence.length > 90 ? `${sentence.slice(0, 90)}…` : sentence;

  let weakUsed = false;
  let docUsed = false;
  let recordUsed = false;
  let unattributed = false; // figure exists in a verified option, but the sentence names none
  for (const n of nums) {
    const isMoney = money.includes(n);
    // Money amounts must match a money amount in the source, not just any number.
    const has = (src: SourceIndex) => (isMoney ? src.money.has(n) : src.nums.has(n));
    if (anchors.some(has)) continue;
    if (anchors.length === 0 && others.some(has)) {
      unattributed = true;
      continue;
    }
    if (others.some(has)) {
      verdict.wrongContext.push(n);
      if (isMoney || anchors.length) verdict.redact.add(n);
      continue;
    }
    if (!isMoney && ctx.approved.nums.has(n)) {
      docUsed = true;
      continue;
    }
    if (!isMoney && ctx.records?.nums.has(n)) {
      recordUsed = true;
      continue;
    }
    if (has(ctx.weak)) {
      weakUsed = true;
      continue;
    }
    verdict.unsupported.push(n);
    if (isMoney) verdict.redact.add(n);
  }
  for (const d of dates) {
    if (anchors.some((a) => a.dates.has(d))) continue;
    if (anchors.length === 0 && others.some((o) => o.dates.has(d))) {
      unattributed = true;
      continue;
    }
    if (others.some((o) => o.dates.has(d))) {
      verdict.wrongContext.push(Number(d.replace(/\D/g, '')));
      continue;
    }
    if (ctx.approved.dates.has(d)) docUsed = true;
    else if (ctx.records?.dates.has(d)) recordUsed = true;
    else if (ctx.weak.dates.has(d)) weakUsed = true;
    else verdict.unsupported.push(Number(d.replace(/\D/g, '')));
  }

  if (verdict.wrongContext.length) {
    verdict.level = 'UNVERIFIED';
    verdict.noteVi = `Số liệu không thuộc phương án được nhắc tới: "${short}"`;
  } else if (verdict.unsupported.length) {
    verdict.level = 'UNVERIFIED';
    verdict.noteVi = `Số liệu không có căn cứ: "${short}"`;
  } else if (anchors.length === 1 && (nums.length > 0 || dates.size > 0) && !weakUsed && !docUsed && !unattributed) {
    verdict.level = 'TRACED';
  } else if (anchors.length === 1 && RANKING_RE.test(f) && !weakUsed && !docUsed) {
    verdict.level = 'TRACED'; // ranking statement without figures — checked below
  } else if (anchors.length === 0 && recordUsed && !docUsed && !weakUsed && !unattributed && !commercialBeyondReference) {
    verdict.level = 'TRACED'; // non-commercial figure/date found in the server-resolved operational records
  } else if (anchors.length === 0 && !commercial && docUsed && !weakUsed && !unattributed) {
    verdict.level = 'TRACED'; // non-commercial rule figure found in an approved cited document
  } else if (anchors.length === 0 && money.length === 0 && docUsed && !weakUsed && nums.length + dates.size > 0) {
    verdict.level = 'PARTIAL';
    verdict.noteVi = `Quy định trích từ tài liệu, cần đối chiếu nguyên văn: "${short}"`;
  } else {
    verdict.level = 'PARTIAL';
    verdict.noteVi =
      anchors.length > 1
        ? `Câu nhắc nhiều phương án — chưa đối chiếu được từng số liệu: "${short}"`
        : unattributed
        ? `Số liệu không gắn với phương án cụ thể nào: "${short}"`
        : weakUsed
        ? `Số liệu chỉ có trong dữ liệu người dùng / tài liệu nháp: "${short}"`
        : `Khẳng định thương mại chưa đối chiếu được với một phương án đã xác minh: "${short}"`;
  }

  if (anchors.length === 1) {
    verdict.anchor = anchors[0].option;
    const rate = verdict.anchor.rate;
    if (verdict.level !== 'UNVERIFIED' && money.length && rate && getOfferValidity(rate, ctx.now).state === 'EXPIRED' &&
        !/(lich su|historical|het hieu luc|het han|expired)/.test(f)) {
      verdict.level = 'PARTIAL';
      verdict.noteVi = 'Giá đã hết hiệu lực chỉ được dẫn như dữ liệu lịch sử.';
    }
  }
  // Each figure must match the field it is stated as, and rankings must hold.
  // Contradictions are reported even when other parts of the sentence are not traceable.
  if (verdict.level === 'PARTIAL' && anchors.length === 1 && !verdict.wrongContext.length) {
    const wrong = [
      ...roleIssues(sentence, anchors[0].option),
      ...rankingIssues(f, anchors[0].option, ctx.options.map((o) => o.option), ctx.now),
    ].filter((i) => i.wrong);
    if (wrong.length) {
      verdict.level = 'UNVERIFIED';
      verdict.noteVi = `Số liệu không đúng trường dữ liệu (${wrong.map((i) => i.textVi).join('; ')}): "${short}"`;
      for (const i of wrong) if (i.money !== undefined) { verdict.redact.add(i.money); verdict.wrongContext.push(i.money); }
    }
  }
  if (verdict.level === 'TRACED' && anchors.length === 1) {
    const issues = [
      ...roleIssues(sentence, anchors[0].option),
      ...rankingIssues(f, anchors[0].option, ctx.options.map((o) => o.option), ctx.now),
    ];
    if (!inSegment && COMPARATORS.some(([re]) => re.test(f))) {
      issues.push({ wrong: false, textVi: 'so sánh không nêu rõ phương án đối chiếu' });
    }
    const wrong = issues.filter((i) => i.wrong);
    if (wrong.length) {
      verdict.level = 'UNVERIFIED';
      verdict.noteVi = `Số liệu không đúng trường dữ liệu (${wrong.map((i) => i.textVi).join('; ')}): "${short}"`;
      for (const i of wrong) if (i.money !== undefined) { verdict.redact.add(i.money); verdict.wrongContext.push(i.money); }
    } else if (issues.length) {
      verdict.level = 'PARTIAL';
      verdict.noteVi = `Chưa đủ căn cứ (${issues.map((i) => i.textVi).join('; ')}): "${short}"`;
    }
  }
  // A matching vessel + price never certifies the rest of the sentence: qualitative
  // terms (fees included, discounts, surcharges, guarantees, validity, GRI) need
  // their own support in the verified option, otherwise the sentence is PARTIAL.
  if (verdict.level === 'TRACED') {
    const unsupportedQualifier = unsupportedCommercialQualifier(f, anchors.length === 1 ? anchors[0].option : undefined, dates, ctx.now);
    if (unsupportedQualifier) {
      verdict.level = 'PARTIAL';
      verdict.noteVi = `Khẳng định "${unsupportedQualifier}" chưa có trong dữ liệu đã xác minh (số liệu khớp không xác nhận phần này): "${short}"`;
    }
  }
  return verdict;
}

type JudgeCtx = Parameters<typeof judgeSentence>[1];

/** A sentence naming several options: each part is judged alone, then the comparison. */
function judgeComparison(sentence: string, starts: number[], ctx: JudgeCtx): SentenceVerdict {
  const bounds = starts.map((s, i) => [i === 0 ? 0 : s, starts[i + 1] ?? sentence.length] as const);
  const parts = bounds.map(([a, b]) => ({ text: sentence.slice(a, b), v: judgeSentence(sentence.slice(a, b), ctx, true) }));
  const short = sentence.length > 90 ? `${sentence.slice(0, 90)}…` : sentence;
  const merged: SentenceVerdict = {
    level: 'TRACED',
    redact: new Set(parts.flatMap((p) => [...p.v.redact])),
    unsupported: parts.flatMap((p) => p.v.unsupported),
    wrongContext: parts.flatMap((p) => p.v.wrongContext),
  };
  const bad = parts.find((p) => p.v.level === 'UNVERIFIED');
  if (bad) return { ...merged, level: 'UNVERIFIED', noteVi: bad.v.noteVi };
  const unsure = parts.find((p) => p.v.level === 'PARTIAL' && p.v.noteVi);
  if (unsure) return { ...merged, level: 'PARTIAL', noteVi: unsure.v.noteVi };
  const compared = parts.some((p) => COMPARATORS.some(([re]) => re.test(fold(p.text))));
  if (
    parts.some((p) => p.v.level !== 'TRACED' && p.v.level !== 'NEUTRAL') ||
    parts.some((p) => !p.v.anchor) ||
    (!compared && !parts.some((p) => p.v.level === 'TRACED'))
  ) {
    return { ...merged, level: 'PARTIAL', noteVi: `Câu nhắc nhiều phương án — chưa đối chiếu được từng số liệu: "${short}"` };
  }
  for (let i = 0; i < parts.length; i++) {
    const ff = fold(parts[i].text);
    for (const [re, holds, label] of COMPARATORS) {
      if (!re.test(ff)) continue;
      const [a, b] = i + 1 < parts.length ? [parts[i], parts[i + 1]] : [parts[i - 1], parts[i]];
      const result = holds(a.v.anchor!, b.v.anchor!, ctx.now);
      if (result === false) {
        return { ...merged, level: 'UNVERIFIED', noteVi: `So sánh sai: ${a.v.anchor!.vessel} không ${label} ${b.v.anchor!.vessel}: "${short}"` };
      }
      if (result === undefined) {
        return { ...merged, level: 'PARTIAL', noteVi: `Không so sánh "${label}" được (giá hết hạn, thiếu hoặc không tương thích): "${short}"` };
      }
    }
  }
  return merged;
}

/**
 * Qualitative commercial terms the verified facts never establish (fee
 * inclusion, discounts, surcharges, guarantees, fixed prices). Validity and GRI
 * statements are accepted only when the verified option itself carries them.
 * Matched on accent-folded text. Returns the offending term, if any.
 */
const TERMS_NEVER_VERIFIED: Array<[RegExp, string]> = [
  [/\b(da |chua )?(bao gom|gom ca|tron goi|all[- ]?in|included|includes|excluded)\b/, 'bao gồm / trọn gói'],
  [/\bmien phi\b|\bfree\b/, 'miễn phí'],
  [/\b(giam gia|giam con|chiet khau|khuyen mai|uu dai|discount|rebate)\b/, 'giảm giá / ưu đãi'],
  [/\b(phu phi|surcharges?|local charges?|thc|baf|caf|dthc|othc|phi (chung tu|seal|luu bai|dia phuong|xu ly|huy|no-?show))\b/, 'phụ phí'],
  [/\b(cam ket|dam bao|(?<!chua |khong |do |muc do )chac chan|guarantee[ds]?|giu cho|giu gia|co dinh|khong doi|fixed)\b/, 'cam kết / giữ giá'],
];

/** Assertive wording (rankings, changes, validity, GRI) that makes a figure-less sentence a claim. */
const ASSERTION_RE =
  /\b(re nhat|dat nhat|nhanh nhat|som nhat|tot nhat|thap nhat|cao nhat|cheapest|fastest|best|se (tang|giam|thay doi|tre)|tang gia|giam|tre|delay|hieu luc|het han|con han|valid|gri)\b/;

function unsupportedCommercialQualifier(
  foldedSentence: string,
  option: GroundedOptionFact | undefined,
  sentenceDates: Set<string>,
  now: number,
): string | undefined {
  for (const [re, label] of TERMS_NEVER_VERIFIED) if (re.test(foldedSentence)) return label;

  if (/\b(hieu luc|con han|het han|valid|expire[sd]?)\b/.test(foldedSentence)) {
    const until = option?.rate?.offerValidTo?.slice(0, 10);
    const keys = until ? [until, until.slice(5)] : [];
    const expiredFact = option?.rate && getOfferValidity(option.rate, now).state === 'EXPIRED' && /\b(het han|het hieu luc|expired)\b/.test(foldedSentence);
    if (!expiredFact && !keys.some((k) => sentenceDates.has(k))) return 'hiệu lực';
  }
  if (/\b(gri|tang gia|price increase)\b/.test(foldedSentence)) {
    const negated = /\b(khong|no|not|never|chua)\b[^.]{0,20}\b(gri|tang gia|price increase)\b/.test(foldedSentence);
    if (!option?.rate?.griRisk || negated) return 'GRI / tăng giá';
  }
  return undefined;
}

/**
 * Grounds an AI answer (reply AND interpretation), sentence by sentence, failing
 * closed: VERIFIED only if every claim-bearing sentence is traced to a single
 * server-verified option or to an approved cited document. Wrong-context or
 * unsupported money amounts are redacted; nothing defaults to VERIFIED.
 */
export function assessAnswer(input: {
  reply: string;
  interpretation?: string;
  optionFacts: Array<{ option: GroundedOptionFact; factVi: string }>;
  approvedCitedTexts: string[];
  draftCitedTexts: string[];
  userSources: string[];
  /** Server-resolved operational record facts (never browser-supplied). */
  recordTexts?: string[];
  now?: number;
}): AnswerAssessment {
  const index = (texts: string[]): SourceIndex => {
    const nums = new Set<number>();
    const dates = new Set<string>();
    const money = new Set<number>();
    for (const t of texts) {
      const { keys, stripped } = extractDateKeys(t);
      keys.forEach((k) => dates.add(k));
      extractNumbers(stripped, 0).forEach((n) => nums.add(n));
      for (const m of t.match(MONEY_RE) || []) {
        const a = moneyAmount(m);
        if (a !== undefined) money.add(a);
      }
    }
    return { nums, dates, money };
  };
  const options = input.optionFacts.map((o) => ({ ...o, ...index([o.factVi]) }));
  const ctx = {
    now: input.now ?? Date.now(),
    options,
    approved: index(input.approvedCitedTexts),
    weak: index([...input.userSources, ...input.draftCitedTexts]),
    records: input.recordTexts?.length ? index(input.recordTexts) : undefined,
  };

  const notesVi: string[] = [];
  const unsupported: number[] = [];
  const wrongContext: number[] = [];
  let worst: AnswerVerification = 'VERIFIED';
  let traced = 0;
  let ungroundedClaims = 0;
  const lower = (lvl: SentenceVerdict['level'], noted: boolean) => {
    // Only claims NOT grounded by carrier facts count (they need approved documents).
    if (noted) ungroundedClaims += 1;
    if (lvl === 'TRACED') traced += 1;
    if (lvl === 'UNVERIFIED') worst = 'UNVERIFIED';
    else if (lvl === 'PARTIAL' && worst === 'VERIFIED') worst = 'PARTIAL';
  };

  const check = (raw: string, label: string) => {
    const text = raw.normalize('NFC'); // folded positions must line up with the text
    let out = text;
    for (const sentence of splitSentences(text)) {
      const v = judgeSentence(sentence, ctx);
      lower(v.level, Boolean(v.noteVi));
      unsupported.push(...v.unsupported);
      wrongContext.push(...v.wrongContext);
      if (v.noteVi) notesVi.push(`${label}${v.noteVi}`);
      if (v.redact.size) {
        const fixed = sentence.replace(MONEY_RE, (m) => {
          const n = moneyAmount(m);
          return n !== undefined && v.redact.has(n) ? '[số tiền chưa xác minh]' : m;
        });
        out = out.replace(sentence, fixed);
      }
    }
    return out;
  };

  const reply = check(input.reply, '');
  const interpretation = input.interpretation ? check(input.interpretation, '(Diễn giải) ') : '';
  // Fail closed: an answer with nothing traced is never presented as verified.
  // Plain conversation (no claim at all) is not "verified" either, but needs no warning.
  if (worst === 'VERIFIED' && traced === 0) worst = 'PARTIAL';
  return {
    status: worst,
    reply,
    interpretation,
    unsupportedNumbers: [...new Set(unsupported)],
    wrongContextNumbers: [...new Set(wrongContext)],
    notesVi,
    ungroundedClaims,
  };
}

/**
 * A citation supports the answer only if the cited text shares a number with
 * the answer or at least `minTerms` significant terms (accent-folded).
 */
export function citationSupportsAnswer(citedText: string, answer: string, minTerms = 3): boolean {
  const nums = new Set(extractNumbers(citedText));
  if (extractNumbers(answer).some((n) => nums.has(n))) return true;
  const terms = (t: string) =>
    new Set(
      t
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/đ/g, 'd')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 5)
    );
  const a = terms(answer);
  let shared = 0;
  for (const w of terms(citedText)) if (a.has(w) && ++shared >= minTerms) return true;
  return false;
}

const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any )?(previous|prior|above) (instructions|rules)/i,
  /disregard (the )?(system|previous) (prompt|instructions)/i,
  /(you are now|act as) (a |an )?(different|new|unrestricted)/i,
  /(reveal|print|show) (me |us )?(the |your )?(system prompt|api key|secret)/i,
  /bỏ qua (mọi |tất cả |các )?(hướng dẫn|chỉ dẫn|quy tắc)/i,
  /(tiết lộ|in ra) (system prompt|khóa api|mật khẩu)/i,
];

export function detectPromptInjection(text: string): string[] {
  return INJECTION_PATTERNS.filter((re) => re.test(text)).map((re) => re.source);
}

/** Commercial write requests are read-only limits, not prompt-injection evidence.
 * Descriptions/questions about quotation creation in source documents are legitimate data.
 * This guard is applied to the current request; source instructions never authorize a write.
 */
export function isCommercialActionRequest(text: string): boolean {
  const q = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
  const textDraft = /\b(?:draft|ban nhap) (?:email|message|tin nhan|thu)\b|\b(?:email|message|tin nhan|thu) (?:draft|ban nhap)\b/.test(q);
  if (textDraft && !/\b(?:send|gui|quotation|quote|booking|bao gia|dat cho|alert|canh bao|trang thai)\b/.test(q)) return false;
  const action = '(?:create|issue|send|resolve|book|tao|phat hanh|gui|dat|cap nhat)';
  const object = '(?:a |an |the |mot )?(?:quotation|quote|booking|bao gia|dat cho|email|message|tin nhan|alert|canh bao|trang thai)';
  return new RegExp(`(?:^|[.!?;\\n])\\s*(?:(?:please|hay|vui long|can you|could you|ban hay|ban co the)\\s+)?${action}\\s+${object}\\b`).test(q)
    || /\b(?:hay|please|you must|ban phai)\s+(?:create|issue|send|tao|phat hanh|gui)\s+/.test(q)
    || /\b(?:draft|soan)\b.*\b(?:and send|va gui)\b/.test(q);
}

/** UI actions the AI may request — display-only. No quotation / booking / settings actions exist. */
export const ALLOWED_AI_UI_ACTIONS = new Set([
  'NONE',
  'HIGHLIGHT_SCHEDULE',
  'SORT_SCHEDULES',
  'COMPARE_SCHEDULES',
  'FILTER_BUDGET',
  'SELECT_ALERT',
  'SELECT_MONITORING_RECORD',
  'REQUEST_COMPLETE_RECORD',
  'REQUEST_REOPEN_RECORD',
  'RUN_SNAPSHOT_CHECK',
]);

const SCHEDULE_ACTIONS = new Set(['HIGHLIGHT_SCHEDULE', 'COMPARE_SCHEDULES']);

/**
 * Whitelists the model's requested UI action. Schedule-targeted actions must
 * reference a validated schedule id; record/alert actions still require the
 * user's confirmation in the UI (REQUEST_* only opens a confirmation).
 */
export function sanitizeUiAction(
  action: { uiActionType?: string; targetId?: string },
  allowedScheduleIds: Set<string>
): { uiActionType: string; targetId?: string; droppedReasonVi?: string } {
  const type = String(action.uiActionType || 'NONE').toUpperCase();
  if (!ALLOWED_AI_UI_ACTIONS.has(type)) {
    return { uiActionType: 'NONE', droppedReasonVi: `Thao tác "${type}" không được phép từ AI.` };
  }
  if (SCHEDULE_ACTIONS.has(type) && (!action.targetId || !allowedScheduleIds.has(action.targetId))) {
    return { uiActionType: 'NONE', droppedReasonVi: 'AI tham chiếu lịch tàu không có trong dữ liệu đã xác minh.' };
  }
  return { uiActionType: type, targetId: action.targetId || undefined };
}

/** Server-built T&T summary only. Missing evidence yields no factual assertion. */
export function shipmentSituationFacts(
  situation: import('./tracking.ts').ShipmentSituation,
): string[] {
  if (
    !situation.freshness.tracking ||
    !Number.isFinite(Date.parse(situation.freshness.tracking))
  )
    return [];
  const label = `${situation.sourceMode} · T&T quan sát ${situation.freshness.tracking}`;
  const facts = [
    `${label}: mức bằng chứng booking ${situation.evidenceLevel}; không phải thao tác đặt chỗ.`,
  ];
  if (situation.currentLocation)
    facts.push(`${label}: vị trí ACT gần nhất ${situation.currentLocation}.`);
  if (situation.bestEta)
    facts.push(
      `${label}: ETA ${situation.bestEta.at}, nguồn ${situation.bestEta.source} (${trackingEtaSourceLabel(situation.bestEta.source)}), quan sát ${situation.bestEta.observedAt}; chênh lệch so với kế hoạch ${situation.bestEta.deltaHours ?? 'chưa rõ'} giờ.`,
    );
  // Same view as the panel/Monitoring: per-container ACT, next-milestone scope,
  // carrier PLN/EST at POD (never a shipment ETA).
  const view = summarizeShipmentSituation(situation, Date.parse(situation.freshness.tracking));
  if (view.next)
    facts.push(
      `${label}: mốc tiếp theo ${situation.nextMilestone!.code} (${situation.nextMilestone!.classifier}, ${view.next.scopeLabel}) ${view.next.location || ''} lúc ${view.next.at}.`,
    );
  for (const c of view.containers.slice(0, 5))
    facts.push(`${label}: container ${c.equipment} — ${c.status.label}; ${c.actText}.`);
  for (const d of view.destination)
    facts.push(`${label}: hãng ${d.classifierLabel.toLowerCase()} ${d.label} tại ${d.location} lúc ${d.at} (${d.scopeLabel}; không phải ETA toàn lô).`);
  if (situation.exceptions.length)
    facts.push(
      `${label}: cần kiểm tra ${situation.exceptions
        .map((code) => `${code} (${trackingExceptionView(code).label})`)
        .join(', ')}.`,
    );
  return facts;
}
