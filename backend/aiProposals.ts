import { discoveryRefs, visibleDiscoveryRecord, type DiscoveryRecord } from "./copilotDiscovery.ts";
import { routeWatchRule, routeWatchRuleFromBaseline } from "../shared/routeWatch.ts";
import { unlocodeSchema, distinctRoute } from "./operationsSchema.ts";
import type { RouteWatchAction, RouteWatchProposalParams } from "../shared/aiProposals.ts";
/**
 * GFL AI Agent proposals — durable, staff-confirmed actions (migration 023, 025).
 *
 * Copilot may only PROPOSE; nothing runs until a staff confirm carrying `{revision}` (edits
 * bump the revision so a confirm never runs stale values):
 *  - SEARCH_OPTIONS: a carrier search. WATCH_OPTION: watch an option of a search card.
 *  - WATCH_EDIT / RFQ_ASSIGN_CUSTOMER / RFQ_EDIT / ALERT_RESOLVE: change a watch, request or
 *    alert already open in this chat. These bind to the thread's own server-verified
 *    `monitorId`/`rfqId`/`alertId` (`OperationalCopilotRefs`), never a record named in AI text.
 *
 *  - Claim: `UPDATE … status='EXECUTING' WHERE status='PROPOSED' AND revision AND expires_at>now()`
 *    so simultaneous confirms execute exactly once.
 *  - SEARCH reuses the Planner search (quota, cache, TEST/LIVE, provenance). It is read-only,
 *    so a crash/timeout ends UNCERTAIN and is never retried automatically.
 *  - Every other kind writes through the same shared function the manual screen uses
 *    (saveWatch, patchWatchSubscription, createRequest/updateRequest, resolveAlert), inside
 *    the transaction that marks the proposal CONFIRMED — never a duplicated write path.
 */
import express from "express";
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction } from "./db.ts";
import {
  ApiError,
  createContact,
  createCustomer,
  createRequest,
  dataKind,
  updateCustomer,
  updateRequest,
  type RequestRow,
} from "./operations.ts";
import { editWatch, saveWatch, patchWatchSubscription, resolveAlert } from "./monitoring.ts";
import { changeRecordVisibility } from "./recordVisibility.ts";
import { liveBackgroundEnabled, schedulerEnabled } from "./watchEngine.ts";
import { createQuote, issueQuote, updateQuoteDraft } from "./quotations.ts";
import {
  createInput as shipmentCreateInput,
  createShipment,
  shippingStatuses,
  updateInput as shipmentUpdateInput,
  updateShipment,
} from "./shipping.ts";
import type { InlineAiFile } from "../shared/conversations.ts";
import type { ExtractedEmailFields, PlannerSearchFilters } from "../shared/types.ts";
import type { OperationalCopilotRefs, RequestInput } from "../shared/operations.ts";
import type { TrackingMode } from "../shared/tracking.ts";
import { watchPriceRequestFromFilters, resolveWatchSettings, validateWatchSettings, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES, type PriceAlertMode } from "../shared/watchSettings.ts";
import {
  AI_VISIBILITY_ENTITY_TYPES,
  PROPOSAL_TTL_MS,
  RFQ_EDIT_FIELDS,
  SEARCH_FIELDS,
  SHIPMENT_UPDATE_STATUSES,
  WATCH_EDIT_FIELDS,
  alertResolveBlockers,
  applyRfqEditPatch,
  applySearchEdit,
  contactCreateBlockers,
  customerCreateBlockers,
  customerEditBlockers,
  evidenceFor,
  matchCustomerByName,
  normalizeContactEmail,
  normalizeCustomerName,
  normalizeQuoteMarkup,
  normalizeRfqEditFields,
  normalizeSearchField,
  normalizeWatchEdit,
  normalizeWatchPriceSetting,
  priceBaselineExpired,
  quoteCustomerBlockers,
  requestDraftFrom,
  resolveCardPosition,
  reviewedConfirmationsFor,
  rfqAssignBlockers,
  rfqEditBlockers,
  AI_PROPOSAL_CAPABILITIES,
  rfqReviewBlockReason,
  rfqReviewConfirmBlockers,
  searchBlockers,
  searchFiltersFor,
  shipmentCreateBlockers,
  shipmentUpdateBlockers,
  summarizeSearch,
  watchBlockers,
  watchDeliveryVi,
  watchEditBlockers,
  type AiProposal,
  type AiProposalKind,
  type AiVisibilityEntityType,
  type AlertResolveParams,
  type AlertResolveResultSummary,
  type ContactCreateParams,
  type ContactResultSummary,
  type CustomerCreateParams,
  type CustomerEditParams,
  type CustomerResultSummary,
  type EvidenceMap,
  type QuoteCustomerParams,
  type QuoteResultSummary,
  type RecordVisibilityParams,
  type RecordVisibilityResultSummary,
  type RfqAssignCustomerParams,
  type RfqEditField,
  type RfqEditParams,
  type RfqReviewConfirmParams,
  type RfqReviewResultSummary,
  type RfqWriteResultSummary,
  SEARCH_MODES,
  type SearchMode,
  type SearchField,
  type SearchParams,
  type SearchResultSummary,
  type ShipmentCreateParams,
  type ShipmentResultSummary,
  type ShipmentUpdateParams,
  type ShipmentUpdateResultSummary,
  type TrackingRefreshParams,
  type TrackingRefreshResultSummary,
  type WatchEditParams,
  type WatchEditResultSummary,
  type WatchParams,
  type WatchResultSummary,
} from "../shared/aiProposals.ts";

type Kind = "TEST" | "LIVE";
interface Actor {
  id: string;
  kind: string;
}
/** What the model proposed (already schema-shaped by Copilot; still untrusted). */
export interface ProposalDraft {
  kind: AiProposalKind;
  searchMode?: SearchMode;
  routeAction?: RouteWatchAction;
  routeRule?: unknown;
  fields?: { field: string; value: string; quote?: string; uncertain?: boolean }[];
  position?: number;
  pause?: boolean;
  intervalMinutes?: number;
  customerNameHint?: string;
  state?: string;
  note?: string;
  name?: string;
  notes?: string;
  email?: string;
  hidden?: boolean;
  reference?: string;
  cargo?: string;
  expectedEquipmentCount?: number;
  status?: string;
  markup?: string;
  polCode?: string;
  podCode?: string;
  priceThresholdPct?: number;
  priceAlertMode?: string;
}
export interface ProposalExecutors {
  /** The Planner search (`performCarrierSearch`). */
  search: (body: unknown, staffId: string, schedulesOnly: boolean) => Promise<{ provenanceId: string; hasPartialFailure?: boolean; dataSourceMode?: string; rateDiagnostics?: any[]; scheduleDiagnostics?: any[] }>;
  /** Server default Planner filters for the active carrier mode. */
  baseFilters: () => PlannerSearchFilters;
  /** Current carrier configuration fingerprint (a changed config invalidates saved searches). */
  fingerprint: () => string;
  /** Manual T&T refresh (`refreshShipmentTracking`), the same call the shipment screen's button makes. */
  refreshTracking: (shipmentId: string, staffId: string) => Promise<{ refresh: { outcome: string; message?: string | null } }>;
  /** Active T&T data source (admin-configured), for `updateShipment`/`createShipment`'s attention re-derivation. */
  trackingMode: () => TrackingMode;
  /** Re-derives stored T&T attention after a shipment's route or quantity changes (same call the shipment routes make). */
  rederiveAttention: (db: PoolClient, shipmentId: string, kind: string, mode: TrackingMode) => Promise<void>;
}

const UNCERTAIN_VI =
  "Chưa rõ kết quả tra cứu (gián đoạn hoặc quá thời gian). Hệ thống không tự chạy lại; mở Planner để xem lần tra gần nhất hoặc hỏi lại GFL AI.";
const EXECUTING_LEASE_MS = 5 * 60 * 1000;

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
const fieldValue = (field: SearchField, raw: string): unknown => {
  const v = raw.trim();
  if (field === "isHazardous") return /^(true|yes|có|co|dg)$/i.test(v) ? true : /^(false|no|không|khong)$/i.test(v) ? false : v;
  if (field === "containerQuantity" || field === "cargoGrossWeightKg") return Number(v.replace(/[.,\s](?=\d{3}\b)/g, ""));
  return v;
};

const routeInterval = z.number().int().min(MIN_INTERVAL_MINUTES).max(MAX_INTERVAL_MINUTES);
const smartRouteInput = z.strictObject({
  polCode: unlocodeSchema,
  podCode: unlocodeSchema,
  rule: routeWatchRule,
}).refine(...distinctRoute);

