import { businessText } from "@shared/operationalPresentation";
/**
 * Small shared UI kit — reuse these instead of re-styling per screen.
 * Colours come from the GFL tokens in index.css (brand / primary / ink).
 */
import React, { Component, forwardRef, useEffect, useId, useState } from "react";
import { ChevronRight, Clock, Database, Info, RefreshCw, Sparkles, Inbox, Trash2, Undo2 } from "lucide-react";
import { AiMark } from "./AiMark";
import {
  type CarrierDataFreshness,
  type CarrierExecutionResult,
  confirmPlannerCargoField,
  type LiveQuotaUsage,
} from "@shared/carrierCore";
import type { MatchedScheduleRate, PlannerSearchFilters, QuoteOfferSelection } from "@shared/types";
import {
  offerProductSemanticsVi,
  QQ_TERMS_VI,
  type RoutingProductPrices,
  type RoutingSpotState,
  spotTermsVi,
  summarizeOfferPrice,
} from "@shared/offerPricePresentation";
import { formatOceanCurrency } from "@shared/intelligence";
import {
  describeDataSource,
  formatDurationVi,
  getErrorGuidance,
  getOfferValidity,
  type DeadlineEntry,
  type GuidanceFix,
  type InsightFlag,
  type InsightTone,
} from "@shared/shipmentInsights";
import {
  type CarrierProbeResponse,
  type CarrierRuntimeStatus,
  probeCarrierConnection,
} from "../api/carrierApi";

const TONE: Record<InsightTone | "neutral" | "brand", string> = {
  neutral: "bg-slate-50 text-slate-600 border-slate-200",
  info: "bg-sky-50 text-sky-800 border-sky-200",
  success: "bg-emerald-50 text-emerald-700 border-emerald-200",
  warning: "bg-amber-50 text-amber-800 border-amber-200",
  danger: "bg-red-50 text-red-700 border-red-200",
  brand: "bg-brand-50 text-brand-700 border-brand-200",
};

/** Re-renders every `intervalMs` so countdowns and "x phút trước" stay current. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export const Pill: React.FC<{
  tone?: keyof typeof TONE;
  title?: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
}> = ({ tone = "neutral", title, icon, children }) => (
  <span
    title={title}
    className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold text-left sm:whitespace-nowrap ${TONE[tone]}`}
  >
    {icon}
    {children}
  </span>
);

/**
 * Spot (QQS) status for one routing — one muted chip everywhere (cards, drawer,
 * unmatched offers, recommendation). Never red: a missing Spot price is the
 * carrier's answer, not an error. The tooltip carries the carrier reason code.
 */
export const SpotStatusChip: React.FC<{ state: RoutingSpotState | null }> = ({ state }) => {
  if (!state) return null;
  return (
    <span
      role="status"
      aria-label={state.lineVi}
      data-testid="spot-status-chip"
      data-product={state.product}
      data-slot={state.slot}
      data-status={state.status}
      title={[state.lineVi, state.reasonCode && `mã hãng: ${state.reasonCode}`, state.reasonVi].filter(Boolean).join(" · ")}
      className={`inline-flex max-w-full items-center rounded-full border px-2 py-0.5 text-[11px] font-medium sm:whitespace-nowrap ${
        state.slot === "PRICED" ? TONE.success : TONE.neutral
      }`}
    >
      {state.chipVi}
    </span>
  );
};

/**
 * One commercial product as a price tile: the buying price (normalized USD-part subtotal) is the headline,
 * its make-up (SEA + surcharges) and conditions sit right under it. Never labelled "all-in".
 * `selected` marks the product a customer quotation would use; `cheaper` only appears when the same-currency
 * SEA comparison rules already established it.
 */
