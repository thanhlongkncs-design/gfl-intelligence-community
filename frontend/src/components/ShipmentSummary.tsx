import { AlertTriangle } from "lucide-react";
import { getLifecycleStatusMeta } from "@shared/oceanDomain";
import type { ShipmentSituation } from "@shared/tracking";
import { shipmentSituationLineText, summarizeShipmentSituation } from "@shared/trackingPresentation";

export type ShipmentIdentity = {
  reference: string;
  customer_name: string;
  pol_code: string;
  pod_code: string;
  status: Parameters<typeof getLifecycleStatusMeta>[0];
  data_kind: string;
};

/**
 * Keep persisted identity and lifecycle identical in overview, list and detail.
 * Lists show identity, route/customer and the situation; the lifecycle status
 * appears there only when it ends tracking, and the data kind only when it
 * differs from the workspace's. The detail shows both.
 */
export function ShipmentSummary({ shipment, detail = false, situation, trackingUnavailable = false, needsAttention = false, now = Date.now(), dataKind }: {
  shipment: ShipmentIdentity;
  detail?: boolean;
  /** Server T&T situation (GET /shipments/tracking/situations); omitted = not shown. */
  situation?: ShipmentSituation | null;
  /** Summaries could not be loaded: say so instead of implying "no T&T". */
  trackingUnavailable?: boolean;
  /** Stored attention flag from the index (alert, uncertain refresh or evidence-derived exception); shown when the situation carries no exception line. */
  needsAttention?: boolean;
  now?: number;
  /** The workspace's data kind; a record of another kind is labelled in lists. */
  dataKind?: string;
}) {
  const Title = detail ? "h2" : "span";
  const status = getLifecycleStatusMeta(shipment.status);
  return (
    <>
      <Title className={`block font-semibold break-words ${detail ? "text-base" : "text-sm"}`}>{shipment.reference}</Title>
      <span className="block truncate text-xs text-slate-600" title={`${shipment.pol_code} → ${shipment.pod_code} · ${shipment.customer_name}`}>
        <span className="font-medium text-slate-700">
          {shipment.pol_code} → {shipment.pod_code}
        </span>{" "}
        · {shipment.customer_name}
      </span>
      {detail ? (
        <span className="block text-xs text-slate-600">
          {status.labelVi} · {shipment.data_kind}
        </span>
      ) : (
        (status.isTerminal || (dataKind && shipment.data_kind !== dataKind)) && (
          <span className="block text-[11px] font-medium text-slate-500">
            {[status.isTerminal ? status.labelVi : "", dataKind && shipment.data_kind !== dataKind ? shipment.data_kind : ""]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )
      )}
      {situation ? (
        <ShipmentSituationLine situation={situation} now={now} needsAttention={needsAttention} />
      ) : trackingUnavailable ? (
        <span className="block text-xs text-amber-800" data-testid="shipment-situation-line">
          T&T tạm chưa tải được
        </span>
      ) : null}
      {needsAttention && !situation && <AttentionLine />}
    </>
  );
}

/** One-line T&T situation (list cards): location/ETA only when evidenced, otherwise says so. */
export function ShipmentSituationLine({ situation, now, needsAttention = false }: { situation: ShipmentSituation; now: number; needsAttention?: boolean }) {
  const view = summarizeShipmentSituation(situation, now);
  // Most severe exception first (same order as the panel's attention list).
  const exceptions = view.attention.filter((a) => a.exception);
  const text = shipmentSituationLineText(view);
  // The carrier's planned POD row (never a shipment ETA) is shown as a short headline in list cards;
  // the full sentence, including "không phải ETA toàn lô", stays in the tooltip and the detail panel.
  // A real ETA keeps its time and source.
  const headline = text.replace(/^(Hãng dự kiến tại POD \d{2}\/\d{2}\/\d{4}) \d{2}:\d{2} \([^)]*\) \(.*?\)/, "$1");
  return (
    <>
      {/* One line in a list; the full sentence stays in the tooltip and the detail panel. */}
      <span className="mt-0.5 text-xs text-slate-700 line-clamp-1" title={text} data-testid="shipment-situation-line">
        {headline}
      </span>
      {/* Exceptions never sit inside the clamp: the most severe one, on one scannable line;
          the full list stays in the tooltip and the detail's attention list. */}
      {exceptions.length > 0 && (
        <span
          className={`flex min-w-0 items-center gap-1 text-xs font-semibold ${exceptions[0].tone === "danger" ? "text-red-700" : "text-amber-800"}`}
          title={exceptions.map((e) => e.label).join("\n")}
          data-testid="shipment-exception-line"
        >
          <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{exceptions[0].label}</span>
          {exceptions.length > 1 && (
            <span className="shrink-0 rounded-full bg-slate-100 px-1.5 text-[10px] text-slate-700">
              +{exceptions.length - 1}
              <span className="sr-only"> ngoại lệ khác</span>
            </span>
          )}
        </span>
      )}
      {needsAttention && exceptions.length === 0 && <AttentionLine />}
    </>
  );
}

/** Stored flag (open alert / uncertain refresh) when no situation exception explains it. */
function AttentionLine() {
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs font-semibold text-amber-800" data-testid="shipment-attention-line">
      <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">Cần xử lý: có ngoại lệ hoặc cảnh báo chưa xử lý</span>
    </span>
  );
}
