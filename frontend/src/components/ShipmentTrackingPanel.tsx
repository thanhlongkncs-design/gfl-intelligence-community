import React, { useEffect, useId, useRef, useState } from "react";
import { Plus, Radar, RefreshCw, Trash2 } from "lucide-react";
import type { LiveQuotaUsage } from "@shared/carrierCore";
import { getLifecycleStatusMeta } from "@shared/oceanDomain";
import { formatDurationVi } from "@shared/shipmentInsights";
import type {
  ShipmentSituation,
  TrackingBaseline,
  TrackingEvent,
  TrackingReference,
} from "@shared/tracking";
import {
  buildShipmentTimeline,
  formatTrackingTime,
  summarizeShipmentSituation,
} from "@shared/trackingPresentation";
import { api, OperationError } from "../api/operationsApi";
import { Button, cooldownRemainingMs, Disclosure, effectiveRemainingCalls, EmptyState, Field, FieldRow, Input, Notice, Pill, Select, useNow } from "./ui";
import {
  ContainerStatusList,
  CutoffList,
  DestinationEventList,
  RouteProgress,
  ShipmentSituationCard,
  ShipmentTimeline,
  TrackingAttentionList,
  TrackingEtaText,
} from "./ShipmentTimeline";

export interface ShipmentTrackingData {
  shipmentId: string;
  sourceMode: "MOCK" | "LIVE";
  baseline: TrackingBaseline | null;
  references: TrackingReference[];
  currentEvents: TrackingEvent[];
  /** Immutable accepted revisions (timeline details). */
  history: TrackingEvent[];
  refreshes: {
    /** PostgreSQL bigint, serialized as a string by the API. */
    id: string;
    reference: TrackingReference;
    received_at: string;
    http_status: number | null;
    outcome: string;
    message?: string | null;
  }[];
  referenceEvidence: { reference: TrackingReference; outcome: string; attemptedAt: string | null }[];
  situation: ShipmentSituation;
  quota?: LiveQuotaUsage;
}
type RefreshResponse = ShipmentTrackingData & {
  refresh?: { httpStatus: number | null; outcome: string; message?: string };
  cost?: { tracking: number; schedules: number };
  warnings?: string[];
  error?: string;
};

const KIND_LABEL: Record<TrackingReference["kind"], string> = {
  BOOKING: "Booking",
  BL: "B/L",
  EQUIPMENT: "Container",
};
const MAX_LENGTH: Record<TrackingReference["kind"], number> = { BOOKING: 35, BL: 20, EQUIPMENT: 15 };
const refKey = (r: TrackingReference) => `${r.kind}:${r.value}`;

/** Daily allowance and the 60 s gap are separate facts (same rules as the Prices/Schedules status bar). */
export function quotaText(mode: string, quota?: LiveQuotaUsage, now = Date.now()) {
  if (mode !== "LIVE") return "MOCK: không dùng lượt API LIVE.";
  if (!quota) return "Chưa rõ lượt API còn lại.";
  const left = effectiveRemainingCalls(quota, now);
  const cooldown = cooldownRemainingMs(quota, now);
  const wait =
    cooldown > 0
      ? ` · chờ ${formatDurationVi(cooldown)} trước lần gọi tiếp theo`
      : quota.nextAllowedAt && Date.parse(quota.nextAllowedAt) > now
        ? ` · lần gọi tiếp theo sau ${formatTrackingTime(quota.nextAllowedAt)}`
        : "";
  return `Còn ${left ?? "chưa rõ"}/${quota.dailyLimit ?? "∞"} lượt T&T trong 24 giờ${wait}. Mỗi lần bấm dùng tối đa 1 lượt.`;
}