/** Fields staff changed since the AI proposal, per kind (each kind owns its own comparison). */
function editedFields(kind: string, original: any, params: any, evidence: EvidenceMap): string[] {
  switch (kind) {
    case "SEARCH_OPTIONS":
    case "RFQ_EDIT":
      return Object.keys(evidence || {}).filter((f) => evidence[f]?.source === "STAFF");
    case "WATCH_OPTION":
      return [
        ...(original.position !== params.position ? ["position"] : []),
        // Moving to another option resets the price choice; only an explicit change counts as an edit.
        ...(params.watchPrice !== Boolean(params.option?.price) ? ["watchPrice"] : []),
        ...(original.priceThresholdPct !== params.priceThresholdPct ? ["priceThresholdPct"] : []),
        ...(original.priceAlertMode !== params.priceAlertMode ? ["priceAlertMode"] : []),
      ];
    case "WATCH_EDIT":
      return [
        ...(original.pause !== params.pause ? ["pause"] : []),
        ...(original.intervalMinutes !== params.intervalMinutes ? ["intervalMinutes"] : []),
        ...(original.priceThresholdPct !== params.priceThresholdPct ? ["priceThresholdPct"] : []),
        ...(original.priceAlertMode !== params.priceAlertMode ? ["priceAlertMode"] : []),
      ];
    case "RFQ_ASSIGN_CUSTOMER":
      return original.customerId !== params.customerId ? ["customerId"] : [];
    case "ALERT_RESOLVE":
      return [
        ...(original.state !== params.state ? ["state"] : []),
        ...(original.note !== params.note ? ["note"] : []),
      ];
    case "CUSTOMER_CREATE":
    case "CUSTOMER_EDIT":
      return [
        ...(original.name !== params.name ? ["name"] : []),
        ...((original.notes || "") !== (params.notes || "") ? ["notes"] : []),
      ];
    case "CONTACT_CREATE":
      return [
        ...(original.name !== params.name ? ["name"] : []),
        ...((original.email || "") !== (params.email || "") ? ["email"] : []),
      ];
    case "RECORD_VISIBILITY":
      return original.hidden !== params.hidden ? ["hidden"] : [];
    case "QUOTE_CUSTOMER":
      return [
        ...(original.position !== params.position ? ["position"] : []),
        ...(original.customerId !== params.customerId ? ["customerId"] : []),
        ...((original.markup || "0") !== (params.markup || "0") ? ["markup"] : []),
      ];
    case "SHIPMENT_CREATE":
      return [
        ...(original.customerId !== params.customerId ? ["customerId"] : []),
        ...(original.reference !== params.reference ? ["reference"] : []),
        ...(original.polCode !== params.polCode ? ["polCode"] : []),
        ...(original.podCode !== params.podCode ? ["podCode"] : []),
        ...((original.cargo || "") !== (params.cargo || "") ? ["cargo"] : []),
        ...(original.expectedEquipmentCount !== params.expectedEquipmentCount ? ["expectedEquipmentCount"] : []),
      ];
    case "SHIPMENT_UPDATE":
      return [
        ...((original.cargo || "") !== (params.cargo || "") ? ["cargo"] : []),
        ...(original.expectedEquipmentCount !== params.expectedEquipmentCount ? ["expectedEquipmentCount"] : []),
        ...(original.status !== params.status ? ["status"] : []),
        ...(original.note !== params.note ? ["note"] : []),
      ];
    default:
      return [];
  }
}
/** What still blocks confirming, per kind (empty = ready). */
function kindBlockers(kind: string, params: any, evidence: EvidenceMap, dataKind: string, now: number): string[] {
  switch (kind) {
    case "SEARCH_OPTIONS":
      return searchBlockers(params, evidence, dataKind as Kind, now);
    case "WATCH_OPTION":
      return watchBlockers(params.searchedAt, now);
    case "WATCH_ROUTE":
      if (["CREATE", "EDIT"].includes(params.action))
        return smartRouteInput.safeParse(params.criteria).success ? [] : ["Cập nhật đề xuất với chế độ báo chuyến mới trước khi xác nhận."];
      return params.targetRoute ? [] : ["Hỏi lại GFL AI để xác nhận đúng tuyến theo dõi."];
    case "WATCH_EDIT":
      return watchEditBlockers(params);
    case "RFQ_ASSIGN_CUSTOMER":
      return rfqAssignBlockers(params);
    case "RFQ_EDIT":
      return [
        ...rfqEditBlockers(params.fields),
        ...(!params.fieldsChecked && Object.keys(params.fields).some(field => evidence[field]?.source === "AI_UNVERIFIED")
          ? ["Kiểm tra lại các gợi ý AI trước khi lưu yêu cầu."] : []),
      ];
    case "ALERT_RESOLVE":
      return alertResolveBlockers(params);
    case "CUSTOMER_CREATE":
      return customerCreateBlockers(params);
    case "CUSTOMER_EDIT":
      return customerEditBlockers(params);
    case "CONTACT_CREATE":
      return contactCreateBlockers(params);
    case "RFQ_REVIEW_CONFIRM":
      return rfqReviewConfirmBlockers(params);
    case "QUOTE_CUSTOMER":
      return quoteCustomerBlockers(params);
    case "SHIPMENT_CREATE":
      return shipmentCreateBlockers(params);
    case "SHIPMENT_UPDATE":
      return shipmentUpdateBlockers(params);
    default:
      return [];
  }
}
function dto(row: any, now = Date.now()): AiProposal {
  const expired = row.status === "PROPOSED" && new Date(row.expires_at).getTime() <= now;
  const status = expired ? "EXPIRED" : row.status;
  const original = row.history?.[0]?.params || row.params;
  const edited = editedFields(row.kind, original, row.params, row.evidence || {});
  if (row.kind === "SEARCH_OPTIONS" && Boolean(original.cargoChecked) !== Boolean(row.params.cargoChecked)) edited.push("cargoChecked");
  if (row.kind === "SEARCH_OPTIONS" && original.searchMode !== row.params.searchMode) edited.push("searchMode");
  if (row.kind === "RFQ_EDIT" && Boolean(original.fieldsChecked) !== Boolean(row.params.fieldsChecked)) edited.push("fieldsChecked");
  const blockers = status !== "PROPOSED" ? [] : kindBlockers(row.kind, row.params, row.evidence || {}, row.data_kind, now);
  return {
    id: row.id,
    kind: row.kind,
    revision: row.revision,
    status,
    dataKind: row.data_kind,
    params: row.params,
    target: row.params.discoveredTarget,
    evidence: row.evidence || {},
    blockers,
    edited,
    result: row.result || undefined,
    error: expired ? "Đề xuất đã hết hạn — hỏi lại GFL AI để tạo đề xuất mới." : row.error || undefined,
    expiresAt: iso(row.expires_at),
    updatedAt: iso(row.updated_at),
  };
}

/** Executions that lost their process are reported, never resumed. */
async function sweep(db: Pool | PoolClient, where: string, args: unknown[]) {
  await db.query(
    `UPDATE gfl_ai_proposals SET status='UNCERTAIN',error=$${args.length + 1},lease_until=NULL,updated_at=now()
     WHERE ${where} AND status='EXECUTING' AND lease_until<now()`,
    [...args, UNCERTAIN_VI],
  );
}

async function delivery(db: Pool | PoolClient, actor: Actor) {
  const push = (
    await db.query(
      `SELECT coalesce((SELECT (prefs->>'enabled')::boolean FROM gfl_notification_prefs WHERE user_id=$1),false) enabled,
        EXISTS(SELECT 1 FROM gfl_push_subscriptions WHERE user_id=$1 AND data_kind=$2 AND revoked_at IS NULL) device`,
      [actor.id, actor.kind],
    )
  ).rows[0];
  return watchDeliveryVi({
    dataKind: actor.kind as Kind,
    liveEnabled: liveBackgroundEnabled(),
    schedulerEnabled: schedulerEnabled(),
    pushEnabled: Boolean(push?.enabled && push?.device),
  });
}

/** Proposal of each message (thread view); refreshes the live watch status line. */
export async function attachProposals<T extends { id: string }>(pool: Pool, actor: Actor, messages: T[]) {
  if (!messages.length) return messages;
  const ids = messages.map((m) => m.id);
  await sweep(pool, "message_id=ANY($1::uuid[])", [ids]);
  const rows = (
    await pool.query("SELECT * FROM gfl_ai_proposals WHERE message_id=ANY($1::uuid[]) AND user_id=$2 AND data_kind=$3", [
      ids,
      actor.id,
      actor.kind,
    ])
  ).rows;
  if (!rows.length) return messages;
  const now = await (rows.some((r) => r.kind === "WATCH_OPTION" && r.status === "CONFIRMED") ? delivery(pool, actor) : null);
  const byMessage = new Map(rows.map((r) => [r.message_id, dto(r)]));
  return messages.map((m) => {
    const proposal = byMessage.get(m.id);
    if (proposal?.kind === "WATCH_OPTION" && proposal.result && now) (proposal.result as WatchResultSummary).delivery = now;
    return proposal ? { ...m, proposal } : m;
  });
}

/** Search cards of a thread for the model ("phương án thứ hai" = position 2 of the latest card). */
export async function latestSearchCard(db: Pool | PoolClient, threadId: string, actor: Actor) {
  const row = (
    await db.query(
      `SELECT id,result FROM gfl_ai_proposals WHERE thread_id=$1 AND user_id=$2 AND data_kind=$3
       AND kind='SEARCH_OPTIONS' AND status='CONFIRMED' ORDER BY updated_at DESC LIMIT 1`,
      [threadId, actor.id, actor.kind],
    )
  ).rows[0];
  return row ? { proposalId: row.id as string, result: row.result as SearchResultSummary } : null;
}
export function searchCardText(card: { result: SearchResultSummary } | null): string {
  if (!card) return "";
  const r = card.result;
  const lines = r.options.map(
    (o) =>
      `${o.position}. ${o.carrierName} ${o.vessel} ${o.voyage} · ETD ${o.etd.slice(0, 10)} · ETA ${o.eta.slice(0, 10)} · ${o.transitDays} ngày · ${o.transshipments} chuyển tải · ${o.price ? `${o.price.amount} ${o.price.currency}/${o.price.equipment} (${o.price.product})` : "chưa có giá"}`,
  );
  return `Thẻ kết quả tra cứu mới nhất trong cuộc trò chuyện (${r.filters.polCode}→${r.filters.podCode}, tra lúc ${r.searchedAt}; ${r.total} phương án, hiển thị ${r.options.length}):\n${lines.join("\n")}`;
}

/**
 * Turns the model's draft into a stored proposal inside the turn's completion transaction.
 * Returns a notice (Vietnamese) when nothing could be proposed safely.
 */
