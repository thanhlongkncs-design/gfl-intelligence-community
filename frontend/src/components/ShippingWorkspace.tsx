import {
  monitoringCounts,
  isOperationalAlertActionable,
  businessText,
  operationalLabel,
} from "@shared/operationalPresentation";
import { ShipmentSummary } from "./ShipmentSummary";
import { ShipmentTrackingPanel } from "./ShipmentTrackingPanel";
import { ShipmentIndexPanel, useShipmentIndex } from "./ShipmentIndex";
import { Button, Disclosure, Field, FieldRow, Input, Select, Textarea, DeleteRestoreButton , ActionBar} from "./ui";
import React, { useEffect, useRef, useState } from "react";
import { api, notifyOperationsChanged, setRecordVisibility } from "../api/operationsApi";
import { Plus } from "lucide-react";
import { AppPage, ListDetail } from "./layout";
import type {
  Customer,
  Quotation,
  QuotationSummary,
  OperationalRequest,
  OperationalCopilotRefs,
} from "@shared/operations";
import type { ModuleId } from "@shared/types";
import { getLifecycleStatusMeta } from "@shared/oceanDomain";
import { PortPicker } from "./PortPicker";
import { expectedEquipment } from '@shared/tracking';
import { equipmentExpectationLabel } from '@shared/trackingPresentation';
import { buildDeadlineTimeline } from "@shared/shipmentInsights";
import { PageHeader, LoadingState, Notice, EmptyState, VisibilityFilter, useNow } from "./ui";
const button = "gfl-button-secondary";

/** Route correction for a manually created shipment; submitted via the hidden inputs of the surrounding form. */
function RouteFields({ pol, pod }: { pol: string; pod: string }) {
  const [from, setFrom] = useState(pol),
    [to, setTo] = useState(pod);
  return (
    <>
      <FieldRow>
        <Field label="Cảng đi">
          <PortPicker aria-label="Sửa cảng đi" value={from} onCommit={setFrom} />
        </Field>
        <Field label="Cảng đến">
          <PortPicker aria-label="Sửa cảng đến" value={to} onCommit={setTo} />
        </Field>
      </FieldRow>
      <input type="hidden" name="polCode" value={from} aria-label="Cảng đi đã chọn" />
      <input type="hidden" name="podCode" value={to} aria-label="Cảng đến đã chọn" />
    </>
  );
}

