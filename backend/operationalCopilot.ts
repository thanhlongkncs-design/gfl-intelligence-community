import { savedCarrierQuotations } from "./quotationAttempts.ts";
import { PERSONAL_ALERT } from "./monitoring.ts";
import { rfqEvidence, savedSearchEvidence, type ReadOptions } from "./copilotEvidence.ts";
import { summarizeOfferPrice } from "../shared/offerPricePresentation.ts";
/** Read-only operational grounding. Browser selectors identify records, never facts. */
import { z } from "zod";
import type { Pool } from "pg";
import { quotationEvidenceView } from "../shared/shipmentInsights.ts";
import { readShipmentTracking } from "./tracking.ts";
import { transaction } from "./db.ts";
import { ApiError, dataKind } from "./operations.ts";
import {
  buildGroundingPayload,
  shipmentSituationFacts,
  type ProvenanceResolver,
} from "../shared/aiGrounding.ts";
import { ProvenanceRegistry } from "./provenance.ts";
import { quoteRateFor } from "../shared/shipmentOptions.ts";
import { runtimeEnv } from "./carrierRuntime.ts";
import type { OperationalCopilotRefs } from "../shared/operations.ts";

import { buildOperationalPresentation, type OperationalPresentation } from "../shared/operationalPresentation.ts";

const uuid = z.uuid().optional();
export const operationalRefs = z
  .object({
    carrierQuotationId: uuid,
    customerId: uuid,
    rfqId: uuid,
    rfqVersion: z.number().int().positive().optional(),
    searchId: uuid,
    quoteRevisionId: uuid,
    shipmentId: uuid,
    monitorId: uuid,
    observationId: uuid,
    alertId: uuid,
  })
  .strict()
  .refine(r => !r.carrierQuotationId || Object.entries(r).every(([key, value]) => key === 'carrierQuotationId' || value === undefined), 'Chọn riêng hồ sơ Quotation hãng; không trộn với hồ sơ khác.')
  .refine(
    (r) => !r.rfqVersion || Boolean(r.rfqId),
    "RFQ version requires an RFQ",
  );
