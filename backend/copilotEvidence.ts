import { requiredRfqConfirmations, rfqPlannerWeight, rfqReviewErrors, type Confirmations } from "../shared/operations.ts";
import { buildRoutingProductPrices, summarizeOfferPrice } from "../shared/offerPricePresentation.ts";
import { getOfferValidity, transshipmentCountOf } from "../shared/shipmentInsights.ts";
import { buildShipmentOptions } from "../shared/shipmentOptions.ts";
import type { PricingConditions } from "../shared/aiGrounding.ts";
import type { ContainerEquipmentType, DemoFreightRateOffer, ExtractedEmailFields, PlannerSearchFilters, ScheduleOption } from "../shared/types.ts";

export type ReadOptions = { equipment?: ContainerEquipmentType; scheduleId?: string; offset?: number; textOffset?: number };

export function rfqEvidence(rfq: {
  id: string; version: number; status: string; extracted: ExtractedEmailFields;
  confirmations: Confirmations; subject: string; original_text: string;
}, textOffset = 0) {
  const { extracted: ext, confirmations } = rfq;
  const fields = {
    originLocode: ext.originLocode, destinationLocode: ext.destinationLocode,
    equipment: ext.equipment, quantity: ext.quantity, commodity: ext.commodity?.slice(0, 180),
    cargoWeightKg: ext.cargoWeightKg, cargoWeightBasis: ext.cargoWeightBasis,
    isHazardous: ext.isHazardous, imoClass: ext.imoClass, unNumber: ext.unNumber,
    cargoReadyDate: ext.cargoReadyDate, etdFrom: ext.etdFrom, etdTo: ext.etdTo, latestEta: ext.latestEta,
    maxTransshipments: ext.maxTransshipments, serviceMode: ext.serviceMode, priority: ext.priority,
  };
  const required = requiredRfqConfirmations(ext);
  const bodyLimit = 1200;
  return {
    id: rfq.id, version: rfq.version, status: rfq.status, fields,
    missingFields: Object.entries(fields).filter(([, value]) => !value?.trim() || /^(Not provided|Chưa cung cấp|UNSPECIFIED)$/i.test(value)).map(([key]) => key),
    reviewIssues: rfqReviewErrors(ext),
    confirmedFields: Object.keys(confirmations).filter((field) => confirmations[field as keyof Confirmations] === true),
    requiredUnconfirmedFields: required.filter((field) => !confirmations[field]),
    derivedPerContainerWeightKg: rfqPlannerWeight(ext),
    untrustedRequestText: {
      subject: rfq.subject.slice(0, 180),
      excerpt: rfq.original_text.slice(textOffset, textOffset + bodyLimit),
      offset: textOffset, totalCharacters: rfq.original_text.length,
      nextTextOffset: textOffset + bodyLimit < rfq.original_text.length ? textOffset + bodyLimit : undefined,
    },
  };
}

export function savedSearchEvidence(search: {
  id: string; created_at: Date; filters: PlannerSearchFilters;
  schedules: ScheduleOption[]; offers: DemoFreightRateOffer[]; context?: { pricing?: PricingConditions };
}, current: boolean, options: ReadOptions, now: number) {
  const { options: candidates, offers } = buildShipmentOptions(search.schedules, search.offers);
  const f = search.filters;
  const equipment = options.equipment ?? f.equipmentType;
  const quantity = f.containerQuantity;
  const recorded = search.context?.pricing;
  const pricedConditions = recorded && {
    equipment: recorded.equipmentType, quantity: recorded.quantity, weight: recorded.cargoGrossWeight,
    commodity: recorded.commodity, dangerousGoods: recorded.hazardous, serviceMode: recorded.serviceMode,
    etdFrom: recorded.earliestDepartureDate, latestEta: recorded.latestArrivalDate, products: recorded.products,
  };
  const rows = options.scheduleId ? candidates.filter((s) => s.id === options.scheduleId) : candidates;
  const offset = options.offset ?? 0;
  const page = rows.slice(offset, offset + 2).map((schedule) => {
    const prices = equipment ? buildRoutingProductPrices(schedule, {
      equipmentType: equipment, containerQuantity: quantity, quoteProductFilter: f.quoteProductFilter,
    }, offers, undefined, candidates, now) : undefined;
    return {
      id: schedule.id, carrier: schedule.carrierCode, vessel: schedule.vesselName, voyage: schedule.voyageNumber,
      etd: schedule.etd, etdTimezone: schedule.etdTimezone, eta: schedule.eta, etaTimezone: schedule.etaTimezone,
      transitDays: schedule.transitDays, transshipments: transshipmentCountOf(schedule),
      source: schedule.routeSource ?? "SCHEDULES", sourceMode: schedule.sourceMode ?? "UNKNOWN",
      buyingRates: prices && [prices.qq, prices.qqs].map(({ product, slot, price }) => {
        if (!price) return { product, slot };
        const offer = price.offer;
        const summary = summarizeOfferPrice(price.breakdown);
        const validity = getOfferValidity(offer, now);
        return {
          product, slot, offerId: offer.id, match: price.matchConfidence, equipment: price.equipmentType,
          perContainerSubtotal: summary.subtotalPerContainer, currency: summary.currency === "UNKNOWN" ? price.currency : summary.currency,
          comparableInCurrency: price.breakdown.isComparableInCurrency,
          directlyComparable: price.isDirectlyComparable,
          quantityRange: [offer.minQuantity, offer.maxQuantity],
          excludedOrUnquantifiedChargeGroups: summary.additionalGroups.length + summary.nonQuantifiedCharges.length,
          sourceMode: offer.sourceMode ?? "UNKNOWN",
          validForDepartureFrom: offer.validFrom || undefined, validForDepartureTo: offer.validTo || undefined,
          offerValidTo: offer.offerValidTo || undefined, validity: validity.state,
        };
      }),
    };
  });
  return {
    id: search.id, recordedAt: search.created_at.toISOString(), snapshot: current ? "CURRENT_CONFIGURATION" : "HISTORICAL_ONLY",
    lane: { pol: f.polCode, pod: f.podCode }, searchEquipment: f.equipmentType, equipment, quantity,
    pricedConditions, requestedProduct: f.quoteProductFilter, cargoWeightKg: f.cargoGrossWeightKg, isHazardous: f.isHazardous,
    imoClass: f.imoClass, unNumber: f.unNumber, etdFrom: f.etdFrom, etdTo: f.etdTo, latestEta: f.latestEta,
    buyingRateBasis: "NORMALIZED_SUBTOTAL_PER_CONTAINER_NOT_ALL_IN",
    totalOptions: rows.length, savedOfferCount: search.offers.length, offset,
    nextOffset: page.length && offset + page.length < rows.length ? offset + page.length : undefined,
    schedules: page,
  };
}
