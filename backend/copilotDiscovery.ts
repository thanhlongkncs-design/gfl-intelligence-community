/** Bounded, read-only projections for global chat. SQL identifiers are server-owned. */
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "./db.ts";
import { visibilitySql } from "./recordVisibility.ts";
import { QUOTATION_IN_PROGRESS_STALE_MS } from "./quotationAttempts.ts";
import { PERSONAL_ALERT } from "./monitoring.ts";
import { loadLocationCatalog } from "./locationCatalog.ts";
import type { ReadOptions } from "./copilotEvidence.ts";
import { listShipmentIndex } from "./shipping.ts";
import type { TrackingMode } from "../shared/tracking.ts";
import type { OperationalCopilotRefs } from "../shared/operations.ts";
import type { OperationalContext } from "./operationalCopilot.ts";

export const recordKinds = ["customer", "contact", "rfq", "quote", "carrierQuotation", "search", "shipment", "watch", "alert"] as const;
export type RecordKind = typeof recordKinds[number];
export const discoveryRecord = z.strictObject({
  id: z.uuid(),
  kind: z.enum(recordKinds),
  label: z.string().max(220),
  selectionLabel: z.string().max(220).optional(),
  updatedAt: z.iso.datetime().optional(),
  href: z.string().max(150).optional(),
});
export type DiscoveryRecord = z.output<typeof discoveryRecord>;
export interface LookupResult {
  source: string;
  items: string[];
  hasMore: boolean;
  records?: DiscoveryRecord[];
  stale?: boolean;
  totalMatches?: number;
  details?: Record<string, unknown>;
}

const LIMIT = 3;
const visible = (kind: Parameters<typeof visibilitySql>[0], id: string) => visibilitySql(kind, id, "$2", "$1");
const carrierQuoteState = `CASE WHEN a.status='IN_PROGRESS'
  AND now() - coalesce(a.claimed_at,a.created_at) > (${QUOTATION_IN_PROGRESS_STALE_MS} * interval '1 millisecond')
  THEN 'UNKNOWN' ELSE a.status END`;
const scopeWatch = `m.merged_into IS NULL AND ${visible("WATCH", "m.id")}`;
type RecordQuery = {
  from: string; key: string; label: string; updated: string; where: string;
  status?: string; terms?: string; selectionLabel?: string; relation?: { kind: RecordKind; key: string };
  href?: (id: string, parent: string) => string; parent?: string; ref?: keyof OperationalCopilotRefs;
};