/** What the last manual refresh means for staff; carrier 204/404 keep earlier evidence. */
export function refreshFeedback(r: RefreshResponse): { tone: "success" | "info" | "warning"; text: string } {
  const status = r.refresh?.httpStatus,
    outcome = r.refresh?.outcome;
  const cost = r.cost
    ? ` Đã dùng ${r.cost.tracking} lượt T&T${r.cost.schedules ? ` và ${r.cost.schedules} lượt lịch tàu` : ""}.`
    : "";
  const warnings = r.warnings?.length ? ` ${r.warnings.join(" ")}` : "";
  if (status === 204)
    return { tone: "info", text: `Hãng không có sự kiện mới cho mã này (204); giữ bằng chứng đã có.${cost}${warnings}` };
  if (status === 404)
    return { tone: "warning", text: `Hãng không tìm thấy mã này (404). Kiểm tra lại mã; bằng chứng cũ được giữ nguyên.${cost}${warnings}` };
  if (outcome === "COMPLETE")
    return { tone: "success", text: `Đã cập nhật T&T lúc ${formatTrackingTime(new Date().toISOString())}.${cost}${warnings}` };
  if (outcome === "PARTIAL")
    return { tone: "warning", text: `Cập nhật chưa đầy đủ; chỉ dùng phần dữ liệu hợp lệ.${cost}${warnings}` };
  return { tone: "info", text: `Không có dữ liệu mới.${cost}${warnings}` };
}
export function refreshErrorText(e: unknown): string {
  if (!(e instanceof OperationError)) return "Chưa cập nhật được T&T. Vui lòng thử lại.";
  const server = (e.data as { error?: string } | undefined)?.error;
  const detail = typeof server === "string" && server.trim() ? server : e.message;
  if (e.status === 0) return e.message;
  if (e.status === 429) return `Đã chạm giới hạn lượt gọi API: ${detail} Không tự thử lại.`;
  if (e.status === 503) return `Dịch vụ T&T chưa sẵn sàng: ${detail}`;
  if (e.status >= 500) return `Hãng/dịch vụ chưa trả được dữ liệu: ${detail} Bằng chứng cũ được giữ nguyên; có thể thử lại sau.`;
  return detail;
}

