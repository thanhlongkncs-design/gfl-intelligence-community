import { demoPlannerPrices, demoPlannerSchedules } from "./carriers/demoPlannerData.ts";
import type { PoolClient } from "pg";
import type { DemoFreightRateOffer, ScheduleOption } from "../shared/types.ts";
import { quoteProductIdentifiers } from "../shared/carrierCore.ts";
import { evaluateRouteWatch, type RouteWatchCriteria } from "../shared/routeWatch.ts";

/** Read-only source boundary. A future authorized carrier service can supply the same evidence. */
async function readMockRouteEvidence(db: PoolClient, criteria: RouteWatchCriteria, timeline: number, schedules?: ScheduleOption[]) {
  const route = [criteria.polCode, criteria.podCode];
  const rows: ScheduleOption[] = schedules ?? (await db.query(
    `SELECT payload FROM (
       SELECT DISTINCT ON(provider,original_id) payload FROM gfl_schedule_snapshots
       WHERE data_kind='TEST' AND source_mode='MOCK' AND variant='current'
       ORDER BY provider,original_id,imported_at DESC,id
     ) current_schedules WHERE payload #>> '{pol,unlocode}'=$1 AND payload #>> '{pod,unlocode}'=$2`,
    route,
  )).rows.map((row) => row.payload);
  const current = schedules ?? demoPlannerSchedules(rows, timeline);
  const rule = criteria.rule;
  const price = rule.mode === "MATCH_NEW" ? rule.buyingRate : undefined;
  if (!price || !current.length) return { schedules: current, offers: [] };
  const storedOffers: DemoFreightRateOffer[] = (await db.query(
    `SELECT payload FROM (
       SELECT DISTINCT ON(provider,original_id) payload FROM gfl_rate_offers
       WHERE data_kind='TEST' AND source_mode='MOCK' AND variant='current'
       ORDER BY provider,original_id,imported_at DESC,id
     ) current_offers WHERE payload->>'polCode'=$1 AND payload->>'podCode'=$2`,
    route,
  )).rows.map((row) => row.payload);
  const products = quoteProductIdentifiers(price.productType);
  // Project the existing TEST evidence without fabricating a cargo declaration.
  const offers = demoPlannerPrices(storedOffers, rows, {
    placeOfReceipt: criteria.polCode, placeOfDelivery: criteria.podCode,
    equipmentType: price.equipmentType, quantity: price.quantity,
    receiptTypeAtOrigin: price.cargo?.receiptType ?? "CY",
    deliveryTypeAtDestination: price.cargo?.deliveryType ?? "CY",
    earliestDepartureDate: rule.mode === "MATCH_NEW" && rule.etd?.from || new Date(timeline).toISOString().slice(0, 10),
    productIdentifiers: products,
  }, new Set(products), timeline).offers;
  return { schedules: current, offers };
}

export async function readRouteWatch(db: PoolClient, criteria: RouteWatchCriteria, timeline: number, schedules?: ScheduleOption[]) {
  const evidence = await readMockRouteEvidence(db, criteria, timeline, schedules);
  return evaluateRouteWatch(criteria, evidence.schedules, evidence.offers);
}

export async function initialRouteWatch(db: PoolClient, kind: string, criteria: RouteWatchCriteria) {
  const timeline = Date.now();
  const baseline = kind === "TEST" ? await readRouteWatch(db, criteria, timeline) : { known: [], matching: [], unknown: [] };
  return { timeline, known: baseline.known, matches: baseline.matching, unknownCount: baseline.unknown.length };
}