const definitions: Record<RecordKind, RecordQuery> = {
  customer: { ref: "customerId", from: "gfl_customers c", key: "c.id", label: "c.name", updated: "c.updated_at", where: "c.data_kind=$1" },
  contact: {
    from: "gfl_contacts p JOIN gfl_customers c ON c.id=p.customer_id", key: "p.id",
    label: "concat_ws(' · ',p.name,c.name,nullif(p.email,''))", updated: "p.created_at", where: "p.data_kind=$1",
    relation: { kind: "customer", key: "p.customer_id" },
  },
  rfq: {
    ref: "rfqId",
    from: "gfl_rfqs r LEFT JOIN gfl_customers c ON c.id=r.customer_id", key: "r.id",
    label: "concat_ws(' · ',r.subject,c.name,r.status)", selectionLabel: "r.subject", updated: "r.updated_at",
    where: `r.data_kind=$1 AND ${visible("REQUEST", "r.id")}`, status: "r.status",
    terms: "concat_ws(' ',r.subject,c.name,r.extracted->>'originLocode',r.extracted->>'destinationLocode')",
    relation: { kind: "customer", key: "r.customer_id" }, href: (id) => `#request=${id}`,
  },
  quote: {
    ref: "quoteRevisionId",
    from: `gfl_quotes q JOIN gfl_customers c ON c.id=q.customer_id
      JOIN LATERAL (SELECT id,revision,issued_at,updated_at FROM gfl_quote_revisions WHERE quote_id=q.id ORDER BY revision DESC LIMIT 1) r ON true`,
    key: "r.id", label: "concat_ws(' · ',c.name,q.schedule_id,'Rev ' || r.revision,CASE WHEN r.issued_at IS NULL THEN 'DRAFT' ELSE 'ISSUED' END)",
    updated: "r.updated_at", where: `q.data_kind=$1 AND ${visible("QUOTE", "q.id")}`,
    status: "CASE WHEN r.issued_at IS NULL THEN 'DRAFT' ELSE 'ISSUED' END",
    terms: "concat_ws(' ',c.name,q.schedule_id,q.evidence #>> '{schedule,pol,unlocode}',q.evidence #>> '{schedule,pod,unlocode}')",
    relation: { kind: "customer", key: "q.customer_id" }, parent: "q.id", href: (id, parent) => `#quote=${parent}&revision=${id}`,
  },
  carrierQuotation: {
    ref: "carrierQuotationId",
    from: "gfl_quotation_attempts a", key: "a.id",
    label: `concat_ws(' · ',a.quotation_number,a.preview->>'polCode',a.preview->>'podCode',${carrierQuoteState},a.source_mode)`, updated: "coalesce(a.completed_at,a.created_at)", selectionLabel: "a.quotation_number",
    where: `a.data_kind=$1 AND a.carrier_code='HLCU' AND a.status<>'PREPARED' AND ($1='LIVE' OR a.source_mode='MOCK') AND ${visible("CARRIER_QUOTATION", "a.id")}`,
    status: carrierQuoteState, terms: "concat_ws(' ',a.quotation_number,a.preview->>'polCode',a.preview->>'podCode',a.offer_key)",
    href: (id) => `#carrierQuotations=1&carrierQuotation=${id}`,
  },
  search: {
    ref: "searchId",
    from: "gfl_searches s LEFT JOIN gfl_rfqs r ON r.id=s.rfq_id", key: "s.id",
    label: "concat_ws(' · ',s.filters->>'polCode',s.filters->>'podCode',r.subject, jsonb_array_length(s.schedules) || ' lịch', jsonb_array_length(s.offers) || ' giá')",
    updated: "s.created_at", where: `s.data_kind=$1 AND (r.id IS NULL OR ${visible("REQUEST", "r.id")})`,
    terms: "concat_ws(' ',s.filters->>'polCode',s.filters->>'podCode',r.subject)",
    relation: { kind: "rfq", key: "s.rfq_id" },
  },
  shipment: {
    ref: "shipmentId",
    from: "gfl_shipments s JOIN gfl_customers c ON c.id=s.customer_id LEFT JOIN gfl_bookings b ON b.id=s.booking_id",
    key: "s.id", label: "concat_ws(' · ',s.reference,s.pol_code || ' → ' || s.pod_code,s.status)", selectionLabel: "s.reference", updated: "s.updated_at",
    where: `s.data_kind=$1 AND ${visible("SHIPMENT", "s.id")}`, status: "s.status",
    terms: "concat_ws(' ',s.reference,b.reference,c.name,s.pol_code,s.pod_code)",
    relation: { kind: "customer", key: "s.customer_id" }, href: (id) => `#shipment=${id}`,
  },
  watch: {
    ref: "monitorId",
    selectionLabel: "coalesce(nullif(concat_ws(' ',nullif(m.baseline->>'vesselName',''),nullif(m.baseline->>'voyage','')),''),concat_ws(' ',m.baseline->>'polCode',m.baseline->>'podCode'))",
    from: "gfl_monitors m JOIN gfl_watch_subscriptions w ON w.monitor_id=m.id AND w.user_id=$2",
    key: "m.id", label: "concat_ws(' · ',m.baseline->>'vesselName',m.baseline->>'polCode',m.baseline->>'podCode',m.target_kind,w.state)",
    updated: "greatest(m.last_checked_at,w.updated_at)", where: `m.data_kind=$1 AND ${scopeWatch}`, status: "w.state",
    terms: "concat_ws(' ',m.baseline->>'vesselName',m.baseline->>'polCode',m.baseline->>'podCode',m.baseline->>'voyage')",
    relation: { kind: "rfq", key: "m.rfq_id" }, href: (id) => `#monitor=${id}`,
  },
  alert: {
    ref: "alertId",
    from: `gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id
      JOIN gfl_watch_subscriptions w ON w.monitor_id=m.id AND w.user_id=$2`,
    key: "a.id", label: "concat_ws(' · ',a.result->>'status',a.result->>'summaryVi',a.state)", updated: "a.created_at",
    where: `m.data_kind=$1 AND ${scopeWatch} AND m.version=a.baseline_version AND ${PERSONAL_ALERT}`, status: "a.state",
    relation: { kind: "watch", key: "a.monitor_id" }, parent: "m.id", href: (_id, parent) => `#monitor=${parent}`,
  },
};
export function discoveryRefs(record: DiscoveryRecord): OperationalCopilotRefs | undefined {
  const ref = definitions[record.kind].ref;
  return ref ? { [ref]: record.id } : undefined;
}

