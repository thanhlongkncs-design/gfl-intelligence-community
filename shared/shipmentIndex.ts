/**
 * Shipment Index contract shared by the API and the UI: one place for the page
 * bounds, the filter vocabulary and the row shape, so neither side redefines them.
 * Lifecycle meaning (terminal / alertable) stays in oceanDomain; nothing here decides it.
 */
import type { getLifecycleStatusMeta } from "./oceanDomain.ts";

/** Rows per request: small enough for a fast first paint, capped server-side. */
export const SHIPMENT_INDEX_DEFAULT_LIMIT = 25;
export const SHIPMENT_INDEX_MAX_LIMIT = 30;
/** T&T summaries are read for the ids a screen shows: one page, or one monitor. */
export const SHIPMENT_SUMMARY_MAX_IDS = SHIPMENT_INDEX_MAX_LIMIT;
export const SHIPMENT_INDEX_MAX_QUERY_LENGTH = 100;

export const SHIPMENT_SORTS = [
  "created_desc",
  "created_asc",
  "updated_desc",
  "reference_asc",
] as const;
export type ShipmentSort = (typeof SHIPMENT_SORTS)[number];

/** ACTIVE / CLOSED group the lifecycle statuses by `isTerminal`; the rest name one status. */
export const SHIPMENT_LIFECYCLE_GROUPS = ["ALL", "ACTIVE", "CLOSED"] as const;

export interface ShipmentIndexQuery {
  visibility?: 'visible' | 'hidden';
  /** Whitespace-separated terms; every term must match reference, booking, customer or route code. */
  q: string;
  /** ALL | ACTIVE | CLOSED | a single lifecycle status. */
  lifecycle: string;
  /** Only shipments with an unresolved alert or an uncertain T&T refresh. */
  attention: boolean;
  pol: string;
  pod: string;
  sort: ShipmentSort;
}

export const DEFAULT_SHIPMENT_INDEX_QUERY: ShipmentIndexQuery = {
  q: "",
  lifecycle: "ALL",
  attention: false,
  pol: "",
  pod: "",
  sort: "created_desc",
};

/** Bounded list row: identity, route, lifecycle and two cheap stored facts. No snapshots or events. */
export interface ShipmentIndexItem {
  id: string;
  reference: string;
  booking_reference: string | null;
  customer_id: string;
  customer_name: string;
  pol_code: string;
  pod_code: string;
  status: Parameters<typeof getLifecycleStatusMeta>[0];
  data_kind: string;
  version: number;
  created_at: string;
  updated_at: string;
  tracking_reference_count: number;
  /** Unresolved alert or uncertain refresh in stored data; independent of the T&T summary read. */
  needs_attention: boolean;
}

export interface ShipmentIndexPage {
  items: ShipmentIndexItem[];
  /** Opaque; null on the last page. */
  nextCursor: string | null;
  /** Only on the first page (no cursor): matches of the current filters and all shipments of the data kind. */
  total: number | null;
  overall: number | null;
}

/** Query-string form of an index request; only non-default values are sent. */
export function shipmentIndexParams(
  query: ShipmentIndexQuery,
  options: { cursor?: string | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  if (query.visibility === 'hidden') params.set('visibility','hidden');
  if (query.q.trim()) params.set("q", query.q.trim());
  if (query.lifecycle !== "ALL") params.set("lifecycle", query.lifecycle);
  if (query.attention) params.set("attention", "1");
  if (query.pol) params.set("pol", query.pol);
  if (query.pod) params.set("pod", query.pod);
  if (query.sort !== DEFAULT_SHIPMENT_INDEX_QUERY.sort)
    params.set("sort", query.sort);
  if (options.limit) params.set("limit", String(options.limit));
  if (options.cursor) params.set("cursor", options.cursor);
  return params.toString();
}
