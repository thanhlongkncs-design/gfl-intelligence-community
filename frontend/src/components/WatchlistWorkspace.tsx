import { RouteWatchEditor } from "./RouteWatchEditor";
import { formatRouteWatchBuyingRate, ROUTE_WATCH_LIVE_NOTICE_VI, ROUTE_WATCH_MODES, routeWatchRuleFromBaseline, routeWatchSummary, type RouteWatchMatch } from "@shared/routeWatch";
import { formatViDateTime } from "@shared/intelligence";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Plus, Search, Bell } from "lucide-react";
import {
  operationalLabel,
  operationalSourceLabel,
  businessText,
  monitoringCounts,
} from "@shared/operationalPresentation";
import { summarizeShipmentSituation } from "@shared/trackingPresentation";
import type { OperationalRequest, OperationalCopilotRefs } from "@shared/operations";
import type { ModuleId, ScheduleOption } from "@shared/types";
import { api, monitorBaselineForUpdate, notifyOperationsChanged, setRecordVisibility } from "../api/operationsApi";
import { setWatchState } from "../useWatches";
import { ShipmentSituationCard } from "./ShipmentTimeline";
import { TrackingSummaryUnavailable, useShipmentIndex } from "./ShipmentIndex";
import { PortPicker } from "./PortPicker";
import { WatchSettingsForm, WatchMonitoringSummary } from "./WatchButton";
import { formatWatchDuration, resolveWatchSettings } from "@shared/watchSettings";
import { AppPage, ListDetail, StatusBadge, type Tone } from "./layout";
import { Button, Disclosure, EmptyState, Field, FieldRow, Input, Notice, PageHeader, Select, VisibilityFilter, useNow, DeleteRestoreButton } from "./ui";

const button = "gfl-button-secondary";
type Filter = "active" | "attention" | "paused" | "history";
const KIND_LABEL: Record<string, string> = {
  SHIPMENT: "Lô hàng",
  ITINERARY: "Chuyến tàu",
  ROUTE_REQUIREMENT: "Điều kiện tuyến",
};
const STATE_BADGE: Record<string, { tone: Tone; label: string }> = {
  ACTIVE: { tone: "ok", label: "Đang theo dõi" },
  PAUSED: { tone: "warn", label: "Tạm dừng" },
  CLOSED: { tone: "neutral", label: "Đã bỏ theo dõi" },
};
const titleOf = (m: any) =>
  m.shipment_reference || m.baseline?.vesselName || "Theo dõi tuyến";
const PAGE = 100;

/**
 * Theo dõi & Cảnh báo: the signed-in user's watches. The default view lists only what is
 * still watched (open alerts first); unwatched items live under "Lịch sử" and can be
 * watched again. All state changes are the caller's own subscription (never shared).
 */