type Db = Pool | PoolClient;
type Actor = { id: string; kind: string };
type Search = { query?: string; status?: string; related?: Pick<DiscoveryRecord, "kind" | "id">; unquoted?: boolean; id?: string };

async function findRecords(db: Db, actor: Actor, kind: RecordKind, input: Search): Promise<LookupResult> {
  const def = definitions[kind];
  const params: unknown[] = [actor.kind, actor.id];
  const param = (value: unknown) => `$${params.push(value)}`;
  const predicates = [def.where, "$2::uuid IS NOT NULL"];
  const label = def.label;
  if (input.id) predicates.push(`${def.key}=${param(input.id)}::uuid`);
  if (input.related) {
    if (!def.relation || input.related.kind !== def.relation.kind) throw new Error("Unsupported relation");
    predicates.push(`${def.relation.key}=${param(input.related.id)}::uuid`);
  }
  if (input.status) {
    if (!def.status) throw new Error("Unsupported status filter");
    predicates.push(`(${def.status})=${param(input.status)}`);
  }
  if (input.query) for (const term of input.query.split(/\s+/u).slice(0, 6)) {
    predicates.push(`position(lower(${param(term)}) in lower(${def.terms ?? label})) > 0`);
  }
  if (kind === "rfq" && input.unquoted) predicates.push(`NOT EXISTS (
    SELECT 1 FROM gfl_searches saved JOIN gfl_quotes q ON q.search_id=saved.id AND q.data_kind=saved.data_kind
    WHERE saved.rfq_id=r.id AND saved.data_kind=r.data_kind)`);

  const rows = (await db.query<{ id: string; label: string; selection_label: string | null; updated_at: Date | null; parent: string; total: number }>(
    `SELECT ${def.key} id, left(${label},220) label, left(${def.selectionLabel ?? (kind === "customer" ? label : "NULL")},220) selection_label,
            ${def.updated} updated_at, ${def.parent ?? def.key} parent, ${input.id ? "1" : "count(*) OVER ()"}::int total
     FROM ${def.from} WHERE ${predicates.join(" AND ")} ORDER BY updated_at DESC NULLS LAST,id LIMIT ${LIMIT}`, params,
  )).rows;
  const records = rows.map(({ id, label, selection_label, updated_at, parent }) => ({
    kind, id, label, selectionLabel: selection_label ?? undefined, updatedAt: updated_at?.toISOString(), href: def.href?.(id, parent),
  }));
  const totalMatches = rows[0]?.total ?? 0;
  return { source: `PostgreSQL · ${actor.kind}`, records, items: records.map((r) => r.label), hasMore: totalMatches > records.length, totalMatches };
}