export async function createProposal(
  db: PoolClient,
  input: {
    actor: Actor;
    threadId: string;
    messageId: string;
    draft: ProposalDraft;
    texts: string[];
    files: Pick<InlineAiFile, "extractedText">[];
    /** The thread's own server-verified screen context (set once at thread creation). */
    context: OperationalCopilotRefs;
    discoveredTarget?: DiscoveryRecord;
  },
): Promise<{ proposal?: AiProposal; noticeVi?: string }> {
  const { actor, draft, discoveredTarget } = input;
  let context = input.context;
  let target: DiscoveryRecord | undefined;
  if (discoveredTarget) {
    const ref = discoveryRefs(discoveredTarget);
    if (!ref || !AI_PROPOSAL_CAPABILITIES[draft.kind].targets.some(kind => kind === discoveredTarget.kind) ||
      (draft.kind === "WATCH_ROUTE" && (!draft.routeAction || draft.routeAction === "CREATE")))
      return { noticeVi: "Hồ sơ tìm thấy không phù hợp với thao tác được đề xuất." };
    const key = Object.keys(ref)[0] as keyof OperationalCopilotRefs;
    if (Object.values(context).some((value) => value !== undefined) && context[key] !== discoveredTarget.id)
      return { noticeVi: "Hồ sơ tìm thấy khác hồ sơ đang mở. Mở đúng hồ sơ để thực hiện thay đổi." };
    target = await visibleDiscoveryRecord(db, actor, discoveredTarget);
    if (!target) return { noticeVi: "Hồ sơ đã tìm thấy không còn hiển thị. Tra cứu lại trước khi thay đổi." };
    if (!context[key]) context = ref;
    else if (draft.kind === "RECORD_VISIBILITY") context = ref;
  }
  const expiresAt = new Date(Date.now() + PROPOSAL_TTL_MS);
  const insert = async (kind: string, params: object, evidence: EvidenceMap) =>
    (
      await db.query(
        `INSERT INTO gfl_ai_proposals(id,user_id,data_kind,thread_id,message_id,kind,params,evidence,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(message_id) DO UPDATE SET updated_at=gfl_ai_proposals.updated_at RETURNING *`,
        [randomUUID(), actor.id, actor.kind, input.threadId, input.messageId, kind, target ? { ...params, discoveredTarget: target } : params, evidence, expiresAt],
      )
    ).rows[0];
  if (draft.kind === "WATCH_ROUTE") {
    const action = draft.routeAction ?? "CREATE";
    const params: RouteWatchProposalParams = { action };
    let baseline;
    if (action !== "CREATE") {
      if (!context.monitorId) return { noticeVi: "Mở mục theo dõi tuyến cần thay đổi rồi hỏi lại GFL AI." };
      const monitor = (await db.query(
        `SELECT m.baseline,m.version,w.settings FROM gfl_monitors m JOIN gfl_watch_subscriptions w ON w.monitor_id=m.id
         WHERE m.id=$1 AND w.user_id=$2 AND m.data_kind=$3 AND m.target_kind='ROUTE_REQUIREMENT' AND m.merged_into IS NULL
         AND (w.state<>'CLOSED' OR $4='RESUME') AND ($4<>'EDIT' OR m.baseline ? 'rule')`,
        [context.monitorId, actor.id, actor.kind, action],
      )).rows[0];
      if (!monitor) return { noticeVi: "Không tìm thấy mục theo dõi tuyến." };
      params.monitorId = context.monitorId;
      params.version = monitor.version;
      baseline = monitor.baseline;
      if (action === "EDIT") params.currentIntervalMinutes = resolveWatchSettings(monitor.settings).intervalMinutes;
      else params.targetRoute = { polCode: baseline.polCode, podCode: baseline.podCode };
    }
    if (action === "CREATE" || action === "EDIT") {
      const patch = draft.routeRule && typeof draft.routeRule === "object" && !Array.isArray(draft.routeRule)
        ? draft.routeRule : {};
      const oldRule = baseline ? routeWatchRuleFromBaseline(baseline) : {};
      const rule: Record<string, unknown> = { ...oldRule, ...patch };
      for (const key of ["etd", "eta", "transit", "buyingRate"] as const) {
        const value = rule[key];
        if (key in patch && value && typeof value === "object" && !Array.isArray(value)) {
          const previous = key in oldRule ? (oldRule as Record<string, unknown>)[key] : undefined;
          rule[key] = Object.fromEntries(Object.entries({ ...(previous as object), ...value }).filter(([, v]) => v !== null));
        }
      }
      for (const key of Object.keys(rule)) if (rule[key] === null) delete rule[key];
      if (!("mode" in patch) && Object.keys(patch).some((key) => key !== "mode" && (patch as Record<string, unknown>)[key] != null))
        rule.mode = "MATCH_NEW";
      rule.mode ??= "ALL_NEW";
      if (draft.intervalMinutes !== undefined) {
        const settings = validateWatchSettings({ intervalMinutes: draft.intervalMinutes });
        if (!settings.ok) return { noticeVi: settings.error };
        params.intervalMinutes = draft.intervalMinutes;
      }
      const criteria = smartRouteInput.safeParse({
        polCode: draft.polCode ?? baseline?.polCode, podCode: draft.podCode ?? baseline?.podCode, rule,
      });
      if (!criteria.success) {
        const field = criteria.error.issues[0]?.path;
        const priceFields: Record<string, string> = { currency: "loại tiền", equipmentType: "loại container", quantity: "số lượng container",
          from: "giá tối thiểu", to: "giá tối đa", productType: "sản phẩm giá" };
        const noticeVi = field?.[0] === "rule" && field[1] === "buyingRate"
          ? field[2] && priceFields[String(field[2])] ? `Hãy kiểm tra hoặc bổ sung ${priceFields[String(field[2])]}.` : criteria.error.issues[0].message
          : field?.[0] === "rule" ? criteria.error.issues[0].message
          : "Hãy cho biết cảng đi và cảng đến để tạo theo dõi tuyến.";
        return { noticeVi };
      }
      params.criteria = criteria.data;
    }
    return { proposal: dto(await insert("WATCH_ROUTE", params, {})) };
  }
  if (draft.kind === "WATCH_EDIT") {
    if (!context.monitorId) return { noticeVi: "Chưa rõ bạn muốn sửa mục theo dõi nào — mở mục theo dõi đó rồi hỏi lại GFL AI." };
    const { params, errors } = normalizeWatchEdit(draft);
    if (Object.keys(errors).length) return { noticeVi: Object.values(errors)[0] };
    return { proposal: dto(await insert("WATCH_EDIT", { monitorId: context.monitorId, ...params }, {})) };
  }
  if (draft.kind === "RFQ_ASSIGN_CUSTOMER") {
    if (!context.rfqId) return { noticeVi: "Chưa rõ bạn muốn gán khách cho yêu cầu nào — mở yêu cầu đó rồi hỏi lại GFL AI." };
    const rfqVersion = (await db.query("SELECT version FROM gfl_rfqs WHERE id=$1 AND data_kind=$2", [context.rfqId, actor.kind])).rows[0];
    if (!rfqVersion) return { noticeVi: "Không tìm thấy yêu cầu để gán khách." };
    const customers = (await db.query("SELECT id,name FROM gfl_customers WHERE data_kind=$1", [actor.kind])).rows;
    const customerId = draft.customerNameHint ? matchCustomerByName(draft.customerNameHint, customers) : undefined;
    const params: RfqAssignCustomerParams = { rfqId: context.rfqId, customerId, customerNameHint: draft.customerNameHint, baseVersion: rfqVersion.version };
    return { proposal: dto(await insert("RFQ_ASSIGN_CUSTOMER", params, {})) };
  }
  if (draft.kind === "RFQ_EDIT") {
    if (!context.rfqId) return { noticeVi: "Chưa rõ bạn muốn sửa yêu cầu nào — mở yêu cầu đó rồi hỏi lại GFL AI." };
    const rfq = (await db.query("SELECT version FROM gfl_rfqs WHERE id=$1 AND data_kind=$2", [context.rfqId, actor.kind])).rows[0];
    if (!rfq) return { noticeVi: "Không tìm thấy yêu cầu để sửa." };
    const verifiable = input.texts.filter((t) => t.trim());
    const hasFiles = input.files.length > 0;
    const quotes: Partial<Record<RfqEditField, unknown>> = {};
    const raw: Record<string, unknown> = {};
    for (const item of draft.fields || []) if (RFQ_EDIT_FIELDS.includes(item.field as RfqEditField)) {
      raw[item.field] = item.value;
      quotes[item.field as RfqEditField] = item.quote;
    }
    const uncertainFields = new Set(draft.fields?.filter(item => item.uncertain).map(item => item.field));
    const { fields, evidence } = normalizeRfqEditFields(raw, quotes, verifiable, hasFiles, uncertainFields);
    if (!Object.keys(fields).length) return { noticeVi: "Chưa đọc được trường nào để sửa trên yêu cầu này." };
    const params: RfqEditParams = { rfqId: context.rfqId, fields, baseVersion: rfq.version };
    return { proposal: dto(await insert("RFQ_EDIT", params, evidence)) };
  }
  if (draft.kind === "ALERT_RESOLVE") {
    if (!context.alertId) return { noticeVi: "Chưa rõ bạn muốn xử lý cảnh báo nào — mở cảnh báo đó rồi hỏi lại GFL AI." };
    const alertVersion = (await db.query("SELECT version FROM gfl_alerts WHERE id=$1", [context.alertId])).rows[0];
    if (!alertVersion) return { noticeVi: "Không tìm thấy cảnh báo để xử lý." };
    const state = draft.state === "RESOLVED" ? "RESOLVED" : "REVIEWED";
    const params: AlertResolveParams = { alertId: context.alertId, state, note: String(draft.note || "").slice(0, 2000), baseVersion: alertVersion.version };
    return { proposal: dto(await insert("ALERT_RESOLVE", params, {})) };
  }
  if (draft.kind === "CUSTOMER_CREATE") {
    const name = normalizeCustomerName(draft.name).value;
    if (!name) return { noticeVi: "Chưa đọc được tên khách hàng để tạo mới." };
    const notes = typeof draft.notes === "string" ? draft.notes.slice(0, 4000) : undefined;
    const params: CustomerCreateParams = { name, ...(notes ? { notes } : {}) };
    return { proposal: dto(await insert("CUSTOMER_CREATE", params, {})) };
  }
  if (draft.kind === "CUSTOMER_EDIT") {
    if (!context.customerId) return { noticeVi: "Chưa rõ bạn muốn sửa khách hàng nào — mở đúng khách hàng rồi hỏi lại GFL AI." };
    const name = draft.name !== undefined ? normalizeCustomerName(draft.name).value : undefined;
    const notes = typeof draft.notes === "string" ? draft.notes.slice(0, 4000) : undefined;
    if (name === undefined && notes === undefined) return { noticeVi: "Chưa đọc được thay đổi nào cho khách hàng này." };
    const customerVersion = (await db.query("SELECT version FROM gfl_customers WHERE id=$1 AND data_kind=$2", [context.customerId, actor.kind])).rows[0];
    if (!customerVersion) return { noticeVi: "Không tìm thấy khách hàng để sửa." };
    const params: CustomerEditParams = {
      customerId: context.customerId,
      ...(name !== undefined ? { name } : {}),
      ...(notes !== undefined ? { notes } : {}),
      baseVersion: customerVersion.version,
    };
    return { proposal: dto(await insert("CUSTOMER_EDIT", params, {})) };
  }
  if (draft.kind === "CONTACT_CREATE") {
    if (!context.customerId) return { noticeVi: "Chưa rõ thêm liên hệ cho khách hàng nào — mở đúng khách hàng rồi hỏi lại GFL AI." };
    const name = normalizeCustomerName(draft.name).value;
    if (!name) return { noticeVi: "Chưa đọc được tên người liên hệ." };
    const email = draft.email !== undefined ? normalizeContactEmail(draft.email).value : undefined;
    const params: ContactCreateParams = { customerId: context.customerId, name, ...(email ? { email } : {}) };
    return { proposal: dto(await insert("CONTACT_CREATE", params, {})) };
  }
  if (draft.kind === "RECORD_VISIBILITY") {
    const scoped: { entityType: AiVisibilityEntityType; entityId: string } | undefined = context.rfqId
      ? { entityType: "REQUEST", entityId: context.rfqId }
      : context.shipmentId
        ? { entityType: "SHIPMENT", entityId: context.shipmentId }
        : context.monitorId
          ? { entityType: "WATCH", entityId: context.monitorId }
          : undefined;
    if (!scoped) return { noticeVi: "Chưa rõ bạn muốn ẩn/khôi phục bản ghi nào — mở đúng bản ghi rồi hỏi lại GFL AI." };
    const params: RecordVisibilityParams = { ...scoped, hidden: draft.hidden !== false };
    return { proposal: dto(await insert("RECORD_VISIBILITY", params, {})) };
  }
  if (draft.kind === "TRACKING_REFRESH") {
    if (!context.shipmentId) return { noticeVi: "Chưa rõ bạn muốn làm mới T&T cho lô hàng nào — mở đúng lô hàng rồi hỏi lại GFL AI." };
    const params: TrackingRefreshParams = { shipmentId: context.shipmentId };
    return { proposal: dto(await insert("TRACKING_REFRESH", params, {})) };
  }
  if (draft.kind === "RFQ_REVIEW_CONFIRM") {
    if (!context.rfqId) return { noticeVi: "Chưa rõ bạn muốn rà soát yêu cầu nào — mở yêu cầu đó rồi hỏi lại GFL AI." };
    const rfq = (await db.query("SELECT extracted,version FROM gfl_rfqs WHERE id=$1 AND data_kind=$2", [context.rfqId, actor.kind])).rows[0];
    if (!rfq) return { noticeVi: "Không tìm thấy yêu cầu để rà soát." };
    const params: RfqReviewConfirmParams = { rfqId: context.rfqId, blockedReasonVi: rfqReviewBlockReason(rfq.extracted), baseVersion: rfq.version };
    return { proposal: dto(await insert("RFQ_REVIEW_CONFIRM", params, {})) };
  }
  if (draft.kind === "QUOTE_CUSTOMER") {
    const card = await latestSearchCard(db, input.threadId, actor);
    if (!card) return { noticeVi: "Chưa có thẻ kết quả tra cứu trong cuộc trò chuyện này. Tra cứu trước, rồi chọn phương án để lập báo giá." };
    const pinned = resolveCardPosition(card.result.order, draft.position);
    if (!pinned.scheduleId) return { noticeVi: pinned.error };
    const option =
      card.result.options.find((o) => o.scheduleId === pinned.scheduleId) ||
      ({ position: Number(draft.position), scheduleId: pinned.scheduleId, carrierName: "", vessel: "", voyage: "", etd: "", eta: "", transitDays: 0, transshipments: 0, source: "SCHEDULES_ONLY", price: null } as const);
    let customerId = context.customerId;
    if (!customerId && draft.customerNameHint) {
      const customers = (await db.query("SELECT id,name FROM gfl_customers WHERE data_kind=$1", [actor.kind])).rows;
      customerId = matchCustomerByName(draft.customerNameHint, customers);
    }
    const { value: markup } = normalizeQuoteMarkup(draft.markup);
    const params: QuoteCustomerParams = {
      searchProposalId: card.proposalId,
      searchId: card.result.searchId,
      position: Number(draft.position),
      scheduleId: pinned.scheduleId,
      option: { ...option },
      ...(customerId ? { customerId } : {}),
      ...(draft.customerNameHint ? { customerNameHint: draft.customerNameHint } : {}),
      ...(markup ? { markup } : {}),
    };
    return { proposal: dto(await insert("QUOTE_CUSTOMER", params, {})) };
  }
  if (draft.kind === "SHIPMENT_CREATE") {
    let customerId = context.customerId;
    if (!customerId && draft.customerNameHint) {
      const customers = (await db.query("SELECT id,name FROM gfl_customers WHERE data_kind=$1", [actor.kind])).rows;
      customerId = matchCustomerByName(draft.customerNameHint, customers);
    }
    const polCode = normalizeSearchField("polCode", draft.polCode).value as string | undefined;
    const podCode = normalizeSearchField("podCode", draft.podCode).value as string | undefined;
    const params: ShipmentCreateParams = {
      ...(customerId ? { customerId } : {}),
      ...(draft.customerNameHint ? { customerNameHint: draft.customerNameHint } : {}),
      ...(draft.reference?.trim() ? { reference: draft.reference.trim().slice(0, 200) } : {}),
      ...(polCode ? { polCode } : {}),
      ...(podCode ? { podCode } : {}),
      ...(draft.cargo ? { cargo: draft.cargo.slice(0, 4000) } : {}),
      ...(draft.expectedEquipmentCount !== undefined ? { expectedEquipmentCount: draft.expectedEquipmentCount } : {}),
    };
    return { proposal: dto(await insert("SHIPMENT_CREATE", params, {})) };
  }
  if (draft.kind === "SHIPMENT_UPDATE") {
    if (!context.shipmentId) return { noticeVi: "Chưa rõ bạn muốn sửa lô hàng nào — mở đúng lô hàng rồi hỏi lại GFL AI." };
    const shipmentVersion = (await db.query("SELECT version FROM gfl_shipments WHERE id=$1 AND data_kind=$2", [context.shipmentId, actor.kind])).rows[0];
    if (!shipmentVersion) return { noticeVi: "Không tìm thấy lô hàng để sửa." };
    const status = (SHIPMENT_UPDATE_STATUSES as readonly string[]).includes(draft.status || "") ? (draft.status as (typeof SHIPMENT_UPDATE_STATUSES)[number]) : undefined;
    const params: ShipmentUpdateParams = {
      shipmentId: context.shipmentId,
      ...(draft.cargo !== undefined ? { cargo: draft.cargo.slice(0, 4000) } : {}),
      ...(draft.expectedEquipmentCount !== undefined ? { expectedEquipmentCount: draft.expectedEquipmentCount } : {}),
      ...(status ? { status } : {}),
      note: String(draft.note || "").slice(0, 2000),
      baseVersion: shipmentVersion.version,
    };
    return { proposal: dto(await insert("SHIPMENT_UPDATE", params, {})) };
  }
  if (draft.kind === "WATCH_OPTION") {
    const card = await latestSearchCard(db, input.threadId, actor);
    if (!card) return { noticeVi: "Chưa có thẻ kết quả tra cứu trong cuộc trò chuyện này. Tra cứu trước, rồi chọn phương án để theo dõi." };
    const pinned = resolveCardPosition(card.result.order, draft.position);
    if (!pinned.scheduleId) return { noticeVi: pinned.error };
    const option =
      card.result.options.find((o) => o.scheduleId === pinned.scheduleId) ||
      // Beyond the displayed top options the card still pins the id; the server re-reads the search.
      ({ position: Number(draft.position), scheduleId: pinned.scheduleId, carrierName: "", vessel: "", voyage: "", etd: "", eta: "", transitDays: 0, transshipments: 0, source: "SCHEDULES_ONLY", price: null } as const);
    const { value: priceThresholdPct } = normalizeWatchPriceSetting("priceThresholdPct", draft.priceThresholdPct);
    const { value: priceAlertMode } = normalizeWatchPriceSetting("priceAlertMode", draft.priceAlertMode);
    const params: WatchParams & { searchedAt: string } = {
      searchProposalId: card.proposalId,
      searchId: card.result.searchId,
      position: Number(draft.position),
      scheduleId: pinned.scheduleId,
      option: { ...option },
      watchPrice: Boolean(option.price),
      ...(priceThresholdPct !== undefined ? { priceThresholdPct: priceThresholdPct as number } : {}),
      ...(priceAlertMode !== undefined ? { priceAlertMode: priceAlertMode as PriceAlertMode } : {}),
      searchedAt: card.result.searchedAt,
    };
    return { proposal: dto(await insert("WATCH_OPTION", params, {})) };
  }
  // SEARCH_OPTIONS: every value is validated; evidence decides what staff must check.
  const verifiable = input.texts.filter((t) => t.trim());
  const hasFiles = input.files.length > 0;
  const raw: Record<string, unknown> = {};
  const evidence: EvidenceMap = {};
  for (const item of draft.fields || []) {
    const field = item.field as SearchField;
    if (!SEARCH_FIELDS.includes(field) || field in raw) continue;
    const { value, error } = normalizeSearchField(field, fieldValue(field, String(item.value ?? "")));
    if (error || value === undefined) continue;
    raw[field] = value;
    evidence[field] = evidenceFor(field, value, item.quote, verifiable, hasFiles, item.uncertain);
  }
  // Only an explicit schedule-only choice can remove Prices from a search.
  const params: SearchParams = { ...raw, searchMode: draft.searchMode ?? "WITH_PRICES" };
  if (params.isHazardous === false) {
    delete params.imoClass;
    delete params.unNumber;
    delete evidence.imoClass;
    delete evidence.unNumber;
  }
  return { proposal: dto(await insert("SEARCH_OPTIONS", params, evidence)) };
}

