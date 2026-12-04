import React, { useCallback, useEffect, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { getLifecycleStatusMeta } from "@shared/oceanDomain";
import type { ShipmentSituation } from "@shared/tracking";
import {
  DEFAULT_SHIPMENT_INDEX_QUERY,
  SHIPMENT_INDEX_DEFAULT_LIMIT,
  SHIPMENT_INDEX_MAX_QUERY_LENGTH,
  SHIPMENT_SUMMARY_MAX_IDS,
  shipmentIndexParams,
  type ShipmentIndexItem,
  type ShipmentIndexPage,
  type ShipmentIndexQuery,
  type ShipmentSort,
} from "@shared/shipmentIndex";
import { api } from "../api/operationsApi";
import { ShipmentSummary, type ShipmentIdentity } from "./ShipmentSummary";
import { Button, EmptyState, Input, LoadingState, Notice, Select } from "./ui";

export type ShipmentSummaries = Record<
  string,
  { situation: ShipmentSituation }
>;
export type ShipmentIndexState = ReturnType<typeof useShipmentIndex>;

const messageOf = (e: unknown) => (e as Error).message;

/**
 * Shipment Index state: one bounded keyset list per query plus stored T&T
 * summaries for exactly the rows loaded. Responses from an older query or an
 * older summary read are dropped, so a slow request can never overwrite newer
 * state. Summaries are independent of the list: if they fail the rows stay.
 */
export function useShipmentIndex({
  enabled = true,
  limit = SHIPMENT_INDEX_DEFAULT_LIMIT,
  withSummaries = true,
}: { enabled?: boolean; limit?: number; withSummaries?: boolean } = {}) {
  const [query, setQuery] = useState<ShipmentIndexQuery>(
    DEFAULT_SHIPMENT_INDEX_QUERY,
  );
  const [items, setItems] = useState<ShipmentIndexItem[]>([]);
  const [page, setPage] = useState<
    Pick<ShipmentIndexPage, "nextCursor" | "total" | "overall">
  >({ nextCursor: null, total: null, overall: null });
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">(
    "idle",
  );
  const [error, setError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState("");
  /** Bumped by every new first-page read; older responses are ignored. */
  const generation = useRef(0);
  const current = useRef({ query, items, nextCursor: page.nextCursor });
  current.current = { query, items, nextCursor: page.nextCursor };

  const readFirst = useCallback(
    async (q: ShipmentIndexQuery, refreshSummariesWith?: string[]) => {
      const gen = ++generation.current;
      setStatus("loading");
      setError("");
      setMoreError("");
      setLoadingMore(false);
      try {
        const result = await api<ShipmentIndexPage>(
          `operations/shipments/index?${shipmentIndexParams(q, { limit })}`,
        );
        if (gen !== generation.current) return null;
        setItems(result.items);
        setPage({
          nextCursor: result.nextCursor,
          total: result.total,
          overall: result.overall,
        });
        setStatus("ready");
        // A new first page makes one fresh attempt for rows without a summary.
        setSummariesError("");
        // Stored T&T changed (refresh, save): re-read the summaries of exactly these rows.
        if (refreshSummariesWith && withSummaries)
          void readSummariesRef.current(
            [...result.items.map((i) => i.id), ...refreshSummariesWith],
            true,
          );
        return result.items;
      } catch (e) {
        if (gen !== generation.current) return null;
        // Never leave rows of another query on screen as if they matched.
        setItems([]);
        setPage({ nextCursor: null, total: null, overall: null });
        setError(messageOf(e));
        setStatus("error");
        return null;
      }
    },
    [limit, withSummaries],
  );
  useEffect(() => {
    if (enabled) void readFirst(query);
  }, [enabled, query, readFirst]);
  /**
   * Re-read the first page of the current query (after a save or an explicit refresh);
   * `summariesWith` also re-reads the stored T&T of the loaded rows plus those extra ids.
   */
  const reload = useCallback(
    (summariesWith?: string[]) => readFirst(current.current.query, summariesWith),
    [readFirst],
  );
  const loadMore = useCallback(async () => {
    const { query: q, nextCursor } = current.current;
    if (!nextCursor || loadingMore) return;
    const gen = generation.current;
    setLoadingMore(true);
    setMoreError("");
    try {
      const result = await api<ShipmentIndexPage>(
        `operations/shipments/index?${shipmentIndexParams(q, { limit, cursor: nextCursor })}`,
      );
      if (gen !== generation.current) return;
      setItems((previous) => {
        const known = new Set(previous.map((i) => i.id));
        return [...previous, ...result.items.filter((i) => !known.has(i.id))];
      });
      setPage((p) => ({ ...p, nextCursor: result.nextCursor }));
    } catch (e) {
      if (gen === generation.current) setMoreError(messageOf(e));
    } finally {
      if (gen === generation.current) setLoadingMore(false);
    }
  }, [limit, loadingMore]);

  // ---- Stored T&T summaries for the loaded rows (never calls a carrier) ----
  const [summaries, setSummaries] = useState<ShipmentSummaries>({});
  const [summariesError, setSummariesError] = useState("");
  /** Bumped when every summary must be re-read; older responses are ignored. */
  const epoch = useRef(0);
  const pending = useRef(new Set<string>());
  const readSummariesRef = useRef<(ids: string[], replace: boolean) => Promise<void>>(
    async () => {},
  );
  const readSummaries = useCallback(async (ids: string[], replace: boolean) => {
    const mine = replace ? ++epoch.current : epoch.current;
    if (replace) pending.current.clear();
    const wanted = [...new Set(ids)].filter((id) => !pending.current.has(id));
    wanted.forEach((id) => pending.current.add(id));
    const chunks: string[][] = [];
    for (let i = 0; i < wanted.length; i += SHIPMENT_SUMMARY_MAX_IDS)
      chunks.push(wanted.slice(i, i + SHIPMENT_SUMMARY_MAX_IDS));
    try {
      const parts = await Promise.all(
        chunks.map((chunk) =>
          api<ShipmentSummaries>(
            `shipments/tracking/situations?ids=${chunk.join(",")}`,
          ),
        ),
      );
      if (mine !== epoch.current) return;
      setSummaries((previous) => Object.assign({}, previous, ...parts));
      // Only a full re-read proves the outage is over; a partial read (one more page,
      // the pinned row) keeps the banner for the rows that still have no summary.
      if (replace) setSummariesError("");
    } catch (e) {
      if (mine !== epoch.current) return;
      wanted.forEach((id) => pending.current.delete(id));
      // Never keep an older summary on screen as if it were current.
      if (replace) setSummaries({});
      setSummariesError(messageOf(e));
    }
  }, []);
  readSummariesRef.current = readSummaries;
  // New rows (first page, load more) get their summaries; rows already read are not re-read.
  useEffect(() => {
    if (!withSummaries || summariesError) return;
    const missing = items
      .map((i) => i.id)
      .filter((id) => !(id in summaries) && !pending.current.has(id));
    if (missing.length) void readSummaries(missing, false);
  }, [items, summaries, summariesError, withSummaries, readSummaries]);
  /** Re-read the summaries of the rows on screen plus `extra` ids (e.g. a monitor's shipment). */
  const refreshSummaries = useCallback(
    (extra: string[] = []) =>
      readSummaries([...current.current.items.map((i) => i.id), ...extra], true),
    [readSummaries],
  );
  /** Summaries for ids outside the list (Monitoring); same store, same stale-response guard. */
  const ensureSummaries = useCallback(
    (ids: string[]) => {
      // Loaded rows belong to the list's own read, including its failed state.
      // A late selection must not silently retry that batch behind the outage banner.
      // Monitoring has no list-summary read, so it still owns every requested id.
      const missing = ids.filter(
        (id) =>
          !(id in summaries) &&
          (!withSummaries ||
            !current.current.items.some((item) => item.id === id)),
      );
      if (missing.length) void readSummaries(missing, false);
    },
    [summaries, readSummaries, withSummaries],
  );

  return {
    query,
    setQuery: (patch: Partial<ShipmentIndexQuery>) =>
      setQuery((q) => ({ ...q, ...patch })),
    resetQuery: () => setQuery(DEFAULT_SHIPMENT_INDEX_QUERY),
    items,
    total: page.total,
    overall: page.overall,
    hasMore: Boolean(page.nextCursor),
    status,
    error,
    loadingMore,
    moreError,
    reload,
    loadMore,
    summaries,
    summariesError,
    refreshSummaries,
    ensureSummaries,
  };
}

const SORT_LABELS: Record<ShipmentSort, string> = {
  created_desc: "Mới tạo nhất",
  created_asc: "Cũ nhất",
  updated_desc: "Cập nhật gần nhất",
  reference_asc: "Mã lô A → Z",
};
const LIFECYCLE_OPTIONS: { value: string; label: string }[] = [
  { value: "ALL", label: "Mọi trạng thái" },
  { value: "ACTIVE", label: "Đang theo dõi" },
  { value: "CLOSED", label: "Đã đóng" },
  ...(["BOOKED", "IN_TRANSIT", "ARRIVED", "DELIVERED", "COMPLETED", "CANCELLED"] as const).map(
    (s) => ({ value: s, label: getLifecycleStatusMeta(s).labelVi }),
  ),
];

export function TrackingSummaryUnavailable({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  return (
    <div role="alert" data-testid="tracking-summary-unavailable">
      <Notice
        tone="warning"
        title="Chưa tải được tình hình T&T"
        action={
          <Button className="gfl-button-secondary" onClick={onRetry}>
            Tải lại T&T
          </Button>
        }
      >
        {error} Danh sách lô hàng vẫn dùng được; tải lại chỉ đọc dữ liệu đã lưu,
        không gọi hãng.
      </Notice>
    </div>
  );
}

/** Memoized: typing in the search box or loading a page re-renders only rows whose data changed. */
const ShipmentRow = React.memo(function ShipmentRow({
  shipment,
  situation,
  unavailable,
  selected,
  onSelect,
  now,
  dataKind,
}: {
  shipment: ShipmentIdentity & { id: string; needs_attention?: boolean };
  situation?: ShipmentSituation;
  unavailable: boolean;
  selected: boolean;
  onSelect: (id: string) => void;
  now: number;
  dataKind?: string;
}) {
  return (
    <Button
      data-shipment-id={shipment.id}
      className="gfl-record"
      aria-current={selected ? true : undefined}
      onClick={() => onSelect(shipment.id)}
    >
      <ShipmentSummary
        shipment={shipment}
        situation={situation}
        trackingUnavailable={unavailable}
        needsAttention={Boolean(shipment.needs_attention)}
        now={now}
        dataKind={dataKind}
      />
    </Button>
  );
});

/**
 * Searchable, filterable list of shipments with stored T&T lines. The selected
 * shipment is owned by the caller (deep links resolve independently of the list),
 * so a selection outside the current results stays visible as a pinned row.
 */
export function ShipmentIndexPanel({
  index,
  selected,
  onSelect,
  now,
  dataKind,
}: {
  index: ShipmentIndexState;
  selected: (ShipmentIdentity & { id: string }) | null;
  onSelect: (id: string) => void;
  now: number;
  dataKind?: string;
}) {
  const { query, items } = index;
  // The input is local so typing is instant; the query is committed after a short pause.
  const [draft, setDraft] = useState(query.q);
  // This panel owns q: debounce/Enter commit this draft, and clear/reset
  // update both values explicitly below. Echoing query.q into draft can
  // overwrite newer typing when the previous debounce commit renders late.
  useEffect(() => {
    if (draft.trim() === query.q) return;
    const timer = setTimeout(() => index.setQuery({ q: draft.trim() }), 250);
    return () => clearTimeout(timer);
  }, [draft]);
  const filtered =
    Boolean(query.q) ||
    query.lifecycle !== "ALL" ||
    query.attention ||
    Boolean(query.pol || query.pod);
  const pinned =
    selected && !items.some((i) => i.id === selected.id) ? selected : null;
  const loading = index.status === "loading" || index.status === "idle";
  const row = (s: ShipmentIdentity & { id: string; needs_attention?: boolean }) => (
    <ShipmentRow
      key={s.id}
      shipment={s}
      situation={index.summaries[s.id]?.situation}
      unavailable={Boolean(index.summariesError)}
      selected={selected?.id === s.id}
      onSelect={onSelect}
      now={now}
      dataKind={dataKind}
    />
  );
  return (
    <section className="gfl-index" aria-label="Danh sách lô hàng" data-testid="shipment-index">
      <div className="gfl-index-controls">
        <div className="relative">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
          />
          <Input
            type="search"
            aria-label="Tìm lô hàng"
            placeholder="Lô, booking, khách, cảng"
            className="!pl-8 !pr-8"
            maxLength={SHIPMENT_INDEX_MAX_QUERY_LENGTH}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") index.setQuery({ q: draft.trim() });
            }}
          />
          {draft && (
            <Button
              variant="secondary"
              aria-label="Xóa nội dung tìm kiếm"
              className="absolute right-0.5 top-1/2 !min-h-0 -translate-y-1/2 !p-1.5"
              onClick={() => {
                setDraft("");
                index.setQuery({ q: "" });
              }}
            >
              <X aria-hidden className="h-4 w-4" />
            </Button>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Select
            aria-label="Lọc theo trạng thái"
            className="!pl-2 !pr-1 !text-[13px]"
            value={query.lifecycle}
            onChange={(e) => index.setQuery({ lifecycle: e.target.value })}
          >
            {LIFECYCLE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Sắp xếp lô hàng"
            className="!pl-2 !pr-1 !text-[13px]"
            value={query.sort}
            onChange={(e) =>
              index.setQuery({ sort: e.target.value as ShipmentSort })
            }
          >
            {Object.entries(SORT_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex items-center justify-between gap-2">
          <Button
            className="gfl-button-sm gfl-button-secondary"
            aria-pressed={query.attention}
            onClick={() => index.setQuery({ attention: !query.attention })}
          >
            Cần xử lý
          </Button>
          {filtered && (
            <Button
              variant="secondary"
              className="gfl-button-sm"
              onClick={() => {
                setDraft("");
                index.resetQuery();
              }}
            >
              Xóa bộ lọc
            </Button>
          )}
        </div>
        <p
          className="text-xs text-slate-600"
          role="status"
          aria-live="polite"
          data-testid="shipment-index-count"
        >
          {index.status === "ready" && index.total !== null
            ? filtered
              ? `${index.total} kết quả / ${index.overall} lô hàng`
              : `${index.total} lô hàng`
            : loading
              ? "Đang tải…"
              : ""}
        </p>
      </div>
      {index.summariesError && (
        <TrackingSummaryUnavailable
          error={index.summariesError}
          onRetry={() => void index.refreshSummaries()}
        />
      )}
      <nav
        aria-label="Kết quả lô hàng"
        aria-busy={loading}
        className="gfl-index-list space-y-2"
      >
        {pinned && (
          <div data-testid="shipment-pinned" className="space-y-1">
            <p className="text-[11px] font-medium text-slate-600">
              Đang xem — ngoài kết quả hiện tại
            </p>
            {row(pinned)}
          </div>
        )}
        {index.status === "error" ? (
          <div role="alert" data-testid="shipment-index-error">
            <Notice
              tone="danger"
              title="Chưa tải được danh sách lô hàng"
              action={
                <Button
                  className="gfl-button-secondary"
                  onClick={() => void index.reload()}
                >
                  Thử lại
                </Button>
              }
            >
              {index.error}
            </Notice>
          </div>
        ) : loading && !items.length ? (
          <LoadingState />
        ) : !items.length ? (
          filtered ? (
            <EmptyState
              title="Không có lô hàng phù hợp"
              description="Thử từ khóa khác hoặc xóa bộ lọc."
            />
          ) : (
            <EmptyState title="Chưa có lô hàng" />
          )
        ) : (
          <div data-testid="shipment-results" className={`space-y-2 ${loading ? "opacity-60" : ""}`}>
            {items.map(row)}
          </div>
        )}
        {index.moreError && (
          <div role="alert">
            <Notice tone="danger">{index.moreError}</Notice>
          </div>
        )}
        <span className="sr-only" role="status">
          {index.status === "ready" ? `${items.length} lô hàng đang hiển thị` : ""}
        </span>
        {index.hasMore && (
          <Button
            className="gfl-button-secondary w-full"
            disabled={index.loadingMore}
            onClick={() => void index.loadMore()}
          >
            {index.loadingMore ? "Đang tải thêm…" : "Tải thêm lô hàng"}
          </Button>
        )}
      </nav>
    </section>
  );
}
