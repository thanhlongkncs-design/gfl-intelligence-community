import { normalizePriceRequest, type WatchPriceRequest } from "./watchSettings.ts";

/**
 * Which of the signed-in user's watch rows represent "this" sailing in the Planner's current context.
 * It mirrors the SQL watch identity (`gfl_monitor_key`): what is watched (sailing + price-request
 * fingerprint) and whose context it belongs to (request, customer, or — with neither — its creator).
 * Matching by `scheduleId` alone would let another customer's, another cargo's or another user's
 * watch be unwatched, claimed or shown as saved.
 */
export interface WatchRow {
  id: string;
  state: string;
  target_kind?: string;
  rfq_id?: string | null;
  customer_id?: string | null;
  /** True when the signed-in user created the row (server-computed). */
  is_creator?: boolean;
  baseline?: Record<string, any>;
}

/** The request/customer/owner part of the identity. */
export function isInWatchContext(row: WatchRow, rfqId?: string | null): boolean {
  if (rfqId) return (row.rfq_id ?? null) === rfqId;
  // No request: only the caller's own private watches (no request, no customer) belong here.
  return !row.rfq_id && !row.customer_id && row.is_creator === true;
}

/** Canonical form of a price request for comparison (null = none). Same normalization the server stores. */
const fingerprint = (r: unknown): string => {
  const n = r === undefined || r === null ? null : normalizePriceRequest(r);
  return n ? JSON.stringify(n, Object.keys(n).sort()) : "";
};

/**
 * The price-request part of the identity: a watch carries the request it was priced for; the same
 * sailing priced for other cargo/equipment/DG/product is another watch. A Planner without a
 * confirmed request (null) only matches watches that have none.
 */
export function hasSameRequest(row: WatchRow, request?: WatchPriceRequest | null): boolean {
  return fingerprint(row.baseline?.request) === fingerprint(request);
}

/** The ACTIVE itinerary watch for a sailing in the current context and request (by id when given). */
export function findContextWatch<T extends WatchRow>(
  rows: T[],
  target: { scheduleId: string; monitorId?: string; rfqId?: string | null; request?: WatchPriceRequest | null },
): T | undefined {
  return rows.find(
    (m) =>
      m.state === "ACTIVE" &&
      (target.monitorId
        ? m.id === target.monitorId
        : m.target_kind !== "ROUTE_REQUIREMENT" &&
          m.baseline?.scheduleId === target.scheduleId &&
          isInWatchContext(m, target.rfqId) &&
          hasSameRequest(m, target.request)),
  );
}