export function WatchlistWorkspace({
  monitors,
  alerts,
  refresh,
  dataKind,
  onNavigate,
  onInspectSchedule,
  onCopilot,
}: {
  monitors: any[];
  alerts: any[];
  refresh: () => Promise<void>;
  dataKind?: string;
  onNavigate?: (module: ModuleId, id?: string) => void;
  onInspectSchedule?: (match: RouteWatchMatch) => void;
  onCopilot?: (refs: OperationalCopilotRefs, open?: boolean) => void;
}) {
  const now = useNow();
  const index = useShipmentIndex({ limit: 1, withSummaries: false });
  const [filter, setFilter] = useState<Filter>("active");
  const [hiddenHistory, setHiddenHistory] = useState(false);
  const [query, setQuery] = useState(""),
    [kind, setKind] = useState("");
  const [rows, setRows] = useState<any[]>([]);
  const [shown, setShown] = useState(PAGE);
  const [hasMore, setHasMore] = useState(false);
  const [counts, setCounts] = useState({ active: 0, paused: 0, closed: 0, hidden: 0, attention: 0 });
  const [selectId, setSelectId] = useState<string | null>(null);
  const [extra, setExtra] = useState<any>(null); // the selected watch when it is on neither list
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [undo, setUndo] = useState<{ ids: string[]; label: string } | null>(null);
  const [history, setHistory] = useState<any>(null);
  const [livePlan, setLivePlan] = useState<any>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState(""),
    [info, setInfo] = useState(""),
    [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadCounts = useCallback(
    () => api<typeof counts>("operations/monitoring/counts").then((c) => mounted.current && setCounts(c)),
    [],
  );
  // The visible list is read from the server (filters, search and paging happen there), so it stays
  // navigable however many watches there are: "Tải thêm" appends the next page. A refresh re-reads
  // everything already loaded, so loaded pages never collapse.
  const rowsSeq = useRef(0);
  const loadRows = useCallback(async () => {
    // Only the newest request may update the list: a slow answer for an older search/filter is dropped.
    const seq = ++rowsSeq.current;
    const base = `operations/monitoring?view=${filter === "history" ? "history" : "active"}${
      filter === "attention" || filter === "paused" ? `&filter=${filter}` : ""
    }${filter === 'history' ? `&visibility=${hiddenHistory ? 'hidden' : 'visible'}` : ''}${query.trim() ? `&q=${encodeURIComponent(query.trim())}` : ""}${kind ? `&kind=${kind}` : ""}`;
    const out: any[] = [];
    let more = true;
    while (out.length < shown) {
      const take = Math.min(PAGE, shown - out.length);
      const page = await api<any[]>(`${base}&limit=${take}&offset=${out.length}`);
      if (seq !== rowsSeq.current) return;
      out.push(...page);
      if (page.length < take) {
        more = false;
        break;
      }
    }
    if (!mounted.current || seq !== rowsSeq.current) return;
    setRows(out);
    setHasMore(more);
  }, [filter, hiddenHistory, query, kind, shown]);
  // A save can finish after navigation. Refresh the view currently on screen,
  // never the filter captured when the action began.
  const loadCurrentRows = useRef(loadRows);
  useLayoutEffect(() => {
    loadCurrentRows.current = loadRows;
    ++rowsSeq.current;
  }, [loadRows]);
  useEffect(() => setShown(PAGE), [filter, hiddenHistory, query, kind]);
  useEffect(() => {
    void loadCounts().catch(() => {});
  }, [monitors, alerts, loadCounts]);
  useEffect(() => {
    const timer = setTimeout(() => void loadRows().catch((e) => setError(e.message)), 200);
    return () => clearTimeout(timer);
  }, [loadRows, monitors]);

  const monitor =
    [...rows, ...monitors].find((m) => m.id === selectId) ??
    (extra?.id === selectId ? extra : null);

  // Deep link (#monitor=id) and first selection: a watch that is on no list is read directly.
  const select = (m: any | null, replaceUrl = true) => {
    setSelectId(m?.id ?? null);
    setHistory(null);
    setLivePlan(null);
    if (m && replaceUrl) window.history.replaceState(null, "", `#monitor=${m.id}`);
  };
  useEffect(() => {
    const wanted = new URLSearchParams(location.hash.slice(1)).get("monitor");
    if (selectId) return;
    if (wanted) {
      const known = monitors.find((m) => m.id === wanted);
      if (known) return select(known, false);
      void api<any>(`operations/monitoring/${wanted}`)
        .then((m) => {
          if (new URLSearchParams(location.hash.slice(1)).get('monitor') !== wanted) return;
          setExtra(m);
          if (m.state === "CLOSED") {
            setFilter("history");
            setHiddenHistory(Boolean(m.hidden)); // the personal list this closed watch is in
          }
          select(m, false);
        })
        .catch(() => setError("Không tìm thấy mục theo dõi đã chọn."));
    } else if (rows.length) select(rows[0], false);
  }, [monitors, rows, selectId]);
  useEffect(() => {
    onCopilot?.(monitor ? { monitorId: monitor.id } : {}, false);
  }, [monitor?.id]);

  // Evidence of the selected watch: poll while visible so worker results appear without reload.
  // Preference changes also invalidate the personal projection; an older in-flight read is dropped.
  const historySettingsKey = JSON.stringify(monitor?.settings);
  useEffect(() => {
    setHistory(null);
    if (!selectId) return;
    let active = true,
      fetching = false,
      previous = "";
    const load = () => {
      if (document.hidden || fetching) return;
      fetching = true;
      return api<any>(`operations/monitoring/${selectId}/history`)
        .then((h) => {
          if (!active) return;
          setHistory(h);
          const signature = JSON.stringify([
            h.observations?.[0]?.id,
            h.alerts?.map((a: any) => [a.id, a.version, a.state]),
          ]);
          if (previous && previous !== signature) notifyOperationsChanged();
          previous = signature;
        })
        .catch((e) => active && setError(e.message))
        .finally(() => {
          fetching = false;
        });
    };
    void load();
    const timer = setInterval(load, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [selectId, historySettingsKey]);

  const monitorShipmentId: string | undefined = monitor?.shipment_id;
  useEffect(() => {
    if (monitorShipmentId) index.ensureSummaries([monitorShipmentId]);
  }, [monitorShipmentId]);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), 8000);
    return () => clearTimeout(timer);
  }, [undo]);

  const action = async (fn: () => Promise<void>, propagate = false) => {
    setError("");
    setInfo("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
      if (propagate) throw e;
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const reload = async () => {
    await refresh();
    await loadCounts();
    await loadCurrentRows.current();
  };
  const changeState = (m: any, state: "ACTIVE" | "PAUSED" | "CLOSED") =>
    action(async () => {
      const next = await setWatchState(m.id, state);
      setExtra(next);
      await reload();
      if (state === "CLOSED") setUndo({ ids: [m.id], label: `Đã bỏ theo dõi “${titleOf(m)}”.` });
    });
  const bulk = (action_: "PAUSE" | "RESUME" | "UNWATCH") =>
    action(async () => {
      const ids = [...picked];
      const r = await api<{ ids: string[] }>("operations/monitoring/bulk", "POST", { ids, action: action_ });
      setPicked(new Set());
      setPicking(false);
      await reload();
      if (action_ === "UNWATCH" && r.ids.length)
        setUndo({ ids: r.ids, label: `Đã bỏ theo dõi ${r.ids.length} mục.` });
    });
  const undoUnwatch = () =>
    action(async () => {
      if (!undo) return;
      await api("operations/monitoring/bulk", "POST", { ids: undo.ids, action: "RESUME" });
      setUndo(null);
      await reload();
    });

  const chip = (id: Filter, label: string, n: number) => (
    <Button aria-pressed={filter === id} onClick={() => changeView(id)}>
      {label} <span className="text-slate-500">{n}</span>
    </Button>
  );
  const changeView = (next:Filter, hidden=hiddenHistory) => {
    if (next === filter && hidden === hiddenHistory) return;
    ++rowsSeq.current;setRows([]);setExtra(null);select(null);setPicked(new Set());
    window.history.replaceState(null,'',location.pathname+location.search);
    setHiddenHistory(hidden);setFilter(next);
  };
  const changeVisibility = (ids:string[]) => action(async()=>{
    const at=location.hash;
    await setRecordVisibility('WATCH',ids,!hiddenHistory);
    if(!mounted.current || location.hash!==at)return;
    ++rowsSeq.current;setRows([]);
    select(null);setExtra(null);setPicked(new Set());
    window.history.replaceState(null,'',location.pathname+location.search);
    await reload();setInfo(hiddenHistory ? 'Đã khôi phục vào Lịch sử của bạn.' : 'Đã xóa khỏi Lịch sử của bạn; bằng chứng dùng chung vẫn được giữ.');
  });
  const shipmentSituation = monitorShipmentId ? index.summaries[monitorShipmentId] : undefined;
  const lastJob = history?.jobs?.[0];
  const personalAlerts = (history?.alerts || []).filter((a: any) => a.matches_preferences !== false);
  const auditAlerts = (history?.alerts || []).filter((a: any) => a.matches_preferences === false);
  const openAlerts = personalAlerts.filter((a: any) => a.state !== "RESOLVED" && a.baseline_version === monitor?.version);
  const canCheck = monitor && monitor.state === "ACTIVE";
  const { actionable: actionableAlerts } = monitoringCounts(monitors, alerts);

  const list = (
    <div className="gfl-list-pane" data-testid="watch-list">
      <div className="gfl-index-controls">
        <label className="relative block">
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
          <Input
            aria-label="Tìm theo dõi"
            placeholder="Tàu, chuyến, cảng, khách hàng"
            className="!pl-8"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div className="flex gap-2">
          <Select aria-label="Loại theo dõi" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">Mọi loại</option>
            {Object.entries(KIND_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
          <Button
            className={`${button} gfl-button-sm shrink-0`}
            aria-pressed={picking}
            onClick={() => {
              setPicking(!picking);
              setPicked(new Set());
            }}
          >
            Chọn nhiều
          </Button>
        </div>
        {picking && (
          <div className="flex flex-wrap items-center gap-2 text-xs" role="group" aria-label="Thao tác hàng loạt">
            {filter === 'history' && <Button variant="secondary" disabled={busy || !picked.size} onClick={()=>void changeVisibility([...picked])}>{hiddenHistory ? 'Khôi phục đã chọn' : 'Xóa đã chọn'}</Button>}
            <label className="gfl-check flex">
              <input
                type="checkbox"
                aria-label="Chọn tất cả"
                checked={rows.length > 0 && picked.size === rows.length}
                onChange={(e) => setPicked(e.target.checked ? new Set(rows.map((m) => m.id)) : new Set())}
              />
              Đã chọn {picked.size}
            </label>
            {filter === "history" ? (
              <Button className={`${button} gfl-button-sm`} disabled={!picked.size || busy} onClick={() => bulk("RESUME")}>
                Theo dõi lại
              </Button>
            ) : (
              <>
                <Button className={`${button} gfl-button-sm`} disabled={!picked.size || busy} onClick={() => bulk("PAUSE")}>
                  Tạm dừng
                </Button>
                <Button className={`${button} gfl-button-sm`} disabled={!picked.size || busy} onClick={() => bulk("RESUME")}>
                  Tiếp tục
                </Button>
                <Button className={`${button} gfl-button-sm`} disabled={!picked.size || busy} onClick={() => bulk("UNWATCH")}>
                  Bỏ theo dõi
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      <nav className="gfl-scroll space-y-2" aria-label="Danh sách theo dõi">
        {rows.length === 0 && (
          <p className="px-1 py-3 text-xs text-slate-500">
            {busy
              ? "Đang tải…"
              : filter === "history"
                ? "Chưa có mục nào đã bỏ theo dõi."
                : query.trim() || kind || filter !== "active"
                  ? "Không có mục khớp bộ lọc."
                  : "Chưa theo dõi mục nào. Lưu một phương án từ trang Tìm phương án hoặc thêm điều kiện tuyến."}
          </p>
        )}
        {rows.map((m) => (
          <div key={m.id} className="flex items-stretch gap-2">
            {picking && (
              <input
                type="checkbox"
                aria-label={`Chọn ${titleOf(m)}`}
                checked={picked.has(m.id)}
                onChange={(e) => {
                  const next = new Set(picked);
                  e.target.checked ? next.add(m.id) : next.delete(m.id);
                  setPicked(next);
                }}
              />
            )}
            <Button
              disabled={busy}
              data-testid={`monitor-${m.id}`}
              className="gfl-record min-w-0 flex-1"
              aria-current={selectId === m.id ? true : undefined}
              onClick={() => select(m)}
            >
              <span className="flex items-start justify-between gap-2">
                <span className="min-w-0 break-words font-semibold">{titleOf(m)}</span>
                <span className="flex shrink-0 gap-1">
                  {m.has_open_alert && <StatusBadge tone="danger">Cảnh báo</StatusBadge>}
                  {m.state !== "ACTIVE" && (
                    <StatusBadge tone={STATE_BADGE[m.state]?.tone}>{STATE_BADGE[m.state]?.label}</StatusBadge>
                  )}
                </span>
              </span>
              <span className="block text-xs text-slate-600">
                {m.baseline?.polCode} → {m.baseline?.podCode}
                {m.baseline?.voyage ? ` · ${m.baseline.voyage}` : ""}
              </span>
              {m.baseline?.rule && <span className="block truncate text-xs text-slate-600">
                {ROUTE_WATCH_MODES[routeWatchRuleFromBaseline(m.baseline).mode].label} · {formatWatchDuration(resolveWatchSettings(m.settings).intervalMinutes)}
              </span>}
              <span className="block text-xs text-slate-500">
                {KIND_LABEL[m.target_kind] || m.target_kind}
                {m.customer_name ? ` · ${m.customer_name}` : ""}
                {m.data_kind !== dataKind ? ` · ${m.data_kind}` : ""}
              </span>
            </Button>
          </div>
        ))}
        {hasMore && (
          <Button className={`${button} gfl-button-sm w-full`} disabled={busy} onClick={() => setShown(shown + PAGE)}>
            Tải thêm
          </Button>
        )}
      </nav>
    </div>
  );

  const detail = monitor ? (
    <section data-testid="monitor-detail" className="gfl-card space-y-4 min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-semibold text-lg break-words">{titleOf(monitor)}</h2>
          <p className="text-xs text-slate-600">
            {monitor.data_kind} · {operationalLabel(monitor.state)} · {monitor.baseline?.polCode} →{" "}
            {monitor.baseline?.podCode}
          </p>
          <div className="mt-1 flex flex-wrap gap-1">
            <StatusBadge tone={STATE_BADGE[monitor.state]?.tone}>{STATE_BADGE[monitor.state]?.label}</StatusBadge>
            <StatusBadge>{KIND_LABEL[monitor.target_kind] || monitor.target_kind}</StatusBadge>
            {monitor.subscriber_count > 1 && (
              <StatusBadge title="Số người đang theo dõi mục này">{monitor.subscriber_count} người theo dõi</StatusBadge>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {monitor.data_kind === "LIVE" && monitor.baseline.rule ? null : monitor.data_kind === "LIVE" ? (
            <Button
              className={button}
              disabled={busy || !canCheck}
              onClick={() =>
                void action(async () => {
                  const r = await api<any>(`operations/monitoring/${monitor.id}/live-check`, "POST", { confirm: false });
                  setLivePlan(r.plan);
                })
              }
            >
              Kiểm tra lịch LIVE…
            </Button>
          ) : (
            <Button
              className={button}
              disabled={busy || !canCheck}
              onClick={() =>
                void action(async () => {
                  await api(`operations/monitoring/${monitor.id}/check`, "POST", { requestKey: crypto.randomUUID() });
                  setHistory(await api(`operations/monitoring/${monitor.id}/history`));
                })
              }
            >
              {monitor.baseline.rule ? "Kiểm tra ngay" : "Kiểm tra lịch đã lưu"}
            </Button>
          )}
          {monitor.state === "ACTIVE" && (
            <Button className={button} disabled={busy} onClick={() => void changeState(monitor, "PAUSED")}>
              Tạm dừng
            </Button>
          )}
          {monitor.state === "PAUSED" && (
            <Button className={button} disabled={busy} onClick={() => void changeState(monitor, "ACTIVE")}>
              Tiếp tục
            </Button>
          )}
          {monitor.state !== "CLOSED" ? (
            <Button
              className={button}
              disabled={busy}
              title="Bỏ khỏi danh sách đang theo dõi; vẫn xem lại được trong Lịch sử"
              onClick={() => void changeState(monitor, "CLOSED")}
            >
              Bỏ theo dõi
            </Button>
          ) : (
            <Button className="gfl-button-primary" disabled={busy} onClick={() => void changeState(monitor, "ACTIVE")}>
              Theo dõi lại
            </Button>
          )}
          {monitor.shipment_id && onNavigate && (
            <Button className={button} onClick={() => onNavigate("tracking", monitor.shipment_id)}>
              Mở lô hàng
            </Button>
          )}
          {onCopilot && (
            <Button variant="ai" type="button" className={button} onClick={() => onCopilot({ monitorId: monitor.id })}>
              Hỏi GFL AI về theo dõi
            </Button>
          )}
        </div>
      </div>
      {livePlan && (
        <Notice
          tone={livePlan.unsupportedVi ? "warning" : "info"}
          title={
            livePlan.unsupportedVi
              ? "Chưa kiểm tra LIVE được"
              : `Tốn ${livePlan.quotaCost} lượt Schedules API (nếu chưa có trong bộ nhớ đệm)`
          }
          action={
            !livePlan.unsupportedVi && (
              <Button
                className={button}
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    setLivePlan(null);
                    await api(`operations/monitoring/${monitor.id}/live-check`, "POST", { confirm: true });
                    setHistory(await api(`operations/monitoring/${monitor.id}/history`));
                  })
                }
              >
                Xác nhận kiểm tra
              </Button>
            )
          }
        >
          {livePlan.unsupportedVi ||
            `Dịch vụ ${livePlan.carrierServiceCode} · còn ${livePlan.quota?.remainingLast24h ?? "?"}/${livePlan.quota?.dailyLimit ?? "?"} lượt trong 24 giờ. Kết quả được lưu vào lịch sử (nguồn LIVE).`}
        </Notice>
      )}
      <div data-testid="monitor-live-check" hidden={monitor.data_kind !== "LIVE"} />
      {monitor.shipment_id && index.summariesError && (
        <TrackingSummaryUnavailable
          error={index.summariesError}
          onRetry={() => void index.refreshSummaries([monitor.shipment_id])}
        />
      )}
      {monitor.shipment_id && shipmentSituation && (
        <div className="rounded-xl border border-slate-200 p-3 space-y-2" data-testid="monitor-shipment-situation">
          <div className="text-xs font-semibold text-slate-700">Tình hình T&T của lô hàng</div>
          <ShipmentSituationCard variant="compact" view={summarizeShipmentSituation(shipmentSituation.situation, now)} />
        </div>
      )}
      <Notice>
        {monitor.data_kind} · {operationalSourceLabel(monitor.source)} · phiên bản mốc {monitor.version}. Kết quả MOCK
        không xác nhận sự kiện hãng tàu.
      </Notice>
      {monitor.data_kind === "LIVE" && monitor.baseline.rule
        ? <Notice tone="warning">{ROUTE_WATCH_LIVE_NOTICE_VI}</Notice>
        : <WatchHealth monitor={monitor} />}
      {monitor.target_kind === "ROUTE_REQUIREMENT" && monitor.baseline.rule && (() => {
        const last = monitor.watch_state?.smartRoute;
        const current = last?.version === monitor.version ? last : monitor.baseline.smartInitial;
        const rule = routeWatchRuleFromBaseline(monitor.baseline);
        const matches: RouteWatchMatch[] = current?.matches ?? (current?.sailings as ScheduleOption[] | undefined)?.map((schedule) => ({ schedule })) ?? [];
        return <section className="gfl-card space-y-2 text-sm">
          <h3 className="font-semibold">{rule.mode === "ALL_NEW" ? "Chuyến trên tuyến" : "Chuyến phù hợp"} ({matches.length})</h3>
          <p className="text-xs text-slate-600">{ROUTE_WATCH_MODES[rule.mode].label}{rule.mode === "MATCH_NEW" ? ` · ${routeWatchSummary(rule)}` : ""}</p>
          {Boolean(current?.unknownCount) && <p className="text-xs text-slate-600">{current.unknownCount} chuyến còn thiếu dữ liệu để đối chiếu.</p>}
          {matches.length ? <ul className="divide-y divide-slate-100">{matches.map(({ schedule: s, rate }) => <li className="py-2" key={`${s.carrierCode}:${s.id}`}>
            <span className="font-medium">{s.vesselName} {s.voyageNumber}</span>
            <span className="block text-xs text-slate-600">{s.carrierName} · {formatViDateTime(s.etd)} → {formatViDateTime(s.eta)}{s.transitDays != null ? ` · Transit ${s.transitDays} ngày` : ""}</span>
            {rate && <span className="block text-xs text-slate-700">{formatRouteWatchBuyingRate(rate)}</span>}
            {onInspectSchedule && <Button type="button" variant="ghost" onClick={() => onInspectSchedule({ schedule: s, rate })}>Xem chi tiết chuyến</Button>}
          </li>)}</ul> : <p className="text-slate-600">{dataKind === "LIVE" ? "Chưa hỗ trợ tìm chuyến tự động từ LIVE." : "Chưa có chuyến đáp ứng điều kiện."}</p>}
        </section>;
      })()}
      {monitor.state === 'CLOSED' && <DeleteRestoreButton hidden={hiddenHistory} disabled={busy} onClick={()=>void changeVisibility([monitor.id])} />}
      {lastJob && (
        <div role="status" className="text-xs">
          Lần kiểm tra: {operationalLabel(lastJob.state)} · {lastJob.attempts} lượt kiểm tra
          {lastJob.error ? " · Nguồn chưa phản hồi đầy đủ, có thể thử lại." : ""}
        </div>
      )}

      {personalAlerts.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-semibold text-sm">
            Cảnh báo & thao tác nhân viên
            {openAlerts.length > 0 && <span className="font-normal text-slate-500"> · {openAlerts.length} cần xử lý</span>}
          </h3>
          {personalAlerts.map((a: any) => (
            <div key={a.id} data-testid="shipping-alert" className="rounded-lg border p-3 space-y-2 text-sm">
              <p>
                {businessText(a.result.summaryVi)} · {operationalLabel(a.state)}{" "}
                {a.baseline_version !== monitor.version ? "· Mốc lịch sử" : ""}
              </p>
              {a.result.match && onInspectSchedule && <Button type="button" variant="ghost" onClick={() => onInspectSchedule(a.result.match)}>Xem chuyến trong cảnh báo</Button>}
              {onCopilot && (
                <Button variant="ai" type="button" className={button} onClick={() => onCopilot({ alertId: a.id })}>
                  Hỏi GFL AI về cảnh báo
                </Button>
              )}
              <AlertActionForm
                alert={a}
                onSaved={async () => {
                  setHistory(await api(`operations/monitoring/${monitor.id}/history`));
                  await reload();
                }}
              />
              {a.actions.map((x: any) => (
                <p key={x.id} className="text-xs">
                  {x.actor} · {operationalLabel(x.state)} · {x.note}
                </p>
              ))}
            </div>
          ))}
        </div>
      )}
      {auditAlerts.length > 0 && (
        <Disclosure title="Lịch sử cảnh báo chung · Ngoài lựa chọn của tôi" data-testid="shared-alert-history">
          <p className="text-xs text-slate-500">Bằng chứng dùng chung được giữ để tra cứu; không tính vào cảnh báo cần xử lý của bạn.</p>
          {auditAlerts.map((a: any) => (
            <div key={a.id} className="rounded-lg border p-3 space-y-2 text-sm">
              <p>{businessText(a.result.summaryVi)} · {operationalLabel(a.state)}{a.baseline_version !== monitor.version ? " · Mốc lịch sử" : ""}</p>
              {a.actions.map((x: any) => (
                <p key={x.id} className="text-xs">{x.actor} · {operationalLabel(x.state)} · {x.note}</p>
              ))}
            </div>
          ))}
        </Disclosure>
      )}
      {history?.observations?.length > 0 ? (
        <div className="space-y-2">
          <h3 className="font-semibold text-sm">Quan sát đã lưu</h3>
          {history.observations.map((o: any) => (
            <div key={o.id} data-testid="observation" className="rounded-lg border p-3 text-sm">
              <strong>{operationalLabel(o.result.status)}</strong> · {businessText(o.result.summaryVi)}
              <p className="text-xs">
                {operationalSourceLabel(o.source_mode)} · phiên bản mốc {o.baseline_version} ·{" "}
                {new Date(o.created_at).toLocaleString("vi-VN")}
              </p>
            </div>
          ))}
          {onCopilot && (
            <Button variant="ai" type="button" className={button} onClick={() => onCopilot({ observationId: history.observations[0].id })}>
              Hỏi GFL AI về quan sát này
            </Button>
          )}
        </div>
      ) : (
        history && (
          <EmptyState
            title="Chưa có lần kiểm tra nào"
            description={canCheck ? "Bấm “Kiểm tra” để so sánh với lịch hiện có." : "Tiếp tục theo dõi để kiểm tra."}
          />
        )
      )}

      {monitor.state !== "CLOSED" && !monitor.baseline.rule && (
        <Disclosure title={<span className="inline-flex items-center gap-1.5" title="Cài đặt theo dõi" aria-label="Cài đặt theo dõi"><Bell className="h-3.5 w-3.5" aria-hidden />Cài đặt theo dõi của tôi</span>} data-testid="watch-settings">
          <div className="gfl-readable">
            <WatchSettingsForm
              key={monitor.id + ":" + JSON.stringify(monitor.settings)}
              initial={monitor.settings}
              monitoring={monitor.monitoring}
              canWatchPrice={Boolean(monitor.baseline?.request)}
              submitLabel="Lưu cài đặt"
              busy={busy}
              onSubmit={(patch) =>
                action(async () => {
                  const m = await api<any>(`operations/monitoring/${monitor.id}/subscription`, "PATCH", { settings: patch });
                  setExtra(m);
                  await reload();
                  setInfo("Đã lưu cài đặt theo dõi của bạn (không ảnh hưởng người khác).");
                }, true)
              }
            />
          </div>
        </Disclosure>
      )}

      {monitor.state !== "CLOSED" && monitor.target_kind === "ROUTE_REQUIREMENT" && monitor.baseline.rule && (
        <Disclosure title="Sửa theo dõi tuyến">
          <RouteWatchEditor key={monitor.id + ":" + monitor.version}
            initial={{ polCode: monitor.baseline.polCode, podCode: monitor.baseline.podCode, rule: routeWatchRuleFromBaseline(monitor.baseline) }}
            initialInterval={resolveWatchSettings(monitor.settings).intervalMinutes} live={dataKind === "LIVE"}
            onSave={async (baseline, intervalMinutes) => {
              const m = await api<any>(`operations/monitoring/${monitor.id}`, "PUT", { version: monitor.version, baseline, settings: { intervalMinutes } });
              setExtra(m);
              await reload();
              if (m.forked_from) select(m);
            }}
          />
        </Disclosure>
      )}
      {monitor.state !== "CLOSED" && !monitor.baseline.rule && (
        <Disclosure title="Nâng cao: sửa mốc theo dõi">
          <form
            key={monitor.id + ":" + monitor.version}
            className="gfl-readable space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              const d = new FormData(e.currentTarget);
              const b = monitorBaselineForUpdate(monitor.baseline) as Record<string, unknown>;
              const route = monitor.target_kind === "ROUTE_REQUIREMENT";
              for (const k of route
                ? ["etdFrom", "etdTo", "latestEta"]
                : ["vesselName", "vesselIMONumber", "voyage", "carrierServiceCode", "baselineEta", "baselineEtaTimezone"]) {
                const value = String(d.get(k) || "");
                if (value) b[k] = value;
                else delete b[k];
              }
              if (!route) b.vesselName ||= "";
              void action(async () => {
                const m = await api<any>(`operations/monitoring/${monitor.id}`, "PUT", { version: monitor.version, baseline: b });
                setExtra(m);
                await reload();
                if (m.forked_from) {
                  setInfo("Mốc cũ vẫn đang được người khác theo dõi/lưu, nên bạn được chuyển sang một mục theo dõi mới. Mục cũ nằm trong Lịch sử của bạn.");
                  select(m);
                }
              });
            }}
          >
            {monitor.other_subscriber_count > 0 && (
              <Notice tone="warning">
                Mốc này đang được người khác dùng. Đổi tàu, chuyến, dịch vụ hoặc ETD sẽ tạo mục theo dõi mới cho riêng bạn
                (mục cũ chuyển vào Lịch sử); chỉnh ETA/IMO của mốc chung chỉ làm được khi không ai khác đang theo dõi.
              </Notice>
            )}
            <FieldRow min="14rem">
              {(monitor.target_kind === "ROUTE_REQUIREMENT"
                ? [["etdFrom", "ETD từ"], ["etdTo", "ETD đến"], ["latestEta", "Hạn ETA tuyến"]]
                : [
                    ["vesselName", "Tàu"],
                    ["vesselIMONumber", "IMO (nếu có)"],
                    ["voyage", "Chuyến"],
                    ["carrierServiceCode", "Mã dịch vụ"],
                    ["baselineEta", "ETA đã lưu"],
                    ["baselineEtaTimezone", "Múi giờ ETA (UTC+7…)"],
                  ]
              ).map(([key, label]) => (
                <Field key={key} label={label}>
                  <Input name={key} defaultValue={monitor.baseline[key] || ""} />
                </Field>
              ))}
            </FieldRow>
            <Button className={button} disabled={busy}>
              Lưu mốc theo dõi
            </Button>
          </form>
        </Disclosure>
      )}
    </section>
  ) : (
    <EmptyState
      title={busy ? "Đang tải theo dõi…" : "Chọn hoặc thêm theo dõi"}
      description="Tình hình, cảnh báo và lịch sử kiểm tra hiển thị tại đây. Có thể thêm điều kiện tuyến khi chưa có lịch tàu."
    />
  );

  // Wide screens (container ≥ 1700px): the baseline facts sit beside the detail, not inside it.
  const rail = monitor ? (
    <section className="gfl-card space-y-2 text-sm" aria-label="Mốc theo dõi">
      <h3 className="font-semibold text-sm">Mốc theo dõi</h3>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        {(
          [
            ["Hãng", monitor.baseline?.carrierCode],
            ["Dịch vụ", monitor.baseline?.carrierServiceCode],
            ["Tàu", monitor.baseline?.vesselName],
            ["Chuyến", monitor.baseline?.voyage],
            ["ETD", monitor.baseline?.baselineEtd],
            ["ETA", monitor.baseline?.baselineEta],
            ["Kiểm tra lần cuối", monitor.last_checked_at ? new Date(monitor.last_checked_at).toLocaleString("vi-VN") : ""],
          ] as const
        )
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <React.Fragment key={k}>
              <dt className="text-slate-500">{k}</dt>
              <dd className="break-words">{v}</dd>
            </React.Fragment>
          ))}
      </dl>
    </section>
  ) : undefined;

  return (
    <AppPage>
      <PageHeader
        compact
        title="Theo dõi & Cảnh báo"
        description="Các phương án, lô hàng và điều kiện tuyến bạn đang theo dõi. Bỏ theo dõi sẽ chuyển mục vào Lịch sử, không làm đầy danh sách."
        actions={
          <>
            <Button className={`${button} gfl-button-sm`} onClick={() => setAdding(!adding)} aria-expanded={adding}>
              <Plus aria-hidden className="mr-1 inline h-3.5 w-3.5" />
              Thêm theo dõi tuyến / yêu cầu
            </Button>
            <Button className={`${button} gfl-button-sm`} disabled={busy} onClick={() => void action(reload)}>
              Làm mới dữ liệu
            </Button>
          </>
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="gfl-segmented" role="group" aria-label="Bộ lọc theo dõi">
          {chip("active", "Đang theo dõi", counts.active + counts.paused)}
          {chip("attention", "Cần xử lý", counts.attention)}
          {chip("paused", "Tạm dừng", counts.paused)}
          {chip("history", "Lịch sử", hiddenHistory ? counts.hidden : counts.closed)}
        </div>
        {filter === 'history' && <VisibilityFilter hidden={hiddenHistory} disabled={busy} onChange={hidden=>changeView('history',hidden)} />}
        <div className="flex flex-wrap items-center gap-x-3 text-xs text-slate-600" role="group" aria-label="Chỉ số">
          <span>{dataKind || "Dữ liệu vận hành"}</span>
          <span aria-hidden>·</span>
          <span>{actionableAlerts} cảnh báo cần xử lý</span>
        </div>
      </div>
      {error && (
        <div role="alert">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      {info && (
        <div role="status">
          <Notice>{info}</Notice>
        </div>
      )}
      {adding && <div className="space-y-2">
        <RouteWatchEditor initial={{ polCode: "", podCode: "", rule: { mode: "ALL_NEW" } }}
          live={dataKind === "LIVE"} onClose={() => setAdding(false)}
          onSave={async (criteria, intervalMinutes) => {
            const m = await api<any>("operations/monitoring", "POST", { targetKind: "ROUTE_REQUIREMENT", criteria, settings: { intervalMinutes } });
            setAdding(false);
            setExtra(m);
            await reload();
            setFilter("active");
            select(m);
          }}
        />
        <Disclosure title="Theo dõi một chuyến cụ thể">
          <AddWatchForm busy={busy} action={action} onSaved={async (m) => {
            setAdding(false); setExtra(m); await reload(); setFilter("active"); select(m);
          }} />
        </Disclosure>
      </div>}
      <ListDetail list={list} detail={detail} rail={rail} />
      {undo && (
        <div
          role="status"
          className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-lg bg-ink-900 px-4 py-2 text-sm text-white shadow-lg"
        >
          {undo.label}
          <button type="button" className="font-semibold text-brand-200 underline" onClick={() => void undoUnwatch()}>
            Hoàn tác
          </button>
        </div>
      )}
    </AppPage>
  );
}

/** "Thêm theo dõi tuyến / yêu cầu": a route/RFQ watch without a saved schedule (idempotent on the server). */
function AddWatchForm({
  busy,
  action,
  onSaved,
}: {
  busy: boolean;
  action: (fn: () => Promise<void>) => Promise<void>;
  onSaved: (m: any) => Promise<void>;
}) {
  const [options, setOptions] = useState<any[]>([]),
    [requests, setRequests] = useState<OperationalRequest[]>([]);
  const [pol, setPol] = useState("VNHPH"),
    [pod, setPod] = useState("DEHAM");
  useEffect(() => {
    void Promise.all([
      api<any[]>("operations/monitoring/options"),
      api<OperationalRequest[]>("operations/requests"),
    ]).then(([o, r]) => {
      setOptions(o);
      setRequests(r);
    });
  }, []);
  return (
    <form
      className="gfl-card gfl-card-compact gfl-readable space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        const d = new FormData(e.currentTarget),
          rfq = requests.find((r) => r.id === d.get("rfq")),
          picked = options.find((o) => o.id === d.get("baseline"))?.baseline;
        const { scheduleId: _s, ...baseline } = picked || {};
        void action(async () => {
          const m = await api<any>("operations/monitoring", "POST", {
            ...(rfq ? { rfqId: rfq.id } : {}),
            baseline: picked
              ? baseline
              : {
                  carrierCode: "HLCU",
                  vesselName: "",
                  polCode: rfq?.extracted.originLocode || pol,
                  podCode: rfq?.extracted.destinationLocode || pod,
                },
          });
          await onSaved(m);
        });
      }}
    >
      <FieldRow min="16rem">
        <Field label="Yêu cầu nguồn">
          <Select aria-label="Yêu cầu theo dõi" name="rfq">
            <option value="">Theo dõi lịch độc lập</option>
            {requests.map((r) => (
              <option key={r.id} value={r.id}>
                {r.companyName} · {r.subject}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Lịch TEST">
          <Select name="baseline">
            <option value="">Chưa có lịch — kiểm tra thủ công</option>
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Cảng đi (khi không chọn lịch/yêu cầu)">
          <PortPicker aria-label="Cảng đi theo dõi" value={pol} onCommit={setPol} />
        </Field>
        <Field label="Cảng đến (khi không chọn lịch/yêu cầu)">
          <PortPicker aria-label="Cảng đến theo dõi" value={pod} onCommit={setPod} />
        </Field>
      </FieldRow>
      <Button className={button} disabled={busy}>
        Lưu mục theo dõi
      </Button>
    </form>
  );
}

/** Last/next check, failure streak and the user's own price reference (what thresholds are measured against). */
function WatchHealth({ monitor }: { monitor: any }) {
  const settings = resolveWatchSettings(monitor.settings);
  const price = monitor.price_state;
  const ref = price?.reference;
  const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString("vi-VN") : "—");
  const failing = monitor.last_check_status === "FAILED";
  return (
    <div className="space-y-1 rounded-lg border border-slate-200 p-3 text-xs" data-testid="watch-health">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-slate-700">Theo dõi tự động</span>
        {failing ? (
          <StatusBadge tone="danger" title={`Mã lỗi: ${monitor.last_error_code || "?"}`}>
            Kiểm tra lỗi ×{monitor.consecutive_failures}
          </StatusBadge>
        ) : monitor.last_check_status === "OK" ? (
          <StatusBadge tone="ok">Kiểm tra ổn</StatusBadge>
        ) : (
          <StatusBadge>Chưa kiểm tra</StatusBadge>
        )}
      </div>
      <p className="text-slate-600">
        Kiểm tra gần nhất: {when(monitor.last_checked_at)} · Lượt dự kiến: {monitor.state === "ACTIVE" ? when(monitor.next_check_at) : "đang tạm dừng"}
      </p>
      <WatchMonitoringSummary monitoring={monitor.monitoring} requested={settings.intervalMinutes} />
      {Object.entries((monitor.watch_state?.limitations || {}) as Record<string, string>).map(([facet, text]) => (
        <p key={facet} className="text-slate-600" data-testid={`watch-limitation-${facet}`}>
          Chưa theo dõi được ({facet === "price" ? "giá" : facet === "itinerary" ? "tàu/chuyến và hạn chót" : facet === "deadlines" ? "hạn chót" : "lịch"}): {text}
        </p>
      ))}
      {monitor.watch_state?.deadlinesUnverified && (
        <p className="text-amber-800" data-testid="watch-deadlines-unverified">
          Hạn chót cuối cùng hãng công bố{monitor.watch_state.deadlinesUnverified.lastVerifiedAt ? ` (xác nhận ${when(monitor.watch_state.deadlinesUnverified.lastVerifiedAt)})` : ""} cần xác nhận lại: chưa xác định chắc chắn được chuyến đang theo dõi, nên đã tạm dừng nhắc hạn chót cho đến khi hãng xác nhận lại.
        </p>
      )}
      {failing && (
        <p className="text-amber-800">
          Lần kiểm tra gần nhất không thành công ({monitor.last_error_code}). Giá không bị coi là thay đổi; hệ thống thử lại ở chu kỳ sau.
        </p>
      )}
      {monitor.baseline?.request && (
        <p className="text-slate-600" data-testid="watch-price-state">
          Giá: {price?.status === "AVAILABLE" && ref
            ? `tham chiếu ${Math.round((ref.subtotal || ref.sea || 0) * 100) / 100} ${ref.currency}/container (báo khi lệch ≥ ${settings.priceThresholdPct}%, chỉ mang tính tham khảo)`
            : price?.status === "UNAVAILABLE"
              ? "hãng không còn chào giá"
              : "chưa có giá — sẽ báo khi hãng chào giá"}
        </p>
      )}
    </div>
  );
}

function AlertActionForm({
  alert,
  onSaved,
}: {
  alert: any;
  onSaved: () => Promise<void>;
}) {
  const [draft, setDraft] = useState({
    version: alert.version,
    state: alert.state,
    note: "",
  });
  const [saving, setSaving] = useState(false),
    [error, setError] = useState("");
  return (
    <form
      className="flex flex-wrap gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        setError("");
        try {
          const row = await api<any>(
            `operations/alerts/${alert.id}`,
            "PUT",
            draft,
          );
          setDraft({ version: row.version, state: row.state, note: "" });
          await onSaved();
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setSaving(false);
        }
      }}
    >
      {draft.version !== alert.version && (
        <Notice
          tone="warning"
          action={
            <Button
              type="button"
              className={button}
              onClick={() => {
                if (
                  draft.note &&
                  !confirm("Bỏ ghi chú chưa lưu và tải bản cảnh báo mới?")
                )
                  return;
                setDraft({
                  version: alert.version,
                  state: alert.state,
                  note: "",
                });
                setError("");
              }}
            >
              Tải bản cảnh báo mới
            </Button>
          }
        >
          Cảnh báo đã được cập nhật bởi phiên khác. Bản đang sửa vẫn được giữ
          nguyên.
        </Notice>
      )}
      {error && (
        <div role="alert">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      <Select
        aria-label="Trạng thái xử lý cảnh báo"
        name="state"
        value={draft.state}
        onChange={(e) => setDraft({ ...draft, state: e.target.value })}
      >
        <option value="OPEN">{operationalLabel("OPEN")}</option>
        <option value="REVIEWED">{operationalLabel("REVIEWED")}</option>
        <option value="RESOLVED">Đã xử lý</option>
      </Select>
      <Input
        name="note"
        aria-label="Ghi chú cảnh báo"
        required
        value={draft.note}
        onChange={(e) => setDraft({ ...draft, note: e.target.value })}
      />
      <Button className={button} disabled={saving}>
        Lưu xử lý cảnh báo
      </Button>
    </form>
  );
}