class ProposalFailure extends Error {}

/**
 * Opt-in: saves the chat source as a request with no customer yet (assigned later). A failure
 * here never undoes the search; the card says the request was not saved.
 */
async function saveRequest(db: PoolClient, proposal: any, actor: Actor): Promise<Pick<SearchResultSummary, "rfqId" | "rfqNoticeVi">> {
  const source = (
    await db.query(
      `SELECT u.text,u.attachment_ids,u.response->'request'->>'customInput' custom_input FROM gfl_chat_messages a
       JOIN gfl_chat_messages u ON u.thread_id=a.thread_id AND u.turn_id=a.turn_id AND u.sender='user' WHERE a.id=$1`,
      [proposal.message_id],
    )
  ).rows[0];
  const text = [source?.text, source?.custom_input].filter((t) => t?.trim()).join("\n\n").slice(0, 40000);
  const { subject, extracted } = requestDraftFrom(proposal.params, text);
  const input = {
    customerId: null,
    contactId: null,
    subject,
    emailBody: text,
    status: "ANALYZED" as const,
    extracted,
    confirmations: {},
  };
  const rfqId = randomUUID();
  await db.query("SAVEPOINT rfq");
  try {
    try {
      await createRequest(db, { ...input, attachmentIds: source?.attachment_ids || [] }, actor.id, rfqId);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      // Chat files can expire; the text alone is still worth keeping.
      await db.query("ROLLBACK TO SAVEPOINT rfq");
      await createRequest(db, { ...input, attachmentIds: [] }, actor.id, rfqId);
    }
    return { rfqId };
  } catch (error) {
    if (!(error instanceof ApiError || error instanceof z.ZodError)) throw error;
    await db.query("ROLLBACK TO SAVEPOINT rfq");
    return { rfqNoticeVi: "Chưa lưu được thành yêu cầu; kết quả tra cứu vẫn giữ." };
  }
}