/** Revalidate before binding and again before executing a discovered proposal. */
export async function visibleDiscoveryRecord(db: Db, actor: Actor, record: Pick<DiscoveryRecord, "kind" | "id">) {
  return (await findRecords(db, actor, record.kind, { id: record.id })).records?.[0];
}

// The registrations own the model contract, validation, and dispatch. Database reads below
// all use the active staff actor, data mode and the shared read-only transaction.
const readFields = {
  query: z.string().trim().min(2).max(120),
  kind: z.enum(recordKinds),
  recordId: z.uuid(),
  status: z.string().trim().min(2).max(32),
  unquoted: z.boolean(),
  equipment: z.enum(["20GP", "40GP", "40HC"]),
  scheduleId: z.string().trim().min(1).max(200),
  offset: z.number().int().min(0).max(1000),
  textOffset: z.number().int().min(0).max(40000),
};
const parameters = z.object(readFields);
type ReadParameters = z.output<typeof parameters>;
type ReadRuntime = {
  queryDb: (read: (db: PoolClient) => Promise<LookupResult>) => Promise<LookupResult>;
  actor: Actor;
  trackingMode: TrackingMode;
  selected?: DiscoveryRecord;
  resolve: (refs: OperationalCopilotRefs, options: ReadOptions) => Promise<OperationalContext>;
};
type ReadRegistration = {
  description: string;
  parameters: readonly (keyof ReadParameters)[];
  required: readonly (keyof ReadParameters)[];
  recordKind?: (call: Partial<ReadParameters>) => RecordKind | undefined;
  valid?: (call: Partial<ReadParameters>) => boolean;
  execute: (call: Partial<ReadParameters>, runtime: ReadRuntime) => Promise<LookupResult>;
};

export const readCapabilities = {
  FIND_LOCATION: {
    description: "Tìm tên hoặc mã cảng trong danh mục địa điểm.",
    parameters: ["query"], required: ["query"],
    async execute({ query }) {
      const { items, hasMore, source, totalMatches } = (await loadLocationCatalog()).search(query!, true);
      return { source, totalMatches, items: items.slice(0, LIMIT).map(item => `${item.code} · ${item.displayName.slice(0, 120)}`), hasMore: hasMore || items.length > LIMIT };
    },
  },
  FIND_SHIPMENT: {
    description: "Tìm lô hàng theo tham chiếu, booking, tên khách hoặc tuyến.",
    parameters: ["query"], required: ["query"], recordKind: () => "shipment",
    execute({ query }, { queryDb, trackingMode, actor }) {
      return queryDb(async (db) => {
        const page = await listShipmentIndex(db, { q: query, limit: LIMIT }, trackingMode, actor.id);
        const records = page.items.map((item) => ({
          id: item.id, kind: "shipment" as const, updatedAt: item.updated_at, href: `#shipment=${item.id}`,
          selectionLabel: item.reference.slice(0, 220),
          label: `${item.reference} · ${item.pol_code} → ${item.pod_code} · ${item.status}`.slice(0, 220),
        }));
        return { source: `GFL_SHIPMENT_INDEX · ${actor.kind}`, records, items: records.map(r => r.label), hasMore: page.nextCursor !== null, totalMatches: page.total ?? undefined };
      });
    },
  },
  FIND_RECORDS: {
    description: `Tìm theo kind và query, status hoặc recordId của hồ sơ liên quan. Có status: ${Object.keys(definitions).filter(kind => definitions[kind as RecordKind].status).join(", ")}. Quan hệ: ${Object.entries(definitions)
      .flatMap(([kind, def]) => def.relation ? [`${kind} theo ${def.relation.kind}`] : []).join(", ")}. Dùng unquoted=true cho RFQ chưa có báo giá.`,
    parameters: ["kind", "query", "recordId", "status", "unquoted"], required: ["kind"], recordKind: ({ kind }) => kind,
    valid: ({ kind, query, recordId, status, unquoted }) =>
      !!(query || recordId || status || unquoted) && (kind === "rfq" || unquoted === undefined) && (!status || !!(kind && definitions[kind].status)),
    execute({ kind, query, status, unquoted }, { queryDb, actor, selected }) {
      return queryDb(async (db) => {
        if (selected && !(await visibleDiscoveryRecord(db, actor, selected)))
          return { source: `PostgreSQL · ${actor.kind}`, items: [], hasMore: false };
        return findRecords(db, actor, kind!, { query, status: status?.toUpperCase(), unquoted, related: selected });
      });
    },
  },
  READ_RECORD: {
    description: "Đọc bằng recordId đã xác minh. Với tra cứu đã lưu, dùng equipment, scheduleId hoặc nextOffset từ trang trước làm offset. Giá gắn với từng lịch và thiết bị; giá lịch sử chỉ để đối chiếu. Với RFQ, dùng nextTextOffset làm textOffset để đọc thêm nội dung yêu cầu.",
    parameters: ["recordId", "equipment", "scheduleId", "offset", "textOffset"], required: ["recordId"],
    async execute({ equipment, scheduleId, offset, textOffset }, { queryDb, actor, selected, resolve }) {
      if (!selected) throw new Error("Unverified record");
      if (selected.kind !== "search" && (equipment || scheduleId || offset !== undefined))
        throw new Error("Filters require a saved search");
      if (selected.kind !== "rfq" && textOffset !== undefined) throw new Error("Text offsets require an RFQ");
      const result = await queryDb(db => findRecords(db, actor, selected.kind, { id: selected.id }));
      const record = result.records?.[0];
      const refs = record && discoveryRefs(record);
      if (!refs) return result;
      const context = await resolve(refs, { equipment, scheduleId, offset, textOffset });
      const root = context.presentation?.sections.find(({ heading }) => heading === "Tình hình hiện tại");
      const items = [...(root?.items ?? []), ...context.factsVi, ...context.uncertainty]
        .filter((fact, index, facts) => facts.indexOf(fact) === index).slice(0, 7).map(fact => fact.slice(0, 250));
      const stale = context.uncertainty.some(line => line.includes("Tra cứu đã quá hạn"));
      return { ...result, totalMatches: undefined, items, stale, details: context.discoveryEvidence };
    },
  },
} satisfies Record<string, ReadRegistration>;