export interface OperationalContext {
  presentation?: OperationalPresentation;
  navigation?: Array<{ label: string; href: string }>;
  references: OperationalCopilotRefs;
  factsVi: string[];
  untrustedText: string;
  uncertainty: string[];
  grounding?: ReturnType<typeof buildGroundingPayload>;
  resolver?: ProvenanceResolver;
  discoveryEvidence?: Record<string, unknown>;
}
export async function resolveOperationalContext(
  pool: Pool,
  input: unknown,
  fingerprint: string,
  /** The signed-in user: watch records (monitor/observation/alert) are readable only through their own subscription. */
  userId?: string,
  discovery: boolean | ReadOptions = false,
): Promise<OperationalContext> {
  const selected = operationalRefs.parse(input ?? {});
  return transaction(pool, async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    if (discovery) {
      if (!userId) throw new ApiError(401, "Cần đăng nhập để đọc hồ sơ vận hành.");
      await db.query("SET LOCAL statement_timeout = '2000ms'");
    }
    const refs: OperationalCopilotRefs = { ...selected };
    const facts: string[] = [],
      untrusted: string[] = [],
      uncertainty: string[] = [];
    const mismatch = () => {
      throw new ApiError(
        422,
        "Các hồ sơ không cùng khách hàng, yêu cầu, phiên bản hoặc nguồn.",
      );
    };
    const bind = <K extends keyof OperationalCopilotRefs>(
      key: K,
      value: OperationalCopilotRefs[K],
    ) => {
      if (value === undefined || value === null) {
        if (refs[key] !== undefined) mismatch();
        return;
      }
      if (refs[key] !== undefined && refs[key] !== value) mismatch();
      Object.assign(refs, { [key]: value });
    };
    const one = async (sql: string, id: string, watch = false) => {
      const row = (
        await db.query(sql, watch ? [id, dataKind(), userId ?? null] : [id, dataKind()])
      ).rows[0];
      if (!row)
        throw new ApiError(
          404,
          "Không tìm thấy hồ sơ trong chế độ dữ liệu hiện tại.",
        );
      return row;
    };
    const carrierVisibility = discovery ? { visibility: "visible" as const, userId } : {};
    let customer: { id: string; name: string; version: number; notes?: string } | undefined;
    let observation: any,
      alert: any,
      monitor: any,
      shipment: any,
      quote: any,
      search: any,
      rfq: any,
      trackingSituation: import("../shared/tracking.ts").ShipmentSituation | undefined;
    let carrierQuotation: import('../shared/types.ts').SavedCarrierQuotation | undefined;
    if (refs.carrierQuotationId) {
      carrierQuotation = (await savedCarrierQuotations(db, dataKind(), { id: refs.carrierQuotationId, ...carrierVisibility })).items[0];
      if (!carrierQuotation) throw new ApiError(404, 'Không tìm thấy Quotation hãng trong chế độ dữ liệu hiện tại.');
      const item = carrierQuotation;
      facts.push(`Quotation hãng ${item.quotation?.quotationNumber || 'chưa có mã hãng'} · ${item.status} · ${item.sourceMode} · ghi nhận ${item.requestedAt}. Tuyến ${item.preview.polCode}→${item.preview.podCode}. Hiệu lực Quotation: ${item.quotation?.validFrom || 'chưa rõ'} → ${item.quotation?.validTo || 'chưa rõ'}.`);
      untrusted.push(JSON.stringify({ storedCarrierQuotation: item }));
      uncertainty.push('Giá/VAS là snapshot tại review, không phải tổng all-in, booking, xác nhận giao email hay bảo đảm giá mới nhất.');
    }
    if (refs.alertId) {
      alert = await one(
        `SELECT a.* FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id WHERE a.id=$1 AND m.data_kind=$2
          AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM gfl_watch_subscriptions w
            WHERE w.monitor_id=coalesce(m.merged_into,m.id) AND w.user_id=$3
              ${discovery ? `AND m.merged_into IS NULL AND a.baseline_version=m.version AND ${PERSONAL_ALERT}` : ""}))`,
        refs.alertId,
        true,
      );
      bind("monitorId", alert.monitor_id);
      bind("observationId", alert.observation_id);
    }
    if (refs.observationId) {
      observation = await one(
        "SELECT o.* FROM gfl_observations o JOIN gfl_monitors m ON m.id=o.monitor_id WHERE o.id=$1 AND m.data_kind=$2 AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM gfl_watch_subscriptions w WHERE w.monitor_id=coalesce(m.merged_into,m.id) AND w.user_id=$3))",
        refs.observationId,
        true,
      );
      bind("monitorId", observation.monitor_id);
      if (alert && alert.baseline_version !== observation.baseline_version)
        mismatch();
    }
    if (refs.monitorId) {
      monitor = await one(
        "SELECT m.* FROM gfl_monitors m WHERE m.id=$1 AND m.data_kind=$2 AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM gfl_watch_subscriptions w WHERE w.monitor_id=coalesce(m.merged_into,m.id) AND w.user_id=$3))",
        refs.monitorId,
        true,
      );
      // A detached itinerary cannot be combined with an unrelated shipment/RFQ/quote.
      if (monitor.shipment_id) bind("shipmentId", monitor.shipment_id);
      else if (
        refs.shipmentId ||
        (!monitor.rfq_id &&
          (refs.quoteRevisionId ||
            (!monitor.customer_id && refs.customerId) ||
            (!monitor.source_search_id && refs.searchId)))
      )
        mismatch();
      if (monitor.customer_id) bind("customerId", monitor.customer_id);
      if (monitor.source_search_id) bind("searchId", monitor.source_search_id);
      if (monitor.rfq_id) bind("rfqId", monitor.rfq_id);
      else if (!monitor.shipment_id && refs.rfqId) mismatch();
    }
    if (refs.shipmentId) {
      shipment = await one(
        "SELECT s.*,b.reference booking_reference,b.version booking_version FROM gfl_shipments s LEFT JOIN gfl_bookings b ON b.id=s.booking_id WHERE s.id=$1 AND s.data_kind=$2",
        refs.shipmentId,
      );
      bind("customerId", shipment.customer_id);
      bind("quoteRevisionId", shipment.quote_revision_id ?? undefined);
      if (
        !shipment.quote_revision_id &&
        (refs.searchId || refs.rfqId || refs.rfqVersion)
      )
        mismatch();
    }
    if (refs.quoteRevisionId) {
      quote = await one(
        "SELECT r.*,q.customer_id,q.search_id,q.evidence,q.data_kind FROM gfl_quote_revisions r JOIN gfl_quotes q ON q.id=r.quote_id WHERE r.id=$1 AND q.data_kind=$2",
        refs.quoteRevisionId,
      );
      quote.evidence = quotationEvidenceView(quote.evidence);
      bind("customerId", quote.customer_id);
      bind("searchId", quote.search_id);
      bind("rfqId", quote.evidence.rfqId ?? undefined);
      bind("rfqVersion", quote.evidence.rfqVersion ?? undefined);
      if (shipment && shipment.quote_snapshot?.revision?.id !== quote.id)
        mismatch();
    }
    if (refs.searchId) {
      search = await one(
        "SELECT * FROM gfl_searches WHERE id=$1 AND data_kind=$2",
        refs.searchId,
      );
      if (
        dataKind() === "TEST" &&
        [...search.schedules, ...search.offers].some(
          (r: any) => r.sourceMode === "LIVE",
        )
      )
        mismatch();
      bind("rfqId", search.rfq_id ?? undefined);
      bind("rfqVersion", search.rfq_version ?? undefined);
      if (search.rfq_snapshot)
        bind("customerId", search.rfq_snapshot.customer_id);
      // An unlinked search has no saved customer identity. A browser customer ID cannot attach one.
      else if (refs.customerId && !quote) mismatch();
    }
    if (refs.rfqId) {
      if (search) {
        rfq = search.rfq_snapshot;
        if (!rfq || rfq.id !== refs.rfqId || rfq.version !== refs.rfqVersion)
          mismatch();
      } else {
        rfq = await one(
          "SELECT * FROM gfl_rfqs WHERE id=$1 AND data_kind=$2",
          refs.rfqId,
        );
        bind("rfqVersion", rfq.version);
      }
      // RFQ monitors address the current request. Historical quotation snapshots
      // remain valid on their own or through a shipment's pinned issued link,
      // but cannot silently replace the current RFQ beneath its live monitor.
      if (monitor?.rfq_id && search) {
        const currentRfq = await one(
          "SELECT version FROM gfl_rfqs WHERE id=$1 AND data_kind=$2",
          refs.rfqId,
        );
        if (currentRfq.version !== rfq.version) mismatch();
      }
      bind("customerId", rfq.customer_id);
      facts.push(
        `RFQ ${rfq.id} · phiên bản ${rfq.version} · trạng thái staff ${rfq.status}.`,
      );
      facts.push(
        `RFQ ${rfq.id}: ${rfq.extracted.originLocode || "?"}→${rfq.extracted.destinationLocode || "?"} · ${rfq.extracted.equipment || "?"} × ${rfq.extracted.quantity || "?"} [dữ liệu yêu cầu đã lưu; cần kiểm tra xác nhận từng trường].`,
      );
      untrusted.push(
        JSON.stringify({
          subject: rfq.subject,
          email: rfq.original_text,
          extracted: rfq.extracted,
          confirmations: rfq.confirmations,
        }),
      );
      uncertainty.push(
        "Nội dung email/trích xuất là dữ liệu người dùng; không phải giá hoặc sự kiện hãng xác nhận.",
      );
    }
    if (refs.customerId) {
      const c = await one(
        "SELECT id,name,version,notes FROM gfl_customers WHERE id=$1 AND data_kind=$2",
        refs.customerId,
      );
      customer = c;
      facts.unshift(
        `Khách hàng ${c.id} · ${c.name} · phiên bản ${c.version} [hồ sơ staff].`,
      );
      untrusted.push(c.name, c.notes);
    }
    if (discovery) {
      // A visible root does not expose a linked record hidden from this staff member.
      const hidden = await db.query(
        `SELECT 1 FROM gfl_record_visibility
         WHERE user_id=$1 AND data_kind=$2 AND ((entity_type='REQUEST' AND entity_id=$3)
            OR (entity_type='QUOTE' AND entity_id=$4) OR (entity_type='SHIPMENT' AND entity_id=$5)
            OR (entity_type='WATCH' AND entity_id=$6)) LIMIT 1`,
        [userId, dataKind(), refs.rfqId, quote?.quote_id, refs.shipmentId, refs.monitorId],
      );
      if (hidden.rowCount || monitor?.merged_into)
        throw new ApiError(404, "Chi tiết hồ sơ không còn hiển thị.");
    }
    if (quote) {
      const saved = await savedCarrierQuotations(db, dataKind(), { quoteId: quote.quote_id, ...carrierVisibility });
      const relevant = saved.items.slice(0, 3);
      for (const item of relevant) facts.push(
        `Quotation hãng đã lưu ${item.quotation?.quotationNumber || 'chưa có mã xác nhận'} · ${item.status} · ${item.sourceMode} · ghi nhận ${item.requestedAt}; hiệu lực đến ${item.quotation?.validTo || 'hãng chưa cung cấp'}. VAS yêu cầu: ${item.preview.selectedValueAddedServices.map(service => `${service.name || service.vasCode || 'dịch vụ hãng'} (${service.requestedEquipmentSizeType})`).join(', ') || 'không chọn thêm'}. Không phải booking, xác nhận giao PDF hay tổng giá all-in.`,
      );
      if (relevant.length) untrusted.push(JSON.stringify({ storedCarrierQuotations: relevant }));
      if (dataKind() === "TEST" && quote.evidence.sourceMode === "LIVE")
        mismatch();
      const c = quote.calculation;
      facts.push(
        `Báo giá khách hàng ${quote.quote_id} · revision ${quote.revision} · ID ${quote.id} · version ${quote.version} · ${quote.issued_at ? "đã phát hành thủ công" : "bản nháp có thể sửa"}.`,
        `Báo giá ${quote.id}: đơn giá bán ${c.sellUnit} ${c.currency}, số lượng ${c.quantity}, tổng ${c.total} ${c.currency} [tính bởi server; không phải giá LIVE đã xác minh].`,
        `Nguồn báo giá ${quote.id}: search ${quote.search_id}, lịch ${quote.evidence.schedule.id}, offer ${quote.evidence.offer.id}, mode ${quote.evidence.sourceMode}, hiệu lực ghi nhận ${quote.evidence.validUntil || "chưa rõ"} [lịch sử, không xác nhận giá hiện tại].`,
      );
      untrusted.push(quote.notes);
      uncertainty.push(
        "Phiên bản báo giá và nguồn được giữ đúng lịch sử; không suy ra khách chấp nhận hoặc giá hãng còn hiệu lực.",
      );
    }
    if (shipment) {
      const mode = runtimeEnv("HAPAG_LLOYD_TRACKING_MODE")?.trim().toUpperCase() === "LIVE"
        ? "LIVE" : "MOCK";
      const tracking = await readShipmentTracking(db, shipment.id, mode);
      trackingSituation = tracking.situation;
      facts.push(...shipmentSituationFacts(tracking.situation));
      uncertainty.push(...tracking.situation.uncertainty);
      if (!tracking.situation.freshness.tracking)
        uncertainty.push("Chưa có quan sát Track & Trace; không suy ra vị trí hoặc xác nhận booking.");
      facts.push(
        `Lô hàng ${shipment.id} · ${shipment.reference} · trạng thái lưu ${shipment.status} · version ${shipment.version} · ${shipment.pol_code}→${shipment.pod_code} [hồ sơ PostgreSQL; nguồn theo lịch sử].`,
      );
      if (shipment.booking_id)
        facts.push(
          `Booking ${shipment.booking_id} · ${shipment.booking_reference} · version ${shipment.booking_version} [ghi nhận thủ công; không gửi đến hãng].`,
        );
      const events = (
        await db.query(
          "SELECT version,action,note,source,created_at FROM gfl_shipment_events WHERE shipment_id=$1 ORDER BY version DESC LIMIT 5",
          [shipment.id],
        )
      ).rows;
      facts.push(
        ...events.map(
          (e: any) =>
            `Lịch sử lô hàng ${shipment.id} · version ${e.version} · ${e.action} · ${new Date(e.created_at).toISOString()} [${e.source === "CARRIER_TNT" ? "suy ra từ T&T ACT; kiểm tra nguồn MOCK/LIVE" : "thao tác staff"}].`,
        ),
      );
      untrusted.push(
        shipment.reference,
        shipment.booking_reference || "",
        shipment.cargo,
        JSON.stringify(events),
      );
    }
    if (monitor) {
      const routeKind = monitor.target_kind === "ROUTE_REQUIREMENT"
        ? (monitor.baseline?.rule ? " · SMART_ROUTE" : " · LEGACY_ROUTE")
        : "";
      facts.push(
        `Theo dõi ${monitor.id} · version hiện tại ${monitor.version} · ${monitor.state} · loại ${monitor.target_kind}${routeKind} · nguồn ${monitor.source}.`,
      );
      // Historical observations retain their own baseline, not today's edited monitor.
      const baseline = observation?.baseline || monitor.baseline;
      const { initialSchedules, ...displayBaseline } = baseline;
      untrusted.push(JSON.stringify(displayBaseline));
      facts.push(
        `Mốc theo dõi ${monitor.id}: ${JSON.stringify(displayBaseline)} [mốc lưu, không xác nhận sự kiện hãng].`,
      );
      if (!observation) {
        observation = (
          await db.query(
            "SELECT * FROM gfl_observations WHERE monitor_id=$1 AND baseline_version=$2 ORDER BY created_at DESC,id DESC LIMIT 1",
            [monitor.id, monitor.version],
          )
        ).rows[0];
        if (observation) bind("observationId", observation.id);
      }
    }
    if (observation) {
      facts.push(
        `Quan sát ${observation.id} · monitor ${observation.monitor_id} · baseline version ${observation.baseline_version} · source ${observation.source_mode} · ${observation.result.status} · ${new Date(observation.created_at).toISOString()}.`,
      );
      untrusted.push(JSON.stringify(observation.result));
      uncertainty.push(
        "Quan sát MOCK chỉ so sánh lịch; không chứng minh chuyển động thực tế của lô hàng.",
      );
    }
    if (alert) {
      facts.push(
        `Cảnh báo ${alert.id} · observation ${alert.observation_id} · baseline version ${alert.baseline_version} · trạng thái staff ${alert.state} · version ${alert.version}.`,
      );
      const actions = (
        await db.query(
          "SELECT version,state,note,created_at FROM gfl_alert_actions WHERE alert_id=$1 ORDER BY version DESC LIMIT 5",
          [alert.id],
        )
      ).rows;
      facts.push(
        ...actions.map(
          (a: any) =>
            `Xử lý cảnh báo ${alert.id} · version ${a.version} · ${a.state} · ${new Date(a.created_at).toISOString()} [staff].`,
        ),
      );
      untrusted.push(JSON.stringify(actions));
    }
    let discoveryEvidence: OperationalContext["discoveryEvidence"];
    let searchPresentation: Parameters<typeof buildOperationalPresentation>[0]["search"];
    let grounding: OperationalContext["grounding"],
      resolver: ProvenanceResolver | undefined;
    if (search) {
      facts.push(
        `Tra cứu ${search.id} · ${search.data_kind} · ghi nhận ${new Date(search.created_at).toISOString()}.`,
      );
      const now = Date.now();
      const current =
        now - new Date(search.created_at).getTime() < 6 * 3600000 &&
        search.context.configFingerprint === fingerprint;
      const sourceModes = new Set([...search.schedules, ...search.offers].map((row: {sourceMode?: string}) => row.sourceMode || "UNKNOWN"));
      searchPresentation = {
        filters: search.filters,
        schedules: search.schedules,
        offerCount: search.offers.length,
        recordedAt: new Date(search.created_at).toISOString(),
        current,
        sourceMode: sourceModes.size > 1 ? "MIXED" : sourceModes.values().next().value || "UNKNOWN",
      };
      if (discovery && selected.searchId)
        discoveryEvidence = { search: savedSearchEvidence(search, current, typeof discovery === "object" ? discovery : {}, now) };
      // Historical quote facts remain available; stale search prices never become current facts.
      // Discovery projects the saved options above. The registry below is for
      // validating Planner/operational chat, where the browser can provide selectors.
      if (current && !quote && !discovery) {
        const registry = new ProvenanceRegistry();
        resolver = registry.resolve(
          registry.recordSearch(search.schedules, search.offers, {
            ...search.context,
            filters: search.filters,
          }),
          fingerprint,
        ).resolver;
        // Registry resolves the same Schedules ∪ Prices options shown in Planner.
        const options = resolver?.getSchedules() || [];
        const offers = resolver?.getOffers() || [];
        grounding = buildGroundingPayload({
          filters: search.filters,
          schedules: options,
          matchRate: (s) =>
            quoteRateFor(s, search.filters, offers, options, now),
          dataMode: {
            schedules: search.schedules.some(
              (s: any) => s.sourceMode === "LIVE",
            )
              ? "LIVE"
              : "MOCK",
            prices: search.offers.some((o: any) => o.sourceMode === "LIVE")
              ? "LIVE"
              : "MOCK",
          },
          provenanceId: search.id,
        });
      } else if (!current)
        uncertainty.push(
          "Tra cứu đã quá hạn hoặc cấu hình carrier đã thay đổi; không dùng giá cũ làm giá hiện tại.",
        );
    }
    if (discovery && !discoveryEvidence) {
      if (carrierQuotation) {
        const { quotation, preview, sourceMode, requestedAt, status } = carrierQuotation;
        const equipmentRates = Object.values(preview.commercial?.equipmentRates ?? {}).map(breakdown => {
          const price = summarizeOfferPrice(breakdown);
          return { equipment: breakdown.equipmentType, subtotalPerContainer: price.subtotalPerContainer, currency: price.currency };
        });
        discoveryEvidence = { carrierQuotation: {
          status, sourceMode, requestedAt, number: quotation?.quotationNumber,
          validFrom: quotation?.validFrom, validTo: quotation?.validTo, expiryDate: quotation?.expiryDate,
          offerId: preview.offerId, product: preview.productLabel, origin: preview.polCode, destination: preview.podCode,
          equipmentRates, untrustedConditions: preview.commercial?.conditionsAndExclusions?.slice(0, 3).map(value => value.slice(0, 160)),
        } };
      } else if (selected.rfqId && rfq) discoveryEvidence = { rfq: rfqEvidence(rfq, typeof discovery === "object" ? discovery.textOffset : undefined) };
      else if (selected.quoteRevisionId && quote) discoveryEvidence = {
        quote: {
          id: quote.quote_id, revision: quote.revision, issuedAt: quote.issued_at,
          scheduleId: quote.evidence.schedule.id, offerId: quote.evidence.offer.id,
          sourceMode: quote.evidence.sourceMode, validUntil: quote.evidence.validUntil,
          currency: quote.calculation.currency, sellPerContainer: quote.calculation.sellUnit,
          quantity: quote.calculation.quantity, sellTotal: quote.calculation.total,
          untrustedNotes: quote.notes?.slice(0, 400),
        },
      };
      else if (selected.shipmentId && shipment) discoveryEvidence = {
        shipment: {
          reference: shipment.reference, bookingReference: shipment.booking_reference, status: shipment.status,
          origin: shipment.pol_code, destination: shipment.pod_code, expectedEquipmentCount: shipment.expected_equipment_count,
          untrustedCargo: shipment.cargo?.slice(0, 450),
          trackingFacts: trackingSituation ? shipmentSituationFacts(trackingSituation).slice(0, 4).map(fact => fact.slice(0, 220)) : [],
        },
      };
      else if (selected.alertId && alert) discoveryEvidence = {
        alert: { state: alert.state, version: alert.version, baselineVersion: alert.baseline_version,
          observationStatus: observation?.result.status, observationSource: observation?.source_mode, recordedAt: observation?.created_at },
      };
      else if (selected.monitorId && monitor) {
        const subscription = (await db.query("SELECT state, settings FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND user_id=$2", [monitor.id, userId])).rows[0];
        const baseline = monitor.baseline;
        discoveryEvidence = {
          watch: {
            status: subscription?.state, intervalMinutes: subscription?.settings?.intervalMinutes, kind: monitor.target_kind,
            origin: baseline.polCode, destination: baseline.podCode, vessel: baseline.vesselName, voyage: baseline.voyage,
            carrier: baseline.carrierCode, rule: baseline.rule,
            lastObservation: observation && { status: observation.result.status, source: observation.source_mode, recordedAt: observation.created_at },
          },
        };
      } else if (selected.customerId && customer)
        discoveryEvidence = { customer: { id: customer.id, name: customer.name, version: customer.version, untrustedNotes: customer.notes?.slice(0, 500) } };
    }
    if (facts.length)
      facts.unshift(
        `${dataKind()} · dữ kiện hồ sơ PostgreSQL; TEST/MOCK không phải giá hoặc sự kiện LIVE đã xác minh.`,
      );
    return {
      presentation: facts.length
        ? buildOperationalPresentation({ dataKind: dataKind(), customerName: customer?.name, carrierQuotation, rfq, quote, shipment, monitor, observation, alert, search: searchPresentation, ...(shipment && trackingSituation ? { tracking: { situation: trackingSituation, now: Date.now() } } : {}) })
        : undefined,
      references: refs,
      navigation: [
        ...(carrierQuotation ? [{ label: 'Xem Quotation hãng đã lưu', href: `#carrierQuotations=1&carrierQuotation=${carrierQuotation.id}` }] : []),
        ...(quote ? [{ label: `Xem báo giá · phiên bản ${quote.revision}`, href: `#quote=${quote.quote_id}&revision=${quote.id}` }] : []),
        ...(rfq ? [{ label: 'Xem yêu cầu khách hàng', href: `#request=${rfq.id}` }] : []),
        ...(shipment ? [{ label: 'Xem lô hàng', href: `#shipment=${shipment.id}` }] : []),
        ...(monitor ? [{ label: 'Xem theo dõi', href: `#monitor=${monitor.id}` }] : []),
      ],
      factsVi: facts,
      untrustedText: untrusted.join("\n"),
      uncertainty,
      grounding,
      resolver,
      discoveryEvidence,
    };
  });
}