/**
 * Confirms a proposal kind that is pure DB write (no outside carrier call): WATCH_OPTION and
 * every kind added since. Each writes through the same shared function the manual screen uses,
 * re-reading live state rather than trusting what the proposal saw when it was created — a
 * `ProposalFailure`/`ApiError`/`ZodError` here is caught by the caller and ends the proposal
 * FAILED, rolled back to the savepoint, with nothing written.
 */
async function runDbOnlyKind(db: PoolClient, kind: string, params: any, actor: Actor, executors: ProposalExecutors): Promise<unknown> {
  if (params.discoveredTarget && !(await visibleDiscoveryRecord(db, actor, params.discoveredTarget)))
    throw new ProposalFailure("Hồ sơ đã tìm thấy không còn hiển thị. Tra cứu lại trước khi thay đổi.");
  switch (kind) {
    case "WATCH_ROUTE": {
      const p = params as RouteWatchProposalParams;
      if (p.action === "CREATE") {
        const saved = await saveWatch(db, actor.id, { targetKind: "ROUTE_REQUIREMENT", criteria: p.criteria, settings: p.intervalMinutes === undefined ? undefined : { intervalMinutes: p.intervalMinutes } });
        return { monitorId: saved.monitorId, action: p.action };
      }
      if (!p.monitorId) throw new ProposalFailure("Không tìm thấy mục theo dõi tuyến.");
      if (p.action === "EDIT") {
        const forked = await editWatch(db, p.monitorId, actor.id, { version: p.version, baseline: p.criteria, settings: p.intervalMinutes === undefined ? undefined : { intervalMinutes: p.intervalMinutes } });
        return { monitorId: forked ?? p.monitorId, action: p.action };
      }
      // Keep the route on screen bound to the mutation even if a watch was edited after this card was proposed.
      const target = p.targetRoute;
      if (!target || !(await db.query(
        `SELECT 1 FROM gfl_monitors m JOIN gfl_watch_subscriptions w ON w.monitor_id=m.id
         WHERE m.id=$1 AND w.user_id=$2 AND m.data_kind=$3 AND m.target_kind='ROUTE_REQUIREMENT'
           AND m.baseline->>'polCode'=$4 AND m.baseline->>'podCode'=$5
         FOR NO KEY UPDATE OF m`,
        [p.monitorId, actor.id, actor.kind, target.polCode, target.podCode],
      )).rowCount) throw new ProposalFailure("Tuyến theo dõi đã thay đổi. Mở lại mục theo dõi rồi hỏi GFL AI.");
      await patchWatchSubscription(db, p.monitorId, actor.id, {
        state: p.action === "PAUSE" ? "PAUSED" : p.action === "RESUME" ? "ACTIVE" : "CLOSED",
      });
      return { monitorId: p.monitorId, action: p.action };
    }
    case "WATCH_OPTION": {
      const p = params as WatchParams;
      const search = (
        await db.query("SELECT filters,context,created_at FROM gfl_searches WHERE id=$1 AND data_kind=$2", [p.searchId, actor.kind])
      ).rows[0];
      if (!search) throw new ProposalFailure("Không tìm thấy kết quả tra cứu của thẻ này.");
      const stale = watchBlockers(iso(search.created_at));
      if (stale.length) throw new ProposalFailure(stale[0]);
      if ((search.context?.configFingerprint ?? "") !== executors.fingerprint())
        throw new ProposalFailure("Cấu hình hãng tàu đã thay đổi sau lần tra — tra lại trước khi theo dõi.");
      const expired = p.watchPrice && priceBaselineExpired(p.option);
      const request = p.watchPrice && !expired ? watchPriceRequestFromFilters({ ...search.filters, unconfirmedCargoFields: [] }) : null;
      const priceSettings = {
        ...(p.priceThresholdPct !== undefined ? { priceThresholdPct: p.priceThresholdPct } : {}),
        ...(p.priceAlertMode ? { priceAlertMode: p.priceAlertMode } : {}),
      };
      const saved = await saveWatch(db, actor.id, {
        targetKind: "ITINERARY",
        searchId: p.searchId,
        scheduleId: p.scheduleId,
        ...(request ? { request } : {}),
        ...(request && Object.keys(priceSettings).length ? { settings: priceSettings } : {}),
      });
      const settings = resolveWatchSettings((await db.query("SELECT settings FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND user_id=$2", [saved.monitorId, actor.id])).rows[0]?.settings);
      const result: WatchResultSummary = {
        ...saved,
        priceWatched: Boolean(request),
        priceNoticeVi: expired
          ? "Mốc giá đã hết hạn — cần tra lại để theo dõi giá."
          : p.watchPrice && !request
            ? "Chưa theo dõi giá: thông tin hàng của lần tra chưa đủ để lấy mốc giá."
            : undefined,
        ...(request ? { priceThresholdPct: settings.priceThresholdPct, priceAlertMode: settings.priceAlertMode } : {}),
        delivery: await delivery(db, actor),
      };
      return result;
    }
    case "WATCH_EDIT": {
      const p = params as WatchEditParams;
      const priceSettings = {
        ...(p.priceThresholdPct !== undefined ? { priceThresholdPct: p.priceThresholdPct } : {}),
        ...(p.priceAlertMode ? { priceAlertMode: p.priceAlertMode } : {}),
      };
      await patchWatchSubscription(db, p.monitorId, actor.id, {
        state: p.pause === true ? "PAUSED" : p.pause === false ? "ACTIVE" : undefined,
        settings: p.intervalMinutes !== undefined || Object.keys(priceSettings).length ? { ...(p.intervalMinutes !== undefined ? { intervalMinutes: p.intervalMinutes } : {}), ...priceSettings } : undefined,
      });
      const sub = (
        await db.query("SELECT state,settings FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND user_id=$2", [p.monitorId, actor.id])
      ).rows[0];
      if (!sub) throw new ProposalFailure("Không tìm thấy mục theo dõi.");
      const resolved = resolveWatchSettings(sub.settings);
      const result: WatchEditResultSummary = {
        monitorId: p.monitorId,
        state: sub.state,
        intervalMinutes: sub.settings?.intervalMinutes,
        ...(p.priceThresholdPct !== undefined || p.priceAlertMode ? { priceThresholdPct: resolved.priceThresholdPct, priceAlertMode: resolved.priceAlertMode } : {}),
      };
      return result;
    }
    case "RFQ_ASSIGN_CUSTOMER": {
      const p = params as RfqAssignCustomerParams;
      if (!p.customerId) throw new ProposalFailure("Chọn khách hàng cho yêu cầu này.");
      const rfq = (await db.query("SELECT * FROM gfl_rfqs WHERE id=$1 AND data_kind=$2", [p.rfqId, actor.kind])).rows[0] as RequestRow | undefined;
      if (!rfq) throw new ProposalFailure("Không tìm thấy yêu cầu.");
      const input: RequestInput = {
        customerId: p.customerId,
        contactId: rfq.contact_id,
        subject: rfq.subject,
        emailBody: rfq.original_text,
        attachmentIds: rfq.attachment_ids || [],
        status: rfq.status,
        extracted: rfq.extracted,
        confirmations: rfq.confirmations,
      };
      // baseVersion (captured when proposed), never rfq.version just re-read above: a version
      // bumped by someone else since this proposal was made must conflict, not be re-based onto.
      const saved = await updateRequest(db, input, actor.id, p.rfqId, p.baseVersion);
      const result: RfqWriteResultSummary = { rfqId: saved.id, companyName: saved.companyName };
      return result;
    }
    case "RFQ_EDIT": {
      const p = params as RfqEditParams;
      const rfq = (await db.query("SELECT * FROM gfl_rfqs WHERE id=$1 AND data_kind=$2", [p.rfqId, actor.kind])).rows[0] as RequestRow | undefined;
      if (!rfq) throw new ProposalFailure("Không tìm thấy yêu cầu.");
      const extracted: ExtractedEmailFields = { ...rfq.extracted, ...p.fields };
      if (p.fields.originLocode) extracted.originRaw = p.fields.originLocode;
      if (p.fields.destinationLocode) extracted.destinationRaw = p.fields.destinationLocode;
      const input: RequestInput = {
        customerId: rfq.customer_id,
        contactId: rfq.contact_id,
        subject: rfq.subject,
        emailBody: rfq.original_text,
        attachmentIds: rfq.attachment_ids || [],
        status: rfq.status,
        extracted,
        confirmations: rfq.confirmations,
      };
      const saved = await updateRequest(db, input, actor.id, p.rfqId, p.baseVersion);
      const result: RfqWriteResultSummary = { rfqId: saved.id, companyName: saved.companyName };
      return result;
    }
    case "ALERT_RESOLVE": {
      const p = params as AlertResolveParams;
      const row = await resolveAlert(db, p.alertId, actor.id, { version: p.baseVersion, state: p.state, note: p.note });
      const result: AlertResolveResultSummary = { alertId: row.id, state: row.state };
      return result;
    }
    case "CUSTOMER_CREATE": {
      const p = params as CustomerCreateParams;
      const row = await createCustomer(db, { name: p.name, notes: p.notes || "" }, actor.id);
      const result: CustomerResultSummary = { customerId: row.id, name: row.name };
      return result;
    }
    case "CUSTOMER_EDIT": {
      const p = params as CustomerEditParams;
      const current = (await db.query("SELECT name,notes FROM gfl_customers WHERE id=$1 AND data_kind=$2", [p.customerId, actor.kind])).rows[0];
      if (!current) throw new ProposalFailure("Không tìm thấy khách hàng.");
      const row = await updateCustomer(db, { name: p.name ?? current.name, notes: p.notes ?? current.notes }, actor.id, p.customerId, p.baseVersion);
      const result: CustomerResultSummary = { customerId: row.id, name: row.name };
      return result;
    }
    case "CONTACT_CREATE": {
      const p = params as ContactCreateParams;
      const row = await createContact(db, { name: p.name, email: p.email || "" }, actor.id, p.customerId);
      const result: ContactResultSummary = { contactId: row.id, name: row.name };
      return result;
    }
    case "RECORD_VISIBILITY": {
      const p = params as RecordVisibilityParams;
      const saved = await changeRecordVisibility(db, actor.id, actor.kind, p.entityType, [p.entityId], p.hidden);
      const result: RecordVisibilityResultSummary = { entityType: p.entityType, entityId: p.entityId, hidden: saved.hidden };
      return result;
    }
    case "RFQ_REVIEW_CONFIRM": {
      const p = params as RfqReviewConfirmParams;
      const rfq = (await db.query("SELECT * FROM gfl_rfqs WHERE id=$1 AND data_kind=$2", [p.rfqId, actor.kind])).rows[0] as RequestRow | undefined;
      if (!rfq) throw new ProposalFailure("Không tìm thấy yêu cầu.");
      const confirmations = reviewedConfirmationsFor(rfq.extracted, rfq.confirmations);
      const input: RequestInput = {
        customerId: rfq.customer_id,
        contactId: rfq.contact_id,
        subject: rfq.subject,
        emailBody: rfq.original_text,
        attachmentIds: rfq.attachment_ids || [],
        status: "SAVED",
        extracted: rfq.extracted,
        confirmations,
      };
      const saved = await updateRequest(db, input, actor.id, p.rfqId, p.baseVersion, true);
      const result: RfqReviewResultSummary = { rfqId: saved.id, companyName: saved.companyName };
      return result;
    }
    case "QUOTE_CUSTOMER": {
      const p = params as QuoteCustomerParams;
      const blockers = quoteCustomerBlockers(p);
      if (blockers.length) throw new ProposalFailure(blockers[0]);
      const search = (await db.query("SELECT created_at FROM gfl_searches WHERE id=$1 AND data_kind=$2", [p.searchId, actor.kind])).rows[0];
      if (!search) throw new ProposalFailure("Không tìm thấy kết quả tra cứu của thẻ này.");
      const stale = watchBlockers(iso(search.created_at));
      if (stale.length) throw new ProposalFailure(stale[0]);
      const created = await createQuote(db, { searchId: p.searchId, scheduleId: p.scheduleId, customerId: p.customerId! }, actor.id);
      let revision = created.revision;
      if (p.markup && p.markup !== "0") revision = await updateQuoteDraft(db, created.id, { version: revision.version, markup: p.markup, notes: "" }, actor.id);
      const issued = await issueQuote(db, created.id, actor.id, revision.id, revision.version, executors.fingerprint, "ISSUED_BY_AI");
      const result: QuoteResultSummary = {
        quoteId: created.id,
        sellUnit: issued.calculation.sellUnit,
        total: issued.calculation.total,
        currency: issued.calculation.currency,
      };
      return result;
    }
    case "SHIPMENT_CREATE": {
      const p = params as ShipmentCreateParams;
      const blockers = shipmentCreateBlockers(p);
      if (blockers.length) throw new ProposalFailure(blockers[0]);
      const createInput = shipmentCreateInput.parse({
        customerId: p.customerId,
        reference: p.reference,
        bookingReference: "",
        quoteRevisionId: null,
        polCode: p.polCode,
        podCode: p.podCode,
        cargo: p.cargo || "",
        expectedEquipmentCount: p.expectedEquipmentCount ?? null,
      });
      const created = await createShipment(db, createInput, actor.id, null, true);
      await executors.rederiveAttention(db, created.id, created.data_kind, executors.trackingMode());
      const result: ShipmentResultSummary = { shipmentId: created.id, reference: created.reference };
      return result;
    }
    case "SHIPMENT_UPDATE": {
      const p = params as ShipmentUpdateParams;
      const blockers = shipmentUpdateBlockers(p);
      if (blockers.length) throw new ProposalFailure(blockers[0]);
      const current = (await db.query("SELECT * FROM gfl_shipments WHERE id=$1 AND data_kind=$2", [p.shipmentId, actor.kind])).rows[0];
      if (!current) throw new ProposalFailure("Không tìm thấy lô hàng.");
      // baseVersion (captured when proposed), never current.version just re-read above: a version
      // bumped by someone else since this proposal was made must conflict, not be re-based onto —
      // the exact scenario that would otherwise let a stale status silently regress a shipment
      // staff have since moved further along (e.g. DELIVERED back to ARRIVED is not "terminal").
      const editInput = shipmentUpdateInput.parse({
        version: p.baseVersion,
        reference: current.reference,
        cargo: p.cargo ?? current.cargo,
        expectedEquipmentCount: p.expectedEquipmentCount !== undefined ? p.expectedEquipmentCount : current.expected_equipment_count ?? undefined,
        status: p.status || current.status,
        note: p.note,
        reopen: false,
      });
      const row = await updateShipment(db, p.shipmentId, editInput, actor.id, executors.trackingMode, executors.rederiveAttention);
      const result: ShipmentUpdateResultSummary = { shipmentId: row.id, status: row.status };
      return result;
    }
    default:
      throw new ProposalFailure("Loại đề xuất này chưa hỗ trợ xác nhận.");
  }
}