const toolNames = Object.keys(readCapabilities) as LookupTool[];
export type LookupTool = keyof typeof readCapabilities;
const registrations: Record<LookupTool, ReadRegistration> = readCapabilities;
export const lookupCall = z.strictObject({
  tool: z.enum(toolNames),
  ...parameters.partial().shape,
}).refine((call) => {
  const spec = registrations[call.tool];
  return spec.required.every(key => call[key] !== undefined) &&
    Object.keys(readFields).every(key => call[key as keyof ReadParameters] === undefined || spec.parameters.includes(key as keyof ReadParameters)) &&
    (!spec.valid || spec.valid(call));
});
export type LookupCall = z.output<typeof lookupCall>;

export const lookupItemSchema = {
  type: "object", additionalProperties: false, required: ["tool"],
  properties: { tool: { type: "string", enum: toolNames }, ...z.toJSONSchema(parameters).properties },
};
export const lookupDescriptions = toolNames.map(name => {
  const spec = registrations[name];
  const args = spec.parameters.map(key => spec.required.includes(key) ? key : `${key}?`);
  return `${name}(${args.join(", ")}): ${spec.description}`;
}).join("\n");

export function lookupRecordKind(call: LookupCall) {
  return registrations[call.tool].recordKind?.(call);
}

export async function lookupOperationalRecord(
  pool: Pool, actor: Actor, call: LookupCall, selected: DiscoveryRecord | undefined,
  trackingMode: TrackingMode, resolve: ReadRuntime["resolve"],
): Promise<LookupResult> {
  return registrations[call.tool].execute(call, {
    actor, trackingMode, selected, resolve,
    queryDb: read => transaction(pool, async (db) => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = '2000ms'");
      return read(db);
    }),
  });
}