export function ShipmentTrackingPanel({
  shipment,
  onShipmentChanged,
}: {
  shipment: { id: string; version: number; status: string; data_kind?: string };
  onShipmentChanged: () => Promise<void>;
}) {
  const now = useNow();
  const formId = useId();
  const [data, setData] = useState<ShipmentTrackingData | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"" | "refresh" | "references">("");
  const [feedback, setFeedback] = useState<{ tone: "success" | "info" | "warning" | "danger"; text: string } | null>(null);
  const [selectedRef, setSelectedRef] = useState("");
  const [withSchedules, setWithSchedules] = useState(false);
  const [kind, setKind] = useState<TrackingReference["kind"]>("BOOKING");
  const [value, setValue] = useState("");
  const [referencesOpen, setReferencesOpen] = useState<boolean | null>(null);
  const valueInput = useRef<HTMLInputElement>(null);
  const terminal = getLifecycleStatusMeta(shipment.status as never).isTerminal;

  // The parent mounts one panel per shipment (key = id), so state never crosses
  // shipments. Within a shipment, only the newest read/refresh may set `data`.
  const seq = useRef(0);
  // Reading stored evidence only — opening a shipment never calls the carrier.
  const load = async () => {
    const n = ++seq.current;
    try {
      const next = await api<ShipmentTrackingData>(`shipments/${shipment.id}/tracking`);
      if (n !== seq.current) return;
      setLoadError("");
      setData(next);
    } catch (e) {
      if (n === seq.current) setLoadError((e as Error).message);
    }
  };
  // A new shipment version (e.g. references saved) reloads evidence in place.
  useEffect(() => {
    void load();
  }, [shipment.version]);

  const references = data?.references || [];
  const reference = references.find((r) => refKey(r) === selectedRef) || references[0];

  const refresh = async () => {
    if (!reference) return;
    const n = ++seq.current;
    setBusy("refresh");
    setFeedback(null);
    try {
      const r = await api<RefreshResponse>(`shipments/${shipment.id}/tracking/refresh`, "POST", {
        reference,
        includeScheduleEstimates: withSchedules,
      });
      if (n === seq.current) setData(r);
      setFeedback(refreshFeedback(r));
    } catch (e) {
      // A failed refresh may still have stored a new outcome (e.g. "chưa đầy đủ"):
      // show the server's evidence from the error body, otherwise re-read it.
      const body = e instanceof OperationError ? (e.data as RefreshResponse | undefined) : undefined;
      if (body?.situation && n === seq.current) setData(body);
      else await load();
      setFeedback({ tone: "danger", text: refreshErrorText(e) });
    } finally {
      setBusy("");
    }
    // Success or failure: status/version, list cards and Monitoring re-read the server.
    await onShipmentChanged();
  };
  const saveReferences = async (next: TrackingReference[]) => {
    setBusy("references");
    setFeedback(null);
    try {
      await api(`shipments/${shipment.id}/tracking/references`, "PUT", {
        version: shipment.version,
        references: next,
      });
      setValue("");
      await onShipmentChanged();
      setFeedback({ tone: "success", text: "Đã lưu mã theo dõi. Mã do PIC nhập, chưa phải xác nhận của hãng." });
    } catch (e) {
      setFeedback({ tone: "danger", text: (e as Error).message });
      // A version conflict means someone else changed the shipment: load the latest
      // version so the next attempt is checked against it (no silent overwrite).
      if (e instanceof OperationError && e.status === 409) await onShipmentChanged();
    } finally {
      setBusy("");
    }
  };

  if (loadError)
    return (
      <section className="space-y-2" aria-label="Track & Trace">
        <Notice tone="danger" title="Chưa tải được dữ liệu T&T" action={<Button className="gfl-button-secondary" onClick={() => void load()}>Thử lại</Button>}>
          {loadError}
        </Notice>
      </section>
    );
  if (!data)
    return (
      <p role="status" className="text-xs text-slate-500">
        Đang tải tình hình T&T…
      </p>
    );
  const view = summarizeShipmentSituation(data.situation, now, data.currentEvents);
  const timeline = buildShipmentTimeline({
    baseline: data.baseline,
    situation: data.situation,
    events: data.currentEvents,
    references,
    now,
    history: data.history,
  });
  // Pre-fill only: staff still review and press "Gắn mã" (versioned, server-validated).
  const prefillContainer = (equipment: string) => {
    setKind("EQUIPMENT");
    setValue(equipment);
    setReferencesOpen(true);
    setTimeout(() => valueInput.current?.focus(), 0);
  };
  const valueTrimmed = value.trim();
  const invalid =
    !valueTrimmed ||
    valueTrimmed.length > MAX_LENGTH[kind] ||
    references.some((r) => r.kind === kind && r.value === valueTrimmed);
  const cutoffAlert = view.cutoffs.some((c) => c.tone === "danger" || c.tone === "warning");
  // Never observed: a minimal state with one clear action instead of empty facts.
  const lowData = view.freshness.never;
  const openReferences = () => {
    setReferencesOpen(true);
    setTimeout(() => valueInput.current?.focus(), 0);
  };

  const referencesSection = (
    <Disclosure title="Mã theo dõi" count={references.length} open={referencesOpen ?? false} onOpenChange={setReferencesOpen}>
      <ul className="space-y-1 text-xs" aria-label="Mã theo dõi đã gắn">
        {references.map((r) => {
          const attempt = data.referenceEvidence.find((x) => refKey(x.reference) === refKey(r));
          return (
            <li key={refKey(r)} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <span className="text-slate-500">{KIND_LABEL[r.kind]}</span>{" "}
                <span className="font-mono-tabular font-semibold">{r.value}</span>
                <span className="text-slate-500">
                  {attempt?.attemptedAt
                    ? ` · lần cập nhật gần nhất ${formatTrackingTime(attempt.attemptedAt)}`
                    : " · chưa cập nhật"}
                </span>
              </span>
              {!terminal && (
                <Button
                  variant="secondary"
                  disabled={Boolean(busy)}
                  aria-label={`Gỡ mã ${KIND_LABEL[r.kind]} ${r.value}`}
                  onClick={() => void saveReferences(references.filter((x) => refKey(x) !== refKey(r)))}
                >
                  <Trash2 aria-hidden className="h-3.5 w-3.5" />
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {!terminal && (
        <form
          className="mt-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (invalid) return;
            void saveReferences([...references, { carrierCode: "HLCU", kind, value: valueTrimmed }]);
          }}
        >
          <FieldRow min="9rem">
            <Field label="Loại mã (Hapag-Lloyd)">
              <Select value={kind} onChange={(e) => setKind(e.target.value as TrackingReference["kind"])}>
                <option value="BOOKING">Booking (≤35 ký tự)</option>
                <option value="BL">B/L (≤20 ký tự)</option>
                <option value="EQUIPMENT">Container (≤15 ký tự)</option>
              </Select>
            </Field>
            <Field
              label="Mã"
              hint={valueTrimmed.length > MAX_LENGTH[kind] ? `Tối đa ${MAX_LENGTH[kind]} ký tự.` : "PIC nhập; hãng chưa xác nhận."}
            >
              <Input
                ref={valueInput}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={valueTrimmed.length > MAX_LENGTH[kind] || undefined}
              />
            </Field>
            <Field>
              <Button className="gfl-button-secondary" disabled={Boolean(busy) || invalid}>
                Gắn mã
              </Button>
            </Field>
          </FieldRow>
        </form>
      )}
    </Disclosure>
  );
  // The screen's primary action: the explicit refresh, or attaching a first reference.
  const primaryAction = references.length ? (
    <Button
      variant="primary"
      disabled={Boolean(busy) || terminal}
      aria-busy={busy === "refresh" || undefined}
      onClick={() => void refresh()}
      className="inline-flex items-center gap-1.5"
    >
      <RefreshCw aria-hidden className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
      {busy === "refresh" ? "Đang cập nhật…" : "Cập nhật T&T"}
    </Button>
  ) : !terminal ? (
    <Button variant="primary" onClick={openReferences} className="inline-flex items-center gap-1.5">
      <Plus aria-hidden className="h-3.5 w-3.5" />
      Gắn mã theo dõi
    </Button>
  ) : null;
  // Quota and feedback stay visible under the primary action; the technical options
  // (which reference to use, whether to add the schedule ETA) are one click away.
  const refreshRow = (
    <div className="space-y-1.5 text-[11px] text-slate-500" data-testid="tracking-refresh">
      {references.length > 0 && (
        <p>
          {terminal ? "Lô hàng đã kết thúc; không gọi hãng để làm mới. " : ""}
          {quotaText(data.sourceMode, data.quota)}
        </p>
      )}
      {references.length > 0 && (
        <Disclosure title="Tùy chọn cập nhật">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {references.length > 1 && (
              <label className="flex items-center gap-1.5">
                Mã cập nhật
                <Select
                  aria-label="Mã dùng để cập nhật"
                  className="!min-h-0 !w-auto !py-1 text-xs"
                  value={reference ? refKey(reference) : ""}
                  onChange={(e) => setSelectedRef(e.target.value)}
                >
                  {references.map((r) => (
                    <option key={refKey(r)} value={refKey(r)}>
                      {KIND_LABEL[r.kind]} {r.value}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            <label className="gfl-check flex min-h-11 items-center gap-2 text-slate-700 sm:min-h-0">
              <Input type="checkbox" checked={withSchedules} onChange={(e) => setWithSchedules(e.target.checked)} />
              Kèm ETA lịch tàu (+1 lượt Schedules)
            </label>
          </div>
        </Disclosure>
      )}
      <div role="status" aria-live="polite" className="basis-full empty:hidden">
        {feedback && <Notice tone={feedback.tone}>{feedback.text}</Notice>}
      </div>
    </div>
  );
  const history =
    data.refreshes.length > 0 ? (
      <Disclosure title="Lịch sử cập nhật T&T" count={data.refreshes.length}>
        <ul className="space-y-1 text-xs">
          {data.refreshes.slice(0, 20).map((r) => (
            <li key={r.id} className="text-slate-600">
              {formatTrackingTime(new Date(r.received_at).toISOString())} · {KIND_LABEL[r.reference.kind]}{" "}
              {r.reference.value} · HTTP {r.http_status ?? "—"} ·{" "}
              {r.outcome === "COMPLETE" ? "Đầy đủ" : r.outcome === "PARTIAL" ? "Một phần" : r.outcome === "FAILED" ? "Không thành công" : "Không có dữ liệu mới"}
              {r.message ? ` · ${r.message}` : ""}
            </li>
          ))}
        </ul>
      </Disclosure>
    ) : null;
  const title = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id={`${formId}-title`} className="font-display text-sm font-semibold text-slate-900">
        Tình hình vận chuyển (Track & Trace)
      </h3>
      <div className="text-xs text-slate-500 space-y-1">
        <p>Hồ sơ: {shipment.data_kind || 'Chưa rõ'} · Nguồn T&T: <Pill tone={data.sourceMode === "LIVE" ? "info" : "neutral"}>{data.sourceMode === 'MOCK' ? 'TEST / MOCK' : 'LIVE'}</Pill></p>
        {shipment.data_kind === 'LIVE' && data.sourceMode === 'MOCK' && <p>Hồ sơ LIVE đang xem bằng chứng mô phỏng do nguồn T&T được cấu hình MOCK; không xác nhận sự kiện hãng hay vị trí thực tế.</p>}
      </div>
    </div>
  );

  if (lowData)
    return (
      <section className="@container space-y-3" aria-labelledby={`${formId}-title`} data-testid="shipment-tracking">
        {title}
        <EmptyState
          compact
          icon={<Radar className="h-4 w-4" />}
          title={references.length ? "Chưa có quan sát T&T" : "Chưa có dữ liệu T&T"}
          description={
            references.length
              ? "Bấm Cập nhật T&T để lấy sự kiện từ hãng; không tự gọi hãng."
              : `Chưa gắn mã booking / B/L / container.${terminal ? "" : " Gắn mã để cập nhật T&T thủ công."}`
          }
          action={primaryAction}
        />
        <p className="text-xs text-slate-600" data-testid="tracking-equipment-expectation">{view.containerCount}</p>
        {/* Material warnings (e.g. an unverified cut-off from the saved plan) stay visible. */}
        <TrackingAttentionList items={view.attention.filter((a) => a.exception)} />
        {timeline.legs.length > 0 && (
          <div className="space-y-2 text-xs">
            <p className="text-slate-600">
              <span className="font-medium text-slate-700">ETA cảng đích theo kế hoạch: </span>
              <TrackingEtaText eta={view.destinationEta} compact />
            </p>
            <RouteProgress legs={timeline.legs} />
          </div>
        )}
        {refreshRow}
        <div className="divide-y divide-slate-100 border-t border-slate-100">
          {referencesSection}
          {history}
        </div>
      </section>
    );

  return (
    <section className="@container space-y-4" aria-labelledby={`${formId}-title`} data-testid="shipment-tracking">
      {title}
      {/* Layer A: situation, attention and the explicit manual action. */}
      <div className="space-y-2.5">
        <ShipmentSituationCard
          view={view}
          staffStatus={getLifecycleStatusMeta(shipment.status as never).labelVi}
          onAttach={terminal ? undefined : prefillContainer}
          action={primaryAction}
        />
        {refreshRow}
      </div>
      {/* Layer B: journey progress; every milestone stays one click away. */}
      <ShipmentTimeline timeline={timeline} sourceMode={data.sourceMode} />
      {/* Layer C: secondary evidence, collapsed with counts. */}
      <div className="divide-y divide-slate-100 border-t border-slate-100">
        {view.containers.length > 0 && (
          <Disclosure title="Trạng thái từng container" count={view.containers.length}>
            <ContainerStatusList rows={view.containers} />
          </Disclosure>
        )}
        {view.cutoffs.length > 0 && (
          <Disclosure
            title="Hạn hạ bãi"
            count={view.cutoffs.length}
            defaultOpen={cutoffAlert}
            badge={cutoffAlert ? <Pill tone="warning">Cần kiểm tra</Pill> : undefined}
          >
            <CutoffList cutoffs={view.cutoffs} />
          </Disclosure>
        )}
        {/* Server rule: present only without a verified plan; same rows as Copilot. */}
        {view.destination.length > 0 && (
          <Disclosure title="Hãng dự kiến tại cảng đích" count={view.destination.length}>
            <DestinationEventList rows={view.destination} />
          </Disclosure>
        )}
        {referencesSection}
        {history}
      </div>
    </section>
  );
}