export function ShippingWorkspace({
  overview = false,
  dataKind,
  onNavigate,
  monitoringData = { monitors: [], alerts: [] },
  onCopilot,
}: {
  overview?: boolean;
  dataKind?: string;
  /** The signed-in user's active watches and alerts (owned by App via useWatches). */
  monitoringData?: { monitors: any[]; alerts: any[] };
  onNavigate?: (module: ModuleId, id?: string) => void;
  onCopilot?: (refs: OperationalCopilotRefs, open?: boolean) => void;
} = {}) {
  const now = useNow();
  const [visibilityFeedback,setVisibilityFeedback] = useState('');
  const [shipmentDirty,setShipmentDirty] = useState(false);
  const [diagnostics, setDiagnostics] = useState<any>(null);
  const [customers, setCustomers] = useState<Customer[]>([]),
    [options, setOptions] = useState<any[]>([]),
    [quotes, setQuotes] = useState<Quotation[]>([]),
    [requests, setRequests] = useState<OperationalRequest[]>([]);
  const alerts = monitoringData.alerts;
  const monitors = monitoringData.monitors;
  const [selected, setSelected] = useState<any>(null),
    [error, setError] = useState(""),
    [creating, setCreating] = useState(false),
    [busy, setBusy] = useState(false),
    [customer, setCustomer] = useState(""),
    [quoteId, setQuoteId] = useState("");
  const [pol, setPol] = useState("VNHPH"),
    [pod, setPod] = useState("DEHAM"),
    [baselineId, setBaselineId] = useState("");
  useEffect(()=>setShipmentDirty(false),[selected?.id,selected?.version]);
  // One bounded, searchable page of shipments with stored T&T for exactly the rows on
  // screen (Overview shows six recent rows). The total always comes from the server.
  const listing = !overview;
  const index = useShipmentIndex({
    limit: overview ? 6 : undefined,
    withSummaries: true,
  });
  useEffect(() => {
    onCopilot?.(selected ? { shipmentId: selected.id } : {}, false);
  }, [selected?.id]);
  // A load started by a workspace that has since been replaced must not rewrite the URL.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Rewrite the URL only if nobody navigated since the action started (`at`): a deep
  // link opened while an earlier load was in flight stays authoritative.
  // An automatic initial selection also never claims a URL that names another kind
  // of record; a user's click (explicit) does.
  const urlUnchanged = (at: string, kind: "shipment", explicit: boolean) =>
    mounted.current &&
    location.hash === at &&
    (explicit || !location.hash || location.hash.startsWith(`#${kind}=`));
  const load = async (selectInitial = false) => {
    const at = location.hash;
    // Any open() started after this point is newer than the initial selection.
    const selectionAtStart = selectionSeq.current;
    // A deep link opens its shipment at once, whatever page, search or filter the list
    // shows; without one, the first page of the list picks the initial shipment (effect
    // below). Newer navigation or a user's pick always wins (selectionSeq).
    let opening: Promise<unknown> = Promise.resolve(null);
    if (selectInitial && !overview) {
      const id = new URLSearchParams(location.hash.slice(1)).get("shipment");
      if (id) opening = open(id, at, false).then(() => null, (e) => e);
      else setInitialPick({ at, selectionAtStart });
    }
    const [people, baselines, qs, rs] = await Promise.all([
      overview ? Promise.resolve([]) : api<Customer[]>("operations/customers"),
      overview
        ? Promise.resolve([])
        : api<any[]>("operations/monitoring/options"),
      overview
        ? Promise.resolve([])
        : api<QuotationSummary[]>("operations/quotes"),
      api<OperationalRequest[]>("operations/requests"),
    ]);
    if (overview) setDiagnostics(await api("operations/diagnostics"));
    setCustomers(people);
    setOptions(baselines);
    setRequests(rs);
    if (selectedId.current) await reloadSelected(selectedId.current);
    setCustomer((c) => c || people[0]?.id || "");
    if (!overview)
      setQuotes(
        await Promise.all(
          qs.map((q) => api<Quotation>(`operations/quotes/${q.id}`)),
        ),
      );
    if (selectInitial && !overview) {
      const failure = await opening;
      if (failure) throw failure;
    }
  };
  // Identity-safe selection: only the newest open() may select/rewrite the URL,
  // and reloads only refresh the shipment that is still on screen.
  const selectionSeq = useRef(0);
  const visibilityRef = useRef(index.query.visibility);
  visibilityRef.current = index.query.visibility;
  const selectedId = useRef<string | null>(null);
  const detailRef = useRef<HTMLElement | null>(null);
  /** Set while the first page should pick the initial shipment (no deep link). */
  const [initialPick, setInitialPick] = useState<{ at: string; selectionAtStart: number } | null>(null);
  const open = async (id: string, at: string = location.hash, explicit = true) => {
    const seq = ++selectionSeq.current;
    const record = await api<any>(`operations/shipments/${id}`);
    if (seq !== selectionSeq.current || !mounted.current) return;
    // Opened from a link into the other personal list: show that list so the label and Restore/Hide match.
    if (Boolean(record.hidden) !== (visibilityRef.current === 'hidden')) index.setQuery({ visibility: record.hidden ? 'hidden' : 'visible' });
    selectedId.current = id;
    setSelected(record);
    if (urlUnchanged(at, "shipment", explicit)) window.history.replaceState(null, "", `#shipment=${id}`);
  };
  const reloadSelected = async (id: string) => {
    const seq = selectionSeq.current;
    const record = await api(`operations/shipments/${id}`);
    if (seq === selectionSeq.current && selectedId.current === id) setSelected(record);
  };
  /** After a T&T write (refresh, failed refresh, references): re-read the shipment on screen and every summary. */
  const trackingChanged = async () => {
    try {
      await load();
      await index.reload([]);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const action = async (fn: () => Promise<void>) => {
    setError("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void action(() => load(true));
  }, []);
  // No deep link: select the first shipment of the first page, unless the user or a
  // newer navigation already chose; a failed or empty list selects nothing.
  useEffect(() => {
    const first = index.items[0];
    if (!initialPick || index.status !== "ready") return;
    setInitialPick(null);
    if (first && selectionSeq.current === initialPick.selectionAtStart)
      void action(() => open(first.id, initialPick.at, false));
  }, [initialPick, index.status, index.items]);
  // The selected row's summary waits for the list's own read, so the list's rows are
  // always requested first and one outage is reported once.
  const pinnedShipmentId: string | undefined =
    listing && index.status === "ready" ? selected?.id : undefined;
  useEffect(() => {
    if (pinnedShipmentId) index.ensureSummaries([pinnedShipmentId]);
  }, [pinnedShipmentId]);
  const refreshAll = async () => {
    await load();
    await index.reload([]);
  };
  const baseline = (id: string) => {
    const b = options.find((o) => o.id === id)?.baseline;
    if (!b) return undefined;
    const { scheduleId, ...rest } = b;
    return rest;
  };
  const issued = quotes.flatMap((q) =>
    q.revisions
      .filter((r) => r.issued_at)
      .map((r) => ({
        id: r.id,
        label: `${q.evidence.customerName} · v${r.revision} · ${q.id.slice(0, 8)}`,
        q,
      })),
  );
  const counts = monitoringCounts(monitors, alerts);
  const actionable = alerts.filter(isOperationalAlertActionable);
  if (overview)
    return (
      <div className="gfl-workspace" data-testid="operational-overview">
        <PageHeader
          title="Tổng quan vận hành"
          description="Hồ sơ đã lưu, công việc cần xem và tình trạng hệ thống."
          actions={
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void action(refreshAll)}
            >
              Làm mới dữ liệu
            </Button>
          }
        />
        <Notice>
          {dataKind || "Dữ liệu vận hành"} · Chỉ số được tổng hợp từ hồ sơ
          PostgreSQL đã tải; không xác nhận giá hay sự kiện hãng tàu.
        </Notice>
        {error && (
          <div role="alert">
            <Notice tone="danger">{error}</Notice>
          </div>
        )}
        {busy && <LoadingState />}
        <section
          aria-label="Chỉ số vận hành"
          className="grid grid-cols-2 xl:grid-cols-4 gap-3"
        >
          {[
            {
              label: "Yêu cầu khách hàng",
              value: requests.length,
              module: "requests",
            },
            {
              label: "Lô hàng đã lưu",
              value: index.overall ?? "—",
              module: "tracking",
            },
            {
              label: "Đang theo dõi",
              value: counts.active,
              module: "watchlist",
            },
            {
              label: "Cảnh báo cần xem",
              value: counts.actionable,
              module: "watchlist",
            },
          ].map((m) => (
            <Button
              key={m.label}
              className="gfl-card text-left hover:border-brand-300"
              onClick={() => onNavigate?.(m.module as ModuleId)}
            >
              <span className="block text-sm text-slate-500">{m.label}</span>
              <span className="gfl-metric block">
                {busy || error ? "—" : m.value}
              </span>
              <span className="block text-xs text-brand-700">Mở hồ sơ →</span>
            </Button>
          ))}
        </section>
        <div className="grid xl:grid-cols-2 gap-5">
          <section className="gfl-card space-y-3">
            <h2 className="font-semibold text-base">Công việc cần xem</h2>
            {!busy && !error && !counts.actionable ? (
              <EmptyState
                title="Chưa có cảnh báo cần xử lý"
                description="Kết quả theo dõi và lịch sử luôn có trong hồ sơ."
              />
            ) : (
              actionable.slice(0, 6).map((a) => (
                <Button
                  key={a.id}
                  className="gfl-record"
                  onClick={() => onNavigate?.("watchlist", a.monitor_id)}
                >
                  <span className="font-semibold block">
                    {businessText(
                      a.result.summaryVi || a.result.legacy?.title,
                      "Cảnh báo đã lưu",
                    )}
                  </span>
                  <span className="text-xs text-slate-500">
                    {operationalLabel(a.state)} ·{" "}
                    {operationalLabel(a.target_kind)} ·{" "}
                    {operationalLabel(a.result.status)}
                  </span>
                </Button>
              ))
            )}
          </section>
          <section className="gfl-card space-y-3">
            <h2 className="font-semibold text-base">Lô hàng gần đây</h2>
            {!busy && !error && index.status === "ready" && !index.items.length ? (
              <EmptyState
                title="Chưa có lô hàng"
                description="Ghi nhận lô hàng độc lập hoặc liên kết báo giá đã phát hành."
              />
            ) : (
              index.items.map((s) => (
                <Button
                  key={s.id}
                  disabled={busy}
                  className="gfl-record"
                  onClick={() => onNavigate?.("tracking", s.id)}
                >
                  <ShipmentSummary
                    shipment={s}
                    situation={index.summaries[s.id]?.situation}
                    trackingUnavailable={Boolean(index.summariesError)}
                    needsAttention={s.needs_attention}
                    now={now}
                    dataKind={dataKind}
                  />
                </Button>
              ))
            )}
          </section>
        </div>
        {overview && diagnostics && (
          <details className="gfl-card text-sm space-y-2">
            <summary className="cursor-pointer font-semibold">
              Tình trạng vận hành
            </summary>
            <p>Cơ sở dữ liệu: kết nối được · Schema đã cập nhật.</p>
            <p>
              Tiến trình kiểm tra đang hoạt động:{" "}
              {diagnostics.workers.recentHeartbeats} · Mốc gần nhất:{" "}
              {diagnostics.workers.lastSeen
                ? new Date(diagnostics.workers.lastSeen).toLocaleString("vi-VN")
                : "Chưa ghi nhận"}
              . Cần kiểm tra hệ thống nếu quá 90 giây chưa cập nhật.
            </p>
            <div className="flex flex-wrap gap-3">
              {diagnostics.jobs.map((j: any) => (
                <span key={j.state}>
                  {operationalLabel(j.state)}: {j.count}
                  {j.expired_leases
                    ? ` · ${j.expired_leases} lease hết hạn`
                    : ""}
                  {j.state === "PENDING"
                    ? ` · chờ lâu nhất ${j.oldest_pending_seconds}s`
                    : ""}
                </span>
              ))}
            </div>
            {(["schedules", "prices"] as const).map((product) => {
              const provider = diagnostics.providers[product];
              const quota = diagnostics.providers.quota?.[product];
              return (
                <p key={product}>
                  {product}: {provider.mode} · {provider.state}
                  {provider.hasFailure ? " · có lỗi tích hợp" : ""}
                  {provider.lastHttpStatus
                    ? ` · HTTP ${provider.lastHttpStatus}`
                    : ""}
                  . Lượt quota trong 24h: {quota?.usedLast24h}/
                  {quota?.dailyLimit}.
                </p>
              );
            })}
            <p>Không xóa counters để thử lại.</p>
            {diagnostics.actions.map((a: string) => (
              <Notice key={a} tone="warning">
                {a}
              </Notice>
            ))}
            <p className="text-xs text-slate-500">
              Đối chiếu request ID trong log để xử lý lỗi. Heartbeat và trạng
              thái tích hợp không xác nhận giá hoặc sự kiện hãng.
            </p>
          </details>
        )}
      </div>
    );
  return (
    <AppPage>
      <PageHeader
        compact
        title="Booking & lô hàng"
        description="Hồ sơ nội bộ. Vị trí và sự kiện container chỉ lấy từ Track & Trace khi nhân viên bấm cập nhật; không gửi booking đến hãng."
        actions={
          <>
            <VisibilityFilter hidden={index.query.visibility === 'hidden'} disabled={busy} onChange={hidden=>{
              if(shipmentDirty && !confirm('Đổi danh sách sẽ bỏ chỉnh sửa lô hàng chưa lưu. Tiếp tục?'))return;
              ++selectionSeq.current;selectedId.current=null;setSelected(null);setInitialPick(null);
              window.history.replaceState(null,'',location.pathname+location.search);
              index.setQuery({visibility:hidden ? 'hidden' : 'visible'});
            }} />
            <Button
              className={`${button} gfl-button-sm`}
              aria-expanded={creating}
              onClick={() => setCreating(!creating)}
            >
              <Plus aria-hidden className="mr-1 inline h-3.5 w-3.5" />
              Ghi nhận lô hàng mới
            </Button>
            <Button
              className={`${button} gfl-button-sm`}
              disabled={busy}
              onClick={() => void action(refreshAll)}
            >
              Làm mới dữ liệu
            </Button>
          </>
        }
      />
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600"
        role="group"
        aria-label="Chỉ số"
      >
        <span>{index.overall ?? "—"} lô hàng đã lưu</span>
        <span aria-hidden>·</span>
        <span>{counts.active} mục theo dõi hoạt động</span>
        <span aria-hidden>·</span>
        <Button
          variant="secondary"
          className={`gfl-button-sm ${counts.actionable ? "!text-amber-800" : ""}`}
          onClick={() => onNavigate?.("watchlist")}
        >
          {counts.actionable} cảnh báo cần xử lý
        </Button>
      </div>
      {visibilityFeedback && <p role="status" className="text-sm text-slate-600">{visibilityFeedback}</p>}
      {error && (
        <div role="alert">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      <>
          {creating && (
            <div className="gfl-card gfl-card-compact gfl-readable">
            <form
              aria-label="Ghi nhận lô hàng"
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                const form = e.currentTarget,
                  data = new FormData(form);
                void action(async () => {
                  const s = await api<any>("operations/shipments", "POST", {
                    customerId: customer,
                    reference: data.get("reference"),
                    bookingReference: data.get("bookingReference"),
                    quoteRevisionId: quoteId || null,
                    polCode: pol,
                    podCode: pod,
                    cargo: data.get("cargo"),
                    expectedEquipmentCount: data.get('expectedEquipmentCount') ? Number(data.get('expectedEquipmentCount')) : null,
                    ...(baselineId ? { baseline: baseline(baselineId) } : {}),
                  });
                  form.reset();
                  if (index.query.visibility === 'hidden') index.setQuery({visibility:'visible'});
                  setCreating(false);
                  await load();
                  void index.reload();
                  await open(s.id);
                });
              }}
            >
              <FieldRow min="16rem">
              <Field label="Khách hàng lô hàng">
                <Select
                  aria-label="Khách hàng lô hàng"
                  value={customer}
                  onChange={(e) => {
                    setCustomer(e.target.value);
                    setQuoteId("");
                  }}
                >
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {c.dataKind}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Báo giá đã phát hành (tùy chọn)">
                <Select
                  aria-label="Báo giá liên kết"
                  value={quoteId}
                  onChange={(e) => {
                    const item = issued.find((q) => q.id === e.target.value);
                    setQuoteId(e.target.value);
                    if (item) {
                      setPol(item.q.evidence.schedule.pol.unlocode);
                      setPod(item.q.evidence.schedule.pod.unlocode);
                      setBaselineId("");
                    }
                  }}
                >
                  <option value="">Không liên kết báo giá</option>
                  {issued
                    .filter((i) => i.q.customer_id === customer)
                    .map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.label}
                      </option>
                    ))}
                </Select>
              </Field>
              <Field label="Mã lô hàng">
                <Input
                  aria-label="Mã lô hàng"
                  name="reference"
                  required
                  maxLength={200}
                />
              </Field>
              <Field label="Tổng container dự kiến · PIC xác nhận (STAFF_INPUT)" hint="Có thể để trống nếu chưa rõ. Đây là xác nhận của nhân viên, không phải xác nhận số lượng từ hãng.">
                <Input aria-label="Tổng container dự kiến" type="number" min={1} max={10000} step={1} name="expectedEquipmentCount" />
              </Field>
              <Field label="Mã booking đã có (tùy chọn)">
                <Input
                  aria-label="Mã booking đã có"
                  name="bookingReference"
                  maxLength={200}
                />
              </Field>
              <Field label="Cảng đi">
                <PortPicker
                  aria-label="Cảng đi lô hàng"
                  disabled={Boolean(quoteId)}
                  value={pol}
                  onCommit={setPol}
                />
              </Field>
              <Field label="Cảng đến">
                <PortPicker
                  aria-label="Cảng đến lô hàng"
                  disabled={Boolean(quoteId)}
                  value={pod}
                  onCommit={setPod}
                />
              </Field>
              <Field label="Nội dung hàng hóa">
                <Textarea
                  name="cargo"
                  aria-label="Nội dung hàng hóa"
                  maxLength={4000}
                />
              </Field>
              <Field label="Mốc lịch TEST (tùy chọn)">
                <Select
                  aria-label="Mốc lịch TEST"
                  disabled={Boolean(quoteId)}
                  value={baselineId}
                  onChange={(e) => {
                    setBaselineId(e.target.value);
                    const b = baseline(e.target.value);
                    if (b) {
                      setPol(b.polCode);
                      setPod(b.podCode);
                    }
                  }}
                >
                  <option value="">Chưa có mốc — cần kiểm tra thủ công</option>
                  {options.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              </Field>
              </FieldRow>
              <Button className={button} disabled={busy || !customer}>
                Lưu lô hàng
              </Button>
            </form>
            </div>
          )}
          <ListDetail
            list={
            <ShipmentIndexPanel
              index={index}
              selected={selected}
              onSelect={(id) =>
                void action(async () => {
                  await open(id);
                  // Stacked layout (detail below the list): bring the detail into view
                  // once it has rendered.
                  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                  const detail = detailRef.current;
                  const list = detail?.previousElementSibling;
                  if (detail && list && detail.getBoundingClientRect().top >= list.getBoundingClientRect().bottom - 2)
                    detail.scrollIntoView({ block: "start" });
                })
              }
              now={now}
              dataKind={dataKind}
            />
            }
            detail={
            selected ? (
              <section
                ref={detailRef}
                data-testid="shipment-detail"
                className="gfl-card space-y-4 min-w-0"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    {/* The T&T panel below carries the situation; no second summary line here. */}
                    <ShipmentSummary shipment={selected} detail />
                    <p className="text-xs text-slate-600 break-words">
                      {selected.booking_reference
                        ? `Booking: ${selected.booking_reference}`
                        : "Chưa có mã booking"}{" "}
                      ·{" "}
                      {selected.quote_revision_id
                        ? `Báo giá: ${selected.quote_snapshot.revision.quotation_id || selected.quote_snapshot.revision.quote_id} / phiên bản ${selected.quote_snapshot.revision.revision}`
                        : "Lô hàng độc lập, không cần báo giá"}
                    </p>
                  </div>
                  <ActionBar end={
<DeleteRestoreButton hidden={index.query.visibility === 'hidden'} disabled={busy} onClick={()=>void action(async()=>{
                  if(shipmentDirty && !confirm('Đổi hiển thị sẽ bỏ chỉnh sửa lô hàng chưa lưu. Tiếp tục?'))return;
                  const hidden=index.query.visibility==='hidden',at=location.hash,id=selected.id;
                  await setRecordVisibility('SHIPMENT',[id],!hidden);
                  if(!mounted.current || location.hash!==at || selectedId.current!==id)return;
                  ++selectionSeq.current;selectedId.current=null;setSelected(null);
                  history.replaceState(null,'',location.pathname+location.search);
                  await index.reload();
                  setVisibilityFeedback(hidden ? 'Đã khôi phục lô hàng.' : 'Đã xóa lô hàng khỏi danh sách của bạn; bằng chứng và liên kết được giữ.');
                })} />
}>
                    {onCopilot && (
                      <Button variant="ai"
                        type="button"
                        className={`${button} max-sm:!px-3 max-sm:text-xs`}
                        onClick={() => onCopilot({ shipmentId: selected.id })}
                      >
                        Hỏi GFL AI về lô hàng
                      </Button>
                    )}
                    <Button
                      className={`${button} max-sm:!px-3 max-sm:text-xs`}
                      onClick={() =>
                        // Opening a shipment's monitoring also subscribes the caller (idempotent).
                        void action(async () => {
                          const linked =
                            monitors.find((m) => m.shipment_id === selected.id) ??
                            (await api<any>("operations/monitoring", "POST", {
                              shipmentId: selected.id,
                            }));
                          notifyOperationsChanged();
                          onNavigate?.("watchlist", linked.id);
                        })
                      }
                    >
                      Mở theo dõi lô hàng
                    </Button>
                  </ActionBar>
                </div>
                <ShipmentTrackingPanel
                  key={selected.id}
                  shipment={selected}
                  onShipmentChanged={trackingChanged}
                />
                <div className="divide-y divide-slate-100 border-t border-slate-100">
                {/* Collapsed per shipment (key); stays open across saves of the same shipment. */}
                <Disclosure key={selected.id} title="Cập nhật thông tin & trạng thái lô hàng">
                <form
                  key={selected.id + ":" + selected.version}
                  aria-label="Cập nhật lô hàng"
                  onChange={()=>setShipmentDirty(true)}
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const data = new FormData(e.currentTarget);
                    void action(async () => {
                      await api(`operations/shipments/${selected.id}`, "PUT", {
                        version: selected.version,
                        reference: data.get("reference"),
                        cargo: data.get("cargo"),
                        expectedEquipmentCount: data.get('expectedEquipmentCount') ? Number(data.get('expectedEquipmentCount')) : null,
                        status: data.get("status"),
                        note: data.get("note"),
                        reopen: data.get("reopen") === "on",
                        // Linked quotes keep their issued route; only manual shipments send ports.
                        ...(selected.quote_revision_id
                          ? {}
                          : { polCode: data.get("polCode"), podCode: data.get("podCode") }),
                        ...(selected.booking_id
                          ? {
                              bookingReference: data.get("bookingReference"),
                              bookingVersion: selected.booking_version,
                            }
                          : {}),
                      });
                      // Re-read in place; never re-select it if the user moved on.
                      await reloadSelected(selected.id);
                      await load();
                      void index.reload();
                    });
                  }}
                >
                  <Field label="Tên / mã lô hàng">
                    <Input
                      aria-label="Sửa mã lô hàng"
                      name="reference"
                      required
                      defaultValue={selected.reference}
                    />
                  </Field>
                  {selected.booking_id && (
                    <Field label="Mã booking đã ghi nhận">
                      <Input
                        aria-label="Sửa mã booking"
                        name="bookingReference"
                        required
                        maxLength={200}
                        defaultValue={selected.booking_reference}
                      />
                    </Field>
                  )}
                  {selected.quote_revision_id ? (
                    <p className="text-xs text-slate-600">
                      Tuyến {selected.pol_code} → {selected.pod_code} lấy theo báo giá đã phát hành, không sửa trực tiếp.
                    </p>
                  ) : (
                    <RouteFields pol={selected.pol_code} pod={selected.pod_code} />
                  )}
                  <Field label="Hàng hóa">
                    <Textarea
                      name="cargo"
                      defaultValue={selected.cargo}
                    />
                  </Field>
                  <Field label="Tổng container dự kiến · PIC xác nhận (STAFF_INPUT)" hint={`Tổng đang dùng: ${expectedEquipment(selected).count ?? 'Chưa rõ'} · ${equipmentExpectationLabel(expectedEquipment(selected).source)}. Số từ báo giá đã phát hành luôn ưu tiên; chỉnh số PIC không thay đổi bằng chứng hãng.`}>
                    <Input aria-label="Tổng container dự kiến" type="number" min={1} max={10000} step={1} name="expectedEquipmentCount" defaultValue={selected.expected_equipment_count ?? ''} />
                  </Field>
                  {expectedEquipment(selected).disagreement && <Notice tone="warning">PIC: {selected.expected_equipment_count} (STAFF_INPUT) · Báo giá đã phát hành: {expectedEquipment(selected).quoteCount}. Hai nguồn không khớp.</Notice>}
                  <Field label="Trạng thái nhân viên ghi nhận">
                    <Select
                      aria-label="Trạng thái lô hàng"
                      name="status"
                      defaultValue={selected.status}
                    >
                      {[
                        "BOOKED",
                        "IN_TRANSIT",
                        "ARRIVED",
                        "DELIVERED",
                        "COMPLETED",
                        "CANCELLED",
                      ].map((s) => (
                        <option key={s} value={s}>
                          {getLifecycleStatusMeta(s).labelVi}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="Lý do / ghi nhận">
                    <Input
                      aria-label="Ghi nhận vòng đời"
                      name="note"
                      required
                    />
                  </Field>
                  <label className="gfl-check flex text-sm">
                    <Input type="checkbox" name="reopen" />
                    Xác nhận mở lại nếu đã đóng
                  </label>
                  <Button disabled={busy} className={button}>
                    Lưu trạng thái
                  </Button>
                </form>
                </Disclosure>
                {selected.quote_snapshot && (
                  <Disclosure title="Các mốc theo nguồn báo giá đã lưu">
                    {buildDeadlineTimeline(
                      selected.quote_snapshot.evidence.schedule,
                      selected.quote_snapshot.evidence.offer,
                    ).map((e) => (
                      <p key={e.key + e.at} className="text-xs py-1">
                        {e.labelVi} · {e.at} ·{" "}
                        {e.isPast ? "Mốc lịch sử" : "Theo nguồn đã lưu"}
                      </p>
                    ))}
                  </Disclosure>
                )}
                <Disclosure title="Lịch sử vòng đời" count={selected.events.length}>
                  {selected.events.map((e: any) => (
                    <p key={e.id} className="text-xs py-1">
                      {new Date(e.created_at).toLocaleString("vi-VN")} ·{" "}
                      {e.actor || "TEST fixture"} ·{" "}
                      {getLifecycleStatusMeta(e.snapshot.status).labelVi} ·{" "}
                      {e.note}{" "}
                      {e.snapshot.previous_pod_code
                        ? `· Tuyến ${e.snapshot.previous_pol_code} → ${e.snapshot.previous_pod_code} đổi thành ${e.snapshot.pol_code} → ${e.snapshot.pod_code} `
                        : ""}
                      {e.snapshot.previous_booking_reference &&
                      e.snapshot.previous_booking_reference !==
                        e.snapshot.booking_reference
                        ? `· Booking ${e.snapshot.previous_booking_reference} → ${e.snapshot.booking_reference}`
                        : e.snapshot.booking_reference
                          ? `· Booking ${e.snapshot.booking_reference}`
                          : ""}
                    </p>
                  ))}
                </Disclosure>
                </div>
              </section>
            ) : (
              <EmptyState
                title={
                  busy ? "Đang tải lô hàng…" : "Chọn hoặc ghi nhận lô hàng"
                }
                description="Chi tiết, liên kết báo giá và lịch sử vòng đời hiển thị tại đây. Dùng biểu mẫu phía trên để ghi nhận lô hàng độc lập."
              />
            )
            }
          />
      </>
    </AppPage>
  );
}