export const PriceTile: React.FC<{
  label: string;
  now: number;
  rate: Pick<MatchedScheduleRate, "offer" | "breakdown" | "equipmentType">;
  termsVi: string;
  cheaperBy?: number;
  selected?: boolean;
  radio?: { name: string; onSelect: () => void };
  /** Keep the data-testid contract used by the Planner and drawer tests. */
  testId?: string;
}> = ({ label, rate, termsVi, cheaperBy, selected = false, radio, now, testId }) => {
  const inputId = useId();
  const s = summarizeOfferPrice(rate.breakdown);
  // An expired product stays visible as history, never as the actionable price.
  const validity = getOfferValidity(rate.offer, now);
  const expired = validity.state === "EXPIRED";
  const surcharge = s.oceanFreightAmount !== undefined ? s.subtotalPerContainer - s.oceanFreightAmount : 0;
  const money = (value: number) => formatOceanCurrency(value, s.currency).replace(` ${s.currency}`, "");
  return (
    <div
      data-offer-id={rate.offer.id}
      data-testid={testId ?? `product-price-${rate.offer.productType}`}
      data-expired={expired ? "true" : "false"}
      data-selected={selected ? "true" : "false"}
      className="gfl-price-tile"
      data-interactive={radio ? "true" : undefined}
    >
      {radio && <input id={inputId} className="sr-only" type="radio" name={radio.name}
        value={rate.offer.productType} checked={selected}
        aria-label={expired ? `${label} · hết hiệu lực` : label} onClick={radio.onSelect} onChange={radio.onSelect} />}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
        <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
          {radio && <span aria-hidden="true" className="gfl-price-indicator" />}
          {label}
        </span>
        {expired ? (
          <span className="text-[11px] font-medium text-rose-700">Hết hiệu lực · tham khảo</span>
        ) : cheaperBy !== undefined && cheaperBy > 0 ? (
          <span className="text-[11px] font-medium text-emerald-700">SEA thấp hơn {money(cheaperBy)}</span>
        ) : radio && selected && (
          <span className="text-[11px] font-semibold text-primary-700">Đang chọn</span>
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap items-baseline gap-x-1.5 font-mono-tabular">
        <span className="text-xl font-bold leading-tight text-ink-900 [overflow-wrap:anywhere]">{formatOceanCurrency(s.subtotalPerContainer, s.currency).replace(` ${s.currency}`, "")}</span>
        <span className="text-xs font-semibold text-slate-600">{s.currency}</span>
        <span className="text-[11px] font-normal text-slate-500">/ {rate.equipmentType}</span>
      </div>
      <div className="text-[11px] text-slate-500">
        {s.hasItemizedOceanFreight ? `Phần ${s.currency} / container · chưa all-in` : "Đơn giá nguồn (chưa bóc tách phí)"}
      </div>
      {s.hasItemizedOceanFreight && s.oceanFreightAmount !== undefined && (
        <div className="mt-1.5 border-t border-slate-200/80 pt-1.5 text-xs text-slate-600">
          Cước biển SEA <strong className="font-mono-tabular text-slate-900">{money(s.oceanFreightAmount)}</strong>
          {surcharge > 0 && (
            <>
              {" "}+ phụ phí {s.currency} <strong className="font-mono-tabular text-slate-900">{money(surcharge)}</strong>
            </>
          )}
        </div>
      )}
      <div className="mt-1.5 text-[11px] leading-snug text-slate-700 first-letter:uppercase" title={offerProductSemanticsVi(rate.offer.productType)}>
        {termsVi}
        {radio && !expired && <div className="mt-1 font-medium">{validity.labelVi}</div>}
      </div>
      {radio && <label htmlFor={inputId} className="absolute inset-0 cursor-pointer rounded-[inherit]" />}
    </div>
  );
};

/**
 * QQ and Spot for one routing (accepted presentation): both priced → side by
 * side in the same money format; otherwise the main price stays where it is and
 * the other product shows its truthful state as a muted chip. `compact` (cards)
 * leaves out "không tra" / "không có phản hồi"; the drawer shows every state.
 */
export const ProductPricePair: React.FC<{
  prices: RoutingProductPrices;
  now?: number;
  compact?: boolean;
  /** All routings refused Spot for one reason: the summary line already says it. */
  hideUniformSpotRefusal?: boolean;
  /** The product a customer quotation will use (marked on its tile). */
  selected?: RoutingSpotState["product"];
  onSelectOffer?: (selection: QuoteOfferSelection) => void;
}> = ({ prices, now = Date.now(), compact = false, hideUniformSpotRefusal = false, selected, onSelectOffer }) => {
  const name = useId();
  const { qq, qqs, cheaper } = prices;
  if (qq.price && qqs.price) {
    const seaOf = (price: NonNullable<typeof qq.price>) => summarizeOfferPrice(price.breakdown);
    const gap = Math.abs((seaOf(qq.price).oceanFreightAmount ?? 0) - (seaOf(qqs.price).oceanFreightAmount ?? 0));
    return (
      <div className="gfl-product-group" role={onSelectOffer ? "radiogroup" : undefined}
        aria-label={onSelectOffer ? "Sản phẩm giá mua" : undefined} data-testid="product-price-pair">
        <div className="gfl-product-grid">
          {[qq, qqs].map((item) => {
            const rate = item.price!;
            const quick = item.product === "QUICK_QUOTES";
            return <PriceTile key={item.product} now={now} label={quick ? "Quick Quotes" : "Spot"} rate={rate}
              termsVi={quick ? QQ_TERMS_VI : spotTermsVi(rate.breakdown)} selected={selected === item.product}
              cheaperBy={cheaper === (quick ? "QQ" : "QQS") ? gap : undefined}
              radio={onSelectOffer ? { name, onSelect: () => onSelectOffer({ productType: item.product, offerId: rate.offer.id }) } : undefined} />;
          })}
        </div>
      </div>
    );
  }
  const chips = [qq, qqs].filter((st) => {
    if (st.slot === "PRICED") return false;
    if (compact && (st.slot === "NOT_REQUESTED" || st.slot === "NO_ANSWER")) return false;
    if (hideUniformSpotRefusal && st.product === "QUICK_QUOTES_SPOT" && st.slot === "REFUSED") return false;
    return true;
  });
  if (chips.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1 @5xl:justify-end" data-testid="product-status-chips">
      {chips.map((st) => (
        <SpotStatusChip key={st.product} state={st} />
      ))}
    </div>
  );
};

/** Risk / validity flags from shared/shipmentInsights. `detailed` also shows explanations. */
export const FlagList: React.FC<{
  flags: InsightFlag[];
  detailed?: boolean;
}> = ({ flags, detailed }) => {
  if (flags.length === 0) return null;
  if (!detailed) {
    return (
      <div className="flex flex-wrap gap-1">
        {flags.map((f) => (
          <Pill key={f.code} tone={f.tone} title={f.detailVi}>
            {f.labelVi}
          </Pill>
        ))}
      </div>
    );
  }
  return (
    <ul className="space-y-1.5">
      {flags.map((f) => (
        <li
          key={f.code}
          className={`rounded-lg border px-3 py-2 text-xs ${TONE[f.tone]}`}
        >
          <span className="font-semibold">{f.labelVi}:</span>{" "}
          <span className="font-normal">{f.detailVi}</span>
        </li>
      ))}
    </ul>
  );
};

export const Notice: React.FC<{
  tone?: InsightTone | "neutral";
  title?: React.ReactNode;
  action?: React.ReactNode;
  children?: React.ReactNode;
}> = ({ tone = "info", title, action, children }) => (
  <div
    className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-start justify-between gap-3 ${TONE[tone]}`}
  >
    <div className="min-w-0 space-y-0.5">
      {title && <div className="font-semibold">{title}</div>}
      {children && (
        <div className="font-normal leading-relaxed">{children}</div>
      )}
    </div>
    {action && <div className="shrink-0">{action}</div>}
  </div>
);

/**
 * Contains a render fault to one region instead of unmounting the whole app (a
 * React render error otherwise leaves a blank screen). Resets when `resetKey`
 * changes (e.g. a different selection). The fallback stays in the design system.
 */
export class ErrorBoundary extends Component<
  { resetKey?: unknown; onClose?: () => void; label: string; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prev: { resetKey?: unknown }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="fixed inset-x-3 bottom-3 z-50 mx-auto max-w-md" data-testid="error-boundary">
        <Notice
          tone="warning"
          title={`Không hiển thị được ${this.props.label}`}
          action={
            this.props.onClose && (
              <Button type="button" variant="secondary" onClick={this.props.onClose}>
                Đóng
              </Button>
            )
          }
        >
          Phần còn lại của ứng dụng vẫn dùng được. Thử lại hoặc chọn mục khác.
        </Notice>
      </div>
    );
  }
}

/**
 * Secondary detail behind a native disclosure (keyboard and screen-reader
 * support for free). Title, count and an optional badge stay visible while
 * closed. Pass `open`/`onOpenChange` to control it, else `defaultOpen`.
 * Never put a critical warning only inside a closed Disclosure.
 */
/** Personal list visibility only; restoring does not alter lifecycle or audit evidence. */
/**
 * Segmented tabs: the one control for choosing between a few views of the same screen (list modes,
 * sections, "in use / deleted"). Arrow keys move between tabs; the active tab is the only tab stop.
 */
export function Tabs<T extends string>({
  items,
  value,
  onChange,
  label,
  disabled,
  className = "",
}: {
  items: { id: T; label: React.ReactNode; count?: number }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  const move = (from: number, step: number) => {
    const next = items[(from + step + items.length) % items.length];
    if (next) onChange(next.id);
  };
  return (
    <div
      role="tablist"
      aria-label={label}
      className={`inline-flex max-w-full gap-1 overflow-x-auto rounded-xl bg-slate-100 p-1 ${className}`}
    >
      {items.map((item, index) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(item.id)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") move(index, 1);
              else if (e.key === "ArrowLeft") move(index, -1);
              else return;
              e.preventDefault();
            }}
            className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
              active
                ? "bg-white font-semibold text-slate-900 shadow-sm"
                : "font-medium text-slate-600 hover:text-slate-900"
            }`}
          >
            {item.label}
            {item.count !== undefined && (
              <span className="rounded-full bg-slate-200/70 px-1.5 text-[11px] font-semibold text-slate-600">{item.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** "In use / deleted" view switch shared by every list that supports removing records from the list. */
export function VisibilityFilter({ hidden, onChange, disabled }: { hidden: boolean; onChange: (hidden: boolean) => void; disabled?: boolean }) {
  return (
    <Tabs
      label="Hiển thị danh sách"
      value={hidden ? "hidden" : "visible"}
      disabled={disabled}
      onChange={(id) => onChange(id === "hidden")}
      items={[
        { id: "visible", label: "Đang dùng" },
        { id: "hidden", label: "Đã xóa" },
      ]}
    />
  );
}

export function Disclosure({
  title,
  count,
  badge,
  open,
  defaultOpen = false,
  onOpenChange,
  className = "",
  children,
  ...rest
}: {
  title: React.ReactNode;
  count?: number;
  badge?: React.ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: React.ReactNode;
} & Omit<React.HTMLAttributes<HTMLDetailsElement>, "title" | "onToggle">) {
  return (
    <details
      className={`group ${className}`}
      open={open ?? defaultOpen}
      onToggle={onOpenChange ? (e) => onOpenChange(e.currentTarget.open) : undefined}
      {...rest}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-xs font-semibold text-slate-700 sm:min-h-8 [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
        <span>
          {title}
          {count !== undefined && <span className="font-normal text-slate-500"> ({count})</span>}
        </span>
        {badge}
      </summary>
      <div className="pb-2 pt-1">{children}</div>
    </details>
  );
}

export const EmptyState: React.FC<{
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  /** Inline variant for a section inside a detail (no tall dashed block). */
  compact?: boolean;
}> = ({ icon, title, description, action, compact = false }) =>
  compact ? (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-slate-300 bg-slate-50/60 px-3.5 py-3">
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-slate-500">
        {icon ?? <Inbox className="h-4 w-4" />}
      </div>
      <div className="min-w-0 flex-1 basis-48">
        <div className="text-sm font-semibold text-slate-900">{title}</div>
        {description && <div className="text-xs text-slate-600">{description}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  ) : (
    <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-10 text-center">
      <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-slate-100 text-slate-500">
        {icon ?? <Inbox className="h-5 w-5" />}
      </div>
      <div className="font-display text-sm font-semibold text-slate-900">
        {title}
      </div>
      {description && (
        <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
          {description}
        </p>
      )}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );

/** Data source label for a result list: DEMO / LIVE · cập nhật x phút trước / LIVE · đã lưu. */
export const DataSourcePill: React.FC<{
  mode?: "MOCK" | "LIVE";
  freshness?: CarrierDataFreshness;
  prefix?: string;
}> = ({ mode, freshness, prefix }) => {
  const now = useNow();
  const { labelVi, tone } = describeDataSource(mode, freshness, now);
  const expires = freshness?.expiresAt
    ? ` · lưu đến ${new Date(freshness.expiresAt).toLocaleString("vi-VN")}`
    : "";
  return (
    <Pill
      tone={tone}
      icon={<Database className="h-3 w-3" />}
      title={`${labelVi}${expires}`}
    >
      {prefix ? `${prefix}: ` : ""}
      {labelVi}
    </Pill>
  );
};

function quotaLabel(usage?: LiveQuotaUsage): string {
  if (!usage) return "chưa rõ";
  if (usage.dailyLimit === null) return "không giới hạn";
  return `còn ${usage.remainingLast24h}/${usage.dailyLimit}`;
}

const API_LABEL = { SCHEDULES: "Lịch tàu", PRICES: "Giá" } as const;

/** Authorized limits as configured on the server, e.g. "40 lượt/24 giờ · cách ≥ 60 giây". */
function limitLabel(usage?: LiveQuotaUsage): string {
  if (!usage) return "chưa rõ";
  if (usage.dailyLimit === null) return "không giới hạn";
  const gap = Math.round(usage.minIntervalMs / 1000);
  return `${usage.dailyLimit} lượt/24 giờ${gap ? ` · cách ≥ ${gap} giây` : ""}`;
}

/**
 * Daily allowance left, as one safe number: the smaller of GFL's own rolling-24h
 * count and the carrier's WIDEST window (the one the guard enforces). Narrower
 * carrier windows (e.g. 1/s, 10/min) read 0 right after any call and say nothing
 * about the day; the local 60 s gap already stays below them, and the wait is shown
 * separately as a cooldown. Unknown provider windows never acquire an invented reset.
 */
export function effectiveRemainingCalls(
  usage: LiveQuotaUsage | undefined,
  now: number,
): number | null {
  const count = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const local = count(usage?.remainingLast24h)
    ? usage!.remainingLast24h!
    : null;
  if (local === 0) return 0;
  const report = usage?.carrierReported;
  if (!report) return local;
  const at = Date.parse(report.observedAt);
  if (
    !Number.isFinite(at) ||
    at > now ||
    now - at >= 86400000 ||
    !count(report.remainingNow) ||
    !count(report.binding.remaining) ||
    !count(report.binding.limit) ||
    report.binding.remaining > report.binding.limit ||
    report.binding.remaining < report.remainingNow ||
    !report.windows.length
  )
    return null;
  if (report.remainingNow === 0) return 0;
  return local === null ? null : Math.min(local, report.remainingNow);
}

/** Milliseconds left of the minimum-interval cooldown (0 when none). */
export function cooldownRemainingMs(usage: LiveQuotaUsage | undefined, now: number): number {
  const end = usage?.cooldownUntil ? Date.parse(usage.cooldownUntil) : NaN;
  return Number.isFinite(end) && end > now ? end - now : 0;
}

const ApiStatus: React.FC<{
  api: "SCHEDULES" | "PRICES";
  mode?: "MOCK" | "LIVE";
  usage?: LiveQuotaUsage;
  freshness?: CarrierDataFreshness;
  now: number;
}> = ({ api, mode, usage, freshness, now }) => {
  const remaining = effectiveRemainingCalls(usage, now);
  const cooldown = cooldownRemainingMs(usage, now);
  return (
    <span
      className="inline-flex items-center"
      data-testid={`api-status-${api}`}
    >
      {mode === "LIVE" ? (
        <span data-testid={`api-remaining-${api}`}>
          <Pill tone={remaining === 0 ? "warning" : "brand"}>
            {API_LABEL[api]}:{" "}
            {remaining === null
              ? "chưa rõ lượt còn lại"
              : `còn ${remaining} lượt`}
          </Pill>
        </span>
      ) : (
        <DataSourcePill
          prefix={API_LABEL[api]}
          mode={mode}
          freshness={freshness}
        />
      )}
      {mode === "LIVE" && cooldown > 0 && (
        <span className="ml-1" data-testid={`api-cooldown-${api}`}>
          <Pill tone="neutral" title="Khoảng cách tối thiểu giữa hai lần gọi; không ảnh hưởng số lượt còn lại trong ngày">
            Chờ {formatDurationVi(cooldown)}
          </Pill>
        </span>
      )}
    </span>
  );
};

/**
 * Explicit "Kiểm tra kết nối": per LIVE API, shows the cost first and sends one
 * quota-counted call only after the user confirms. Never runs by itself.
 */
export const ConnectionCheck: React.FC<{
  status: CarrierRuntimeStatus | null;
  onQuota?: (api: "SCHEDULES" | "PRICES", usage?: LiveQuotaUsage) => void;
}> = ({ status, onQuota }) => {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, CarrierProbeResponse | { error: string }>>({});
  const apis = (["SCHEDULES", "PRICES"] as const).filter(
    (a) => (a === "PRICES" ? status?.pricesMode : status?.schedulesMode) === "LIVE",
  );
  if (apis.length === 0) return null;
  const run = async (api: "SCHEDULES" | "PRICES") => {
    setBusy(api);
    try {
      const r = await probeCarrierConnection(api, true);
      setResults((p) => ({ ...p, [api]: r }));
      onQuota?.(api, r.plan.quota);
    } catch (e) {
      setResults((p) => ({ ...p, [api]: { error: (e as Error).message } }));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls="connection-check"
        className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:border-primary-300 hover:text-primary-700 cursor-pointer"
      >
        Kiểm tra kết nối
      </button>
      {open && (
        <div id="connection-check" className="basis-full space-y-1.5 rounded-xl border border-slate-200 bg-white p-2.5 text-xs">
          {apis.map((api) => {
            const usage = api === "PRICES" ? status?.liveQuota?.prices : status?.liveQuota?.schedules;
            const r = results[api];
            return (
              <div key={api} className="flex flex-wrap items-center justify-between gap-2" data-testid={`probe-${api}`}>
                <div className="min-w-0">
                  <strong>{API_LABEL[api]}</strong> · tốn 1 lượt ({quotaLabel(usage)}; {limitLabel(usage)})
                  {r && (
                    <div className={"error" in r ? "text-red-700" : r.classification === "CONNECTED" || r.classification === "BUSINESS" ? "text-emerald-700" : "text-amber-800"}>
                      {"error" in r ? r.error : r.labelVi}
                    </div>
                  )}
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy !== null}
                  onClick={() => void run(api)}
                >
                  {busy === api ? "Đang kiểm tra…" : `Xác nhận kiểm tra ${API_LABEL[api].toLowerCase()}`}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
};

/**
 * Per-API remaining allowance; technical rules stay in accessible diagnostics. Reads limits from the backend status, never from constants
 * in the bundle, so raising a quota needs no frontend change.
 */
export const LiveStatusBar: React.FC<{
  status: CarrierRuntimeStatus | null;
  schedulesFreshness?: CarrierDataFreshness;
  pricesFreshness?: CarrierDataFreshness;
  onRefresh?: () => void;
  refreshing?: boolean;
  onQuota?: (api: "SCHEDULES" | "PRICES", usage?: LiveQuotaUsage) => void;
}> = ({
  status,
  schedulesFreshness,
  pricesFreshness,
  onRefresh,
  refreshing,
  onQuota,
}) => {
  const tick = useNow(5_000);
  const now = Math.max(tick, Date.now());
  const anyLive =
    status?.schedulesMode === "LIVE" || status?.pricesMode === "LIVE";
  const waitMs = Math.max(
    0,
    ...[status?.liveQuota?.schedules, status?.liveQuota?.prices]
      .map((u) => (u?.nextAllowedAt ? Date.parse(u.nextAllowedAt) - now : 0))
      .filter((t) => Number.isFinite(t)),
  );

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <ApiStatus
        api="SCHEDULES"
        mode={status?.schedulesMode}
        usage={status?.liveQuota?.schedules}
        freshness={schedulesFreshness}
        now={now}
      />
      <ApiStatus
        api="PRICES"
        mode={status?.pricesMode}
        usage={status?.liveQuota?.prices}
        freshness={pricesFreshness}
        now={now}
      />
      {anyLive && onRefresh && (
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing || waitMs > 0}
          aria-label={
            waitMs > 0 ? "Làm mới — đang chờ khoảng cách API" : "Làm mới"
          }
          title={
            waitMs > 0
              ? `Chờ ${formatDurationVi(waitMs)} trước khi gọi tiếp`
              : "Bỏ qua kết quả đã lưu và gọi API (dùng 1 lượt mỗi API)"
          }
          className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:border-primary-300 hover:text-primary-700 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
        >
          <RefreshCw
            className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`}
          />
          Làm mới
        </button>
      )}
      {anyLive && (
        <details className="text-[11px] text-slate-600 min-w-0 max-w-full">
          <summary className="cursor-pointer rounded px-2 py-1 focus-visible:outline">
            Chi tiết API
          </summary>
          <div
            className="space-y-2 p-2 break-words"
            role="group"
            aria-label="Chi tiết hạn mức API"
          >
            {(["SCHEDULES", "PRICES"] as const)
              .filter(
                (api) =>
                  (api === "PRICES"
                    ? status?.pricesMode
                    : status?.schedulesMode) === "LIVE",
              )
              .map((api) => {
                const usage =
                  api === "PRICES"
                    ? status?.liveQuota?.prices
                    : status?.liveQuota?.schedules;
                return (
                  <div key={api}>
                    <strong>{API_LABEL[api]} · LIVE</strong>
                    <div>
                      Hạn mức: {limitLabel(usage)}. Nội bộ: {quotaLabel(usage)}.
                    </div>
                    {cooldownRemainingMs(usage, now) > 0 && (
                      <div>
                        Khoảng cách giữa hai lần gọi: chờ{" "}
                        {formatDurationVi(cooldownRemainingMs(usage, now))}.
                      </div>
                    )}
                    {usage?.nextAllowedAt && cooldownRemainingMs(usage, now) === 0 && (
                      <div>
                        Gọi tiếp từ:{" "}
                        {new Date(usage.nextAllowedAt).toLocaleString("vi-VN")}
                      </div>
                    )}
                    {usage?.carrierReported && (
                      <div>
                        Hãng ghi nhận lúc{" "}
                        {new Date(
                          usage.carrierReported.observedAt,
                        ).toLocaleString("vi-VN")}
                        :{" "}
                        {usage.carrierReported.windows
                          .map((w) => `${w.name}: ${w.remaining}/${w.limit}`)
                          .join("; ")}
                        . Số lượt trong ngày lấy theo cửa sổ rộng nhất của hãng
                        và bộ đếm nội bộ (mức thấp hơn); các cửa sổ ngắn chỉ
                        phản ánh khoảng chờ.
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        </details>
      )}
      <ConnectionCheck status={status} onQuota={onQuota} />
    </div>
  );
};

/**
 * Carrier errors with actionable Vietnamese guidance. A "fix" only edits filters —
 * it never sends a LIVE request by itself.
 */
export const CarrierIssueList: React.FC<{
  title: string;
  tone: InsightTone;
  diagnostics: CarrierExecutionResult<unknown>[];
  onApplyFix?: (fix: GuidanceFix) => void;
  action?: React.ReactNode;
}> = ({ title, tone, diagnostics, onApplyFix, action }) => {
  if (diagnostics.length === 0) return null;
  return (
    <div role="alert">
    <Notice tone={tone} title={title} action={action}>
      <ul className="mt-1 space-y-1.5">
        {diagnostics.map((d) => {
          const guidance = getErrorGuidance(d.error?.code);
          const actionVi = guidance?.actionVi || (
            d.error?.category === "AUTH_ERROR" ? "Liên hệ quản trị viên kiểm tra quyền truy cập API của hãng."
              : d.error?.category === "VALIDATION_ERROR" ? "Kiểm tra mã cảng và điều kiện tìm kiếm rồi tra cứu lại."
                : d.error?.category === "RATE_LIMIT" ? "Chờ đến khi được phép tra cứu lại hoặc dùng kết quả đã lưu."
                  : undefined
          );
          const reference = d.error?.providerCorrelationReference;
          return (
            <li key={`${d.carrierCode}-${d.error?.code}`}>
              <strong>{d.carrierName}:</strong>{" "}
              {businessText(d.error?.messageVi, "Nguồn chưa cung cấp đủ kết quả. Vui lòng thử lại.")}
              {actionVi && (
                <span className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] opacity-90">
                  <span>→ {actionVi}</span>
                  {guidance?.fix && onApplyFix && (
                    <button
                      type="button"
                      onClick={() => onApplyFix(guidance.fix!)}
                      className="rounded-md border border-current/30 bg-white/70 px-2 py-0.5 font-semibold hover:bg-white cursor-pointer"
                    >
                      {guidance.fixLabelVi}
                    </button>
                  )}
                </span>
              )}
              {reference && (
                <details className="mt-1 text-[11px]">
                  <summary className="cursor-pointer">Chi tiết tra cứu</summary>
                  <span className="block font-mono-tabular break-all">Mã tra cứu hãng: {reference}</span>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </Notice>
    </div>
  );
};

/** One consistent deadline timeline (vessel-schedule cut-offs + Prices offer deadlines). */
export const DeadlineTimeline: React.FC<{
  entries: DeadlineEntry[];
  formatAt: (at: string) => string;
}> = ({ entries, formatAt }) => {
  if (entries.length === 0) {
    return (
      <p className="text-xs text-slate-500">
        Hãng chưa cung cấp mốc hạn chót cho chuyến này.
      </p>
    );
  }
  const nextIdx = entries.findIndex((e) => !e.isPast);
  return (
    <ol className="relative space-y-2.5 border-l border-slate-200 pl-4 text-xs">
      {entries.map((e, idx) => (
        <li key={`${e.key}-${e.at}-${idx}`} className="relative" data-testid="deadline-entry">
          <span
            className={`absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full border-2 border-white ${
              e.isPast
                ? "bg-slate-300"
                : idx === nextIdx
                  ? "bg-brand-500"
                  : "bg-primary-500"
            }`}
          />
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span
              className={`font-medium ${e.isPast ? "text-slate-400 line-through" : "text-slate-800"}`}
            >
              {e.labelVi}
              {idx === nextIdx && (
                <span className="ml-1.5 text-[10px] font-semibold text-brand-600">
                  TIẾP THEO
                </span>
              )}
            </span>
            <span className="font-mono-tabular text-slate-700">
              {formatAt(e.at)}
              {e.timezone ? ` (${e.timezone})` : ""}
            </span>
          </div>
          <div className="text-[10px] text-slate-400" title={e.noteVi}>
            Nguồn: {e.sources.join(" + ")}
            {e.codes?.length ? (
              <span data-testid="deadline-codes"> · mã {e.codes.join(" = ")}</span>
            ) : null}
            {e.noteVi && (e.key === "STA" || e.key === "SPA" || /mã của hãng/.test(e.labelVi) || /riêng của hãng/.test(e.noteVi))
              ? ` · ${e.noteVi}`
              : ""}
          </div>
        </li>
      ))}
    </ol>
  );
};

/**
 * Cargo values the user has not confirmed (AI-extracted from an email, or DEMO
 * presets while Prices is LIVE). Confirming keeps the value and allows it to be
 * sent to LIVE Prices; editing the field also confirms it.
 */
export const UnconfirmedCargoBar: React.FC<{
  filters: PlannerSearchFilters;
  pricesLive: boolean;
  onChange: (next: PlannerSearchFilters) => void;
}> = ({ filters, pricesLive, onChange }) => {
  const pending = (filters.unconfirmedCargoFields || []).filter((field) => {
    const source = filters.cargoFieldSources?.[field];
    return (
      filters[field] !== undefined && (source === "AI_EMAIL" || pricesLive)
    );
  });
  if (pending.length === 0) return null;
  const describe = (field: (typeof pending)[number]) =>
    field === "containerQuantity"
      ? `${filters.containerQuantity} cont`
      : `${Number(filters.cargoGrossWeightKg).toLocaleString("vi-VN")} kg`;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-brand-200 bg-brand-50/70 px-3 py-2 text-xs text-brand-800">
      <Sparkles className="h-3.5 w-3.5 shrink-0 text-brand-500" />
      <span className="font-medium">Cần xác nhận trước khi tra giá LIVE:</span>
      {pending.map((field) => (
        <span
          key={field}
          className="inline-flex items-center gap-1.5 rounded-full border border-brand-200 bg-white px-2 py-0.5"
        >
          <span>
            {filters.cargoFieldSources?.[field] === "AI_EMAIL"
              ? "AI đọc từ email"
              : "Giá trị mẫu"}
            : <strong className="font-mono-tabular">{describe(field)}</strong>
          </span>
          <button
            type="button"
            onClick={() =>
              onChange(confirmPlannerCargoField(filters, field, filters[field]))
            }
            className="rounded-full bg-brand-700 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-brand-600 cursor-pointer"
          >
            Xác nhận
          </button>
        </span>
      ))}
    </div>
  );
};

export type ButtonVariant = "primary" | "secondary" | "ai" | "danger" | "ghost" | "plain";
// Controls that already carry their own look (cards, record rows, coloured or icon-only buttons) keep it.
const SELF_STYLED = /\b(gfl-record|gfl-card|bg-|text-white|hover:bg-|hover:text-|hover:border-)/;

/**
 * The one button. Variants carry meaning: primary (the main action), secondary (default), ai (ask GFL AI),
 * danger (delete), ghost (low-key). `plain` opts out. Native semantics and refs stay intact.
 */
export const Button = forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: ButtonVariant;
    /** Small icon shown before the label; the `ai` variant adds the AI mark by itself. */
    icon?: React.ReactNode;
  }
>(({ className = "", variant, icon, children, ...props }, ref) => {
  const kind: ButtonVariant = variant ?? (SELF_STYLED.test(className) ? "plain" : "secondary");
  return (
    <button
      ref={ref}
      className={`gfl-button ${kind === "plain" ? "" : `gfl-button-${kind}`} ${className}`}
      {...props}
    >
      {kind === "ai" ? <AiMark size={16} tone="color" /> : icon}
      {children}
    </button>
  );
});

/** Row of actions for the record on screen: main actions on the left, the destructive one always on the right. */
export function ActionBar({ children, end }: { children?: React.ReactNode; end?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {children}
      {end && <div className="ml-auto">{end}</div>}
    </div>
  );
}

/** Delete-from-my-list / restore, identical on every screen that supports it (soft delete, restorable). */
export function DeleteRestoreButton({ hidden, disabled, onClick }: { hidden: boolean; disabled?: boolean; onClick: () => void }) {
  return hidden ? (
    <Button variant="secondary" icon={<Undo2 size={15} aria-hidden="true" />} disabled={disabled} onClick={onClick}>
      Khôi phục
    </Button>
  ) : (
    <Button variant="danger" icon={<Trash2 size={15} aria-hidden="true" />} disabled={disabled} onClick={onClick}>
      Xóa khỏi danh sách
    </Button>
  );
}
export const Input = forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className = "", ...props }, ref) => (
  <input ref={ref} className={`gfl-input ${className}`} {...props} />
));
export const Select = forwardRef<
  HTMLSelectElement,
  React.SelectHTMLAttributes<HTMLSelectElement>
>(({ className = "", ...props }, ref) => (
  <select ref={ref} className={`gfl-select ${className}`} {...props} />
));
export const Textarea = forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className = "", ...props }, ref) => (
  <textarea ref={ref} className={`gfl-textarea ${className}`} {...props} />
));
/**
 * One labelled form control. The single child control receives the id plus
 * `aria-describedby` for hint/error; pass `htmlFor` when the child is a
 * compound (e.g. value + unit) and wire the ids yourself. `help` is secondary
 * explanation shown as a tooltip next to the label. Omit `label` only for
 * action cells (buttons) that must align with the control row of a FieldRow.
 */
export function Field({
  label,
  hint,
  help,
  error,
  htmlFor,
  className = "",
  children,
}: {
  label?: React.ReactNode;
  hint?: React.ReactNode;
  help?: string;
  error?: React.ReactNode;
  htmlFor?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const autoId = useId();
  const child = React.Children.only(children);
  const childProps = React.isValidElement<{ id?: string }>(child)
    ? child.props
    : {};
  const id = htmlFor || childProps.id || autoId;
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`]
    .filter(Boolean)
    .join(" ");
  const control =
    !htmlFor && label && React.isValidElement(child)
      ? React.cloneElement(child as React.ReactElement<Record<string, unknown>>, {
          id,
          ...(describedBy ? { "aria-describedby": describedBy } : {}),
          ...(error ? { "aria-invalid": true } : {}),
        })
      : child;
  return (
    <div className={`gfl-field ${className}`}>
      <div className="gfl-field-label">
        {label && <label htmlFor={id}>{label}</label>}
        {label && help && (
          <span className="gfl-field-help" title={help}>
            <Info aria-hidden className="h-3.5 w-3.5" />
            <span className="sr-only">{help}</span>
          </span>
        )}
      </div>
      <div className="gfl-field-control">{control}</div>
      {(hint || error) && (
        <div className="gfl-field-hint">
          {error ? (
            <span id={`${id}-error`} className="text-red-700">
              {error}
            </span>
          ) : (
            <span id={`${id}-hint`}>{hint}</span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Responsive row of Fields: columns wrap at `min` width, and labels, controls
 * and hints each share one grid row so mixed label/hint heights stay aligned.
 */
export function FieldRow({
  min,
  className = "",
  children,
}: {
  min?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={`gfl-field-row ${className}`}
      style={min ? ({ "--gfl-field-min": min } as React.CSSProperties) : undefined}
    >
      {children}
    </div>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  compact = false,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  /** Dense workspaces (list/detail): smaller title, one-line description. */
  compact?: boolean;
}) {
  return (
    <header className={`gfl-page-header ${compact ? "gfl-page-header-compact" : ""}`}>
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
export function LoadingState({
  label = "Đang tải hồ sơ…",
}: {
  label?: string;
}) {
  return (
    <div
      role="status"
      className="gfl-card flex items-center gap-3 text-sm text-slate-600"
    >
      <RefreshCw className="h-4 w-4 animate-spin" />
      {label}
    </div>
  );
}