export function aiProposalsRouter(pool: Pool, executors: ProposalExecutors) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  const route =
    (fn: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler =>
    (req, res, next) => {
      void fn(req, res).catch(next);
    };
  const actorOf = (res: express.Response): Actor => ({ id: res.locals.staff.id, kind: dataKind() });
  const load = async (db: Pool | PoolClient, id: string, actor: Actor, lock = false) => {
    await sweep(db, "id=$1", [id]);
    const row = (
      await db.query(`SELECT * FROM gfl_ai_proposals WHERE id=$1 AND user_id=$2 AND data_kind=$3 ${lock ? "FOR UPDATE" : ""}`, [
        id,
        actor.id,
        actor.kind,
      ])
    ).rows[0];
    if (!row) throw new ApiError(404, "Không tìm thấy đề xuất.");
    return row;
  };
  /** A proposal that can still change: PROPOSED, not expired, at the caller's revision. */
  const assertOpen = async (db: Pool | PoolClient, row: any, revision: number) => {
    if (row.status === "PROPOSED" && new Date(row.expires_at).getTime() <= Date.now()) {
      await db.query("UPDATE gfl_ai_proposals SET status='EXPIRED',updated_at=now() WHERE id=$1 AND status='PROPOSED'", [row.id]);
      throw new ApiError(409, "Đề xuất đã hết hạn — hỏi lại GFL AI để tạo đề xuất mới.", "PROPOSAL_EXPIRED");
    }
    if (row.status !== "PROPOSED") return false;
    if (row.revision !== revision)
      throw new ApiError(409, "Đề xuất vừa được sửa ở nơi khác. Đã tải lại bản mới nhất để bạn kiểm tra.", "PROPOSAL_STALE");
    return true;
  };
  const revisionBody = z.object({ revision: z.number().int().positive() }).strict();

  router.get(
    "/:id",
    route(async (req, res) => {
      const actor = actorOf(res);
      const row = await load(pool, z.uuid().parse(req.params.id), actor);
      const [withState] = await attachProposals(pool, actor, [{ id: row.message_id }]);
      res.json((withState as any).proposal);
    }),
  );

  router.patch(
    "/:id",
    route(async (req, res) => {
      const actor = actorOf(res);
      const input = z.object({ revision: z.number().int().positive(), patch: z.record(z.string(), z.unknown()) }).strict().parse(req.body);
      const row = await transaction(pool, async (db) => {
        const row = await load(db, z.uuid().parse(req.params.id), actor, true);
        if (!(await assertOpen(db, row, input.revision))) throw new ApiError(409, "Đề xuất đã được xử lý, không thể sửa.", "PROPOSAL_CLOSED");
        let params: any, evidence: EvidenceMap = row.evidence, changed: string[];
        switch (row.kind) {
          case "SEARCH_OPTIONS": {
            const edit = applySearchEdit(row.params, row.evidence, input.patch);
            const unknown = Object.keys(input.patch).filter((k) => !(SEARCH_FIELDS as readonly string[]).includes(k) && k !== "cargoChecked" && k !== "saveAsRfq" && k !== "searchMode");
            if (unknown.length || ("searchMode" in input.patch && !SEARCH_MODES.some(mode => mode === input.patch.searchMode)) || Object.keys(edit.errors).length)
              throw new ApiError(422, Object.values(edit.errors)[0] || "Trường này không sửa được trong đề xuất.");
            ({ params, evidence, changed } = edit);
            break;
          }
          case "WATCH_ROUTE": {
            if (!["CREATE", "EDIT"].includes(row.params.action)) throw new ApiError(422, "Hành động này không có điều kiện để sửa.");
            const patch = z.strictObject({ criteria: smartRouteInput.optional(), intervalMinutes: routeInterval.optional() }).parse(input.patch);
            params = { ...row.params, ...patch };
            changed = Object.keys(patch);
            break;
          }
          case "WATCH_OPTION": {
            const patch = z
              .object({
                position: z.number().int().positive().optional(),
                watchPrice: z.boolean().optional(),
                priceThresholdPct: z.number().optional(),
                priceAlertMode: z.string().optional(),
              })
              .strict()
              .parse(input.patch);
            params = { ...row.params };
            changed = [];
            if (patch.position !== undefined && patch.position !== params.position) {
              const card = (
                await db.query("SELECT result FROM gfl_ai_proposals WHERE id=$1 AND user_id=$2 AND status='CONFIRMED'", [params.searchProposalId, actor.id])
              ).rows[0]?.result as SearchResultSummary | undefined;
              const pinned = resolveCardPosition(card?.order || [], patch.position);
              if (!pinned.scheduleId || !card) throw new ApiError(422, pinned.error || "Không tìm thấy thẻ kết quả.");
              const option = card.options.find((o) => o.scheduleId === pinned.scheduleId);
              if (!option) throw new ApiError(422, `Chọn một phương án đang hiển thị trên thẻ (1–${card.options.length}).`);
              Object.assign(params, { position: patch.position, scheduleId: pinned.scheduleId, option, watchPrice: Boolean(option.price) });
              changed.push("position");
            }
            if (patch.watchPrice !== undefined && patch.watchPrice !== params.watchPrice) {
              if (patch.watchPrice && !params.option.price) throw new ApiError(422, "Phương án này chưa có giá để theo dõi.");
              params.watchPrice = patch.watchPrice;
              changed.push("watchPrice");
            }
            for (const field of ["priceThresholdPct", "priceAlertMode"] as const) {
              if (patch[field] === undefined) continue;
              const { value, error } = normalizeWatchPriceSetting(field, patch[field]);
              if (error) throw new ApiError(422, error);
              if (value !== params[field]) {
                params[field] = value;
                changed.push(field);
              }
            }
            break;
          }
          case "WATCH_EDIT": {
            const { params: patch, errors } = normalizeWatchEdit(input.patch);
            const unknown = Object.keys(input.patch).filter((k) => !(WATCH_EDIT_FIELDS as readonly string[]).includes(k));
            if (unknown.length || Object.keys(errors).length)
              throw new ApiError(422, Object.values(errors)[0] || "Trường này không sửa được trong đề xuất.");
            params = { ...row.params };
            changed = [];
            for (const field of WATCH_EDIT_FIELDS) {
              if (field in input.patch && patch[field] !== params[field]) {
                params[field] = patch[field];
                changed.push(field);
              }
            }
            break;
          }
          case "RFQ_ASSIGN_CUSTOMER": {
            const patch = z.object({ customerId: z.uuid().nullable() }).strict().parse(input.patch);
            if (patch.customerId) {
              const customer = (await db.query("SELECT 1 FROM gfl_customers WHERE id=$1 AND data_kind=$2", [patch.customerId, actor.kind])).rowCount;
              if (!customer) throw new ApiError(422, "Không tìm thấy khách hàng.");
            }
            params = { ...row.params, customerId: patch.customerId ?? undefined };
            changed = patch.customerId !== (row.params.customerId ?? null) ? ["customerId"] : [];
            break;
          }
          case "RFQ_EDIT": {
            const edit = applyRfqEditPatch(row.params.fields, row.evidence, input.patch);
            const unknown = Object.keys(input.patch).filter((k) => !(RFQ_EDIT_FIELDS as readonly string[]).includes(k) && k !== "fieldsChecked");
            const checked = input.patch.fieldsChecked;
            if (unknown.length || ("fieldsChecked" in input.patch && typeof checked !== "boolean") || Object.keys(edit.errors).length)
              throw new ApiError(422, Object.values(edit.errors)[0] || "Trường này không sửa được trong đề xuất.");
            const fieldsChecked = checked ?? (edit.changed.length ? false : row.params.fieldsChecked);
            params = { ...row.params, fields: edit.fields, fieldsChecked };
            evidence = edit.evidence;
            changed = edit.changed;
            if (Boolean(fieldsChecked) !== Boolean(row.params.fieldsChecked)) changed.push("fieldsChecked");
            break;
          }
          case "ALERT_RESOLVE": {
            const patch = z.object({ state: z.enum(["REVIEWED", "RESOLVED"]).optional(), note: z.string().trim().min(1).max(2000).optional() }).strict().parse(input.patch);
            params = { ...row.params };
            changed = [];
            if (patch.state !== undefined && patch.state !== params.state) {
              params.state = patch.state;
              changed.push("state");
            }
            if (patch.note !== undefined && patch.note !== params.note) {
              params.note = patch.note;
              changed.push("note");
            }
            break;
          }
          case "CUSTOMER_CREATE":
          case "CUSTOMER_EDIT": {
            const patch = z.object({ name: z.string().max(200).optional(), notes: z.string().max(4000).optional() }).strict().parse(input.patch);
            params = { ...row.params };
            changed = [];
            if (patch.name !== undefined) {
              const { value, error } = normalizeCustomerName(patch.name);
              if (error) throw new ApiError(422, error);
              if (value !== params.name) {
                params.name = value;
                changed.push("name");
              }
            }
            if (patch.notes !== undefined && patch.notes !== (params.notes || "")) {
              params.notes = patch.notes;
              changed.push("notes");
            }
            break;
          }
          case "CONTACT_CREATE": {
            const patch = z.object({ name: z.string().max(200).optional(), email: z.string().max(254).optional() }).strict().parse(input.patch);
            params = { ...row.params };
            changed = [];
            if (patch.name !== undefined) {
              const { value, error } = normalizeCustomerName(patch.name);
              if (error || !value) throw new ApiError(422, error || "Cần tên người liên hệ.");
              if (value !== params.name) {
                params.name = value;
                changed.push("name");
              }
            }
            if (patch.email !== undefined) {
              const { value, error } = normalizeContactEmail(patch.email);
              if (error) throw new ApiError(422, error);
              if ((value || "") !== (params.email || "")) {
                params.email = value;
                changed.push("email");
              }
            }
            break;
          }
          case "RECORD_VISIBILITY": {
            const patch = z.object({ hidden: z.boolean() }).strict().parse(input.patch);
            params = { ...row.params };
            changed = patch.hidden !== params.hidden ? ["hidden"] : [];
            params.hidden = patch.hidden;
            break;
          }
          case "QUOTE_CUSTOMER": {
            const patch = z
              .object({ customerId: z.uuid().nullable().optional(), markup: z.string().nullable().optional(), position: z.number().int().positive().optional() })
              .strict()
              .parse(input.patch);
            params = { ...row.params };
            changed = [];
            if (patch.position !== undefined && patch.position !== params.position) {
              const card = (
                await db.query("SELECT result FROM gfl_ai_proposals WHERE id=$1 AND user_id=$2 AND status='CONFIRMED'", [params.searchProposalId, actor.id])
              ).rows[0]?.result as SearchResultSummary | undefined;
              const pinned = resolveCardPosition(card?.order || [], patch.position);
              if (!pinned.scheduleId || !card) throw new ApiError(422, pinned.error || "Không tìm thấy thẻ kết quả.");
              const option = card.options.find((o) => o.scheduleId === pinned.scheduleId);
              if (!option) throw new ApiError(422, `Chọn một phương án đang hiển thị trên thẻ (1–${card.options.length}).`);
              Object.assign(params, { position: patch.position, scheduleId: pinned.scheduleId, option });
              changed.push("position");
            }
            if (patch.customerId !== undefined) {
              if (patch.customerId) {
                const customer = (await db.query("SELECT 1 FROM gfl_customers WHERE id=$1 AND data_kind=$2", [patch.customerId, actor.kind])).rowCount;
                if (!customer) throw new ApiError(422, "Không tìm thấy khách hàng.");
              }
              if ((patch.customerId ?? undefined) !== params.customerId) {
                params.customerId = patch.customerId ?? undefined;
                changed.push("customerId");
              }
            }
            if (patch.markup !== undefined) {
              const { value, error } = normalizeQuoteMarkup(patch.markup);
              if (error) throw new ApiError(422, error);
              if ((value ?? "0") !== (params.markup ?? "0")) {
                params.markup = value;
                changed.push("markup");
              }
            }
            break;
          }
          case "SHIPMENT_CREATE": {
            const patch = z
              .object({
                customerId: z.uuid().nullable().optional(),
                reference: z.string().max(200).optional(),
                polCode: z.string().optional(),
                podCode: z.string().optional(),
                cargo: z.string().max(4000).optional(),
                expectedEquipmentCount: z.number().int().min(1).max(10000).nullable().optional(),
              })
              .strict()
              .parse(input.patch);
            params = { ...row.params };
            changed = [];
            if (patch.customerId !== undefined) {
              if (patch.customerId) {
                const customer = (await db.query("SELECT 1 FROM gfl_customers WHERE id=$1 AND data_kind=$2", [patch.customerId, actor.kind])).rowCount;
                if (!customer) throw new ApiError(422, "Không tìm thấy khách hàng.");
              }
              if ((patch.customerId ?? undefined) !== params.customerId) {
                params.customerId = patch.customerId ?? undefined;
                changed.push("customerId");
              }
            }
            if (patch.reference !== undefined && patch.reference.trim() !== (params.reference || "")) {
              params.reference = patch.reference.trim();
              changed.push("reference");
            }
            for (const field of ["polCode", "podCode"] as const) {
              if (patch[field] === undefined) continue;
              const { value, error } = normalizeSearchField(field, patch[field]);
              if (error) throw new ApiError(422, error);
              if (value !== params[field]) {
                params[field] = value as string | undefined;
                changed.push(field);
              }
            }
            if (patch.cargo !== undefined && patch.cargo !== (params.cargo || "")) {
              params.cargo = patch.cargo;
              changed.push("cargo");
            }
            if (patch.expectedEquipmentCount !== undefined && patch.expectedEquipmentCount !== (params.expectedEquipmentCount ?? null)) {
              params.expectedEquipmentCount = patch.expectedEquipmentCount ?? undefined;
              changed.push("expectedEquipmentCount");
            }
            break;
          }
          case "SHIPMENT_UPDATE": {
            const patch = z
              .object({
                cargo: z.string().max(4000).optional(),
                expectedEquipmentCount: z.number().int().min(1).max(10000).nullable().optional(),
                status: z.enum(shippingStatuses).optional(),
                note: z.string().trim().min(1).max(2000).optional(),
              })
              .strict()
              .parse(input.patch);
            params = { ...row.params };
            changed = [];
            if (patch.cargo !== undefined && patch.cargo !== (params.cargo || "")) {
              params.cargo = patch.cargo;
              changed.push("cargo");
            }
            if (patch.expectedEquipmentCount !== undefined && patch.expectedEquipmentCount !== (params.expectedEquipmentCount ?? null)) {
              params.expectedEquipmentCount = patch.expectedEquipmentCount ?? undefined;
              changed.push("expectedEquipmentCount");
            }
            if (patch.status !== undefined && patch.status !== params.status) {
              params.status = patch.status;
              changed.push("status");
            }
            if (patch.note !== undefined && patch.note !== params.note) {
              params.note = patch.note;
              changed.push("note");
            }
            break;
          }
          default:
            throw new ApiError(422, "Đề xuất này không sửa được.");
        }
        if (!changed.length) return row;
        return (
          await db.query(
            `UPDATE gfl_ai_proposals SET params=$2,evidence=$3,revision=revision+1,updated_at=now(),
             history=history||jsonb_build_array(jsonb_build_object('revision',revision,'params',params,'evidence',evidence,'changed',$4::jsonb,'at',now(),'by',$5::text))
             WHERE id=$1 RETURNING *`,
            [row.id, params, evidence, JSON.stringify(changed), actor.id],
          )
        ).rows[0];
      });
      res.json(dto(row));
    }),
  );

  router.post(
    "/:id/dismiss",
    route(async (req, res) => {
      const actor = actorOf(res);
      const input = revisionBody.parse(req.body);
      const row = await transaction(pool, async (db) => {
        const row = await load(db, z.uuid().parse(req.params.id), actor, true);
        if (!(await assertOpen(db, row, input.revision))) return row;
        return (await db.query("UPDATE gfl_ai_proposals SET status='DISMISSED',updated_at=now() WHERE id=$1 RETURNING *", [row.id])).rows[0];
      });
      res.json(dto(row));
    }),
  );

  router.post(
    "/:id/confirm",
    route(async (req, res) => {
      const actor = actorOf(res);
      const id = z.uuid().parse(req.params.id);
      const { revision } = revisionBody.parse(req.body);
      const current = await load(pool, id, actor);
      if (!(await assertOpen(pool, current, revision))) {
        res.json(dto(current)); // duplicate confirm: report the one execution
        return;
      }
      const blockers = dto(current).blockers;
      if (blockers.length) throw new ApiError(422, blockers[0], "PROPOSAL_BLOCKED");
      const claim = (db: Pool | PoolClient) =>
        db.query(
          `UPDATE gfl_ai_proposals SET status='EXECUTING',lease_until=now()+$5*interval '1 millisecond',updated_at=now()
           WHERE id=$1 AND user_id=$2 AND data_kind=$3 AND status='PROPOSED' AND revision=$4 AND expires_at>now() RETURNING *`,
          [id, actor.id, actor.kind, revision, EXECUTING_LEASE_MS],
        );
      const finish = (db: Pool | PoolClient, status: string, result: unknown, error: string | null) =>
        db.query(
          `UPDATE gfl_ai_proposals SET status=$2,result=$3,error=$4,lease_until=NULL,updated_at=now() WHERE id=$1 AND status='EXECUTING' RETURNING *`,
          [id, status, result, error],
        );

      if (current.kind !== "SEARCH_OPTIONS" && current.kind !== "TRACKING_REFRESH") {
        const row = await transaction(pool, async (db) => {
          const claimed = (await claim(db)).rows[0];
          if (!claimed) return null;
          await db.query("SAVEPOINT ai_write");
          try {
            const result = await runDbOnlyKind(db, claimed.kind, claimed.params, actor, executors);
            return (await finish(db, "CONFIRMED", result, null)).rows[0];
          } catch (error) {
            if (!(error instanceof ProposalFailure || error instanceof ApiError || error instanceof z.ZodError)) throw error;
            await db.query("ROLLBACK TO SAVEPOINT ai_write");
            const message = error instanceof z.ZodError ? "Dữ liệu không hợp lệ." : error.message;
            return (await finish(db, "FAILED", null, message)).rows[0];
          }
        });
        res.json(dto(row ?? (await load(pool, id, actor))));
        return;
      }

      // SEARCH_OPTIONS / TRACKING_REFRESH — the claim commits first; the carrier call never holds a DB lock.
      const claimed = (await claim(pool)).rows[0];
      if (!claimed) {
        res.json(dto(await load(pool, id, actor)));
        return;
      }
      let row: any;
      if (current.kind === "TRACKING_REFRESH") {
        const p = claimed.params as TrackingRefreshParams;
        try {
          if (claimed.params.discoveredTarget && !(await visibleDiscoveryRecord(pool, actor, claimed.params.discoveredTarget)))
            throw new ApiError(404, "Hồ sơ đã tìm thấy không còn hiển thị.");
          const data = await executors.refreshTracking(p.shipmentId, actor.id);
          const result: TrackingRefreshResultSummary = {
            shipmentId: p.shipmentId,
            outcome: data.refresh.outcome,
            messageVi: data.refresh.message || undefined,
          };
          row = (await finish(pool, "CONFIRMED", result, null)).rows[0];
        } catch (error) {
          const known = error instanceof ApiError || error instanceof z.ZodError;
          row = (
            await finish(pool, known ? "FAILED" : "UNCERTAIN", null, error instanceof ApiError ? error.message : known ? "Dữ liệu không hợp lệ." : UNCERTAIN_VI)
          ).rows[0];
        }
        res.json(dto(row ?? (await load(pool, id, actor))));
        return;
      }
      try {
        const filters = searchFiltersFor(executors.baseFilters(), claimed.params as SearchParams);
        const searched = await executors.search(
          { filters, livePolicy: "CACHE_FIRST" },
          actor.id,
          claimed.params.searchMode === "SCHEDULES_ONLY",
        );
        const stored = (
          await pool.query("SELECT filters,schedules,offers,created_at FROM gfl_searches WHERE id=$1 AND data_kind=$2", [searched.provenanceId, actor.kind])
        ).rows[0];
        if (!stored) throw new ApiError(503, "Không lưu được kết quả tra cứu.");
        const card = summarizeSearch({ schedules: stored.schedules, offers: stored.offers, filters: stored.filters });
        const failedCarrier = [...(searched.scheduleDiagnostics || []), ...(searched.rateDiagnostics || [])].find((d) => d?.messageVi);
        if (!card.total && searched.hasPartialFailure) {
          row = (await finish(pool, "FAILED", null, failedCarrier?.messageVi || "Hãng tàu chưa trả kết quả cho lần tra này.")).rows[0];
        } else {
          const result: SearchResultSummary = {
            searchId: searched.provenanceId,
            searchedAt: iso(stored.created_at),
            ...card,
            filters: stored.filters,
            dataSourceMode: searched.dataSourceMode,
            noticeVi: !card.total
              ? "Không có phương án phù hợp với điều kiện này."
              : searched.hasPartialFailure
                ? `Một phần dữ liệu hãng chưa trả về${failedCarrier?.messageVi ? `: ${failedCarrier.messageVi}` : "."}`
                : undefined,
          };
          row = await transaction(pool, async (db) => {
            if ((claimed.params as SearchParams).saveAsRfq) Object.assign(result, await saveRequest(db, claimed, actor));
            return (await finish(db, "CONFIRMED", result, null)).rows[0];
          });
        }
      } catch (error) {
        const known = error instanceof ApiError || error instanceof z.ZodError;
        row = (
          await finish(
            pool,
            known ? "FAILED" : "UNCERTAIN",
            null,
            error instanceof ApiError ? error.message : known ? "Điều kiện tra cứu không hợp lệ." : UNCERTAIN_VI,
          )
        ).rows[0];
      }
      res.json(dto(row ?? (await load(pool, id, actor))));
    }),
  );
  return router;
}
