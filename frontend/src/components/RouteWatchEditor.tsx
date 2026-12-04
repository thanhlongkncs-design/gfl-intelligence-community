import { useId, useRef, useState, type ReactNode } from "react";
import { Bell } from "lucide-react";
import { hasRouteWatchFilters, ROUTE_WATCH_LIVE_NOTICE_VI, ROUTE_WATCH_MODES, ROUTE_WATCH_RATE_LABEL_VI, ROUTE_WATCH_RATE_SCOPE_VI, routeWatchRule, routeWatchSummary, type FilteredRouteWatchRule, type RouteWatchCriteria } from "@shared/routeWatch";
import { validateRoute } from "@shared/ports";
import { CARRIER_DIRECTORY, getCarrierDisplayName } from "@shared/oceanDomain";
import { DEFAULT_WATCH_SETTINGS, formatWatchDuration, INTERVAL_MINUTES, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES, validateWatchSettings } from "@shared/watchSettings";
import { Button, Field, FieldRow, Input, Notice, Select } from "./ui";
import { PortPicker } from "./PortPicker";

type PriceDraft = Partial<NonNullable<FilteredRouteWatchRule["buyingRate"]>>;
type PriceDefaults = Omit<PriceDraft, "productType">;
type FilterDraft = Omit<FilteredRouteWatchRule, "buyingRate"> & { buyingRate?: PriceDraft };
export type RouteWatchDraft = Omit<RouteWatchCriteria, "rule"> & { rule: { mode: "ALL_NEW" } | FilterDraft };
type Condition = Exclude<keyof FilterDraft, "mode">;
const labels: Record<Condition, string> = {
  etd: "Ngày khởi hành (ETD)", eta: "Ngày đến (ETA)", transit: "Thời gian vận chuyển (Transit)",
  maxTransshipments: "Số lần chuyển tải", carriers: "Hãng tàu", buyingRate: "Giá mua hãng tàu",
};
const defaultInterval = DEFAULT_WATCH_SETTINGS.intervalMinutes;
const number = (value: string) => value === "" ? undefined : Number(value);

function WatchFrequency({ value, onChange }: { value: number | undefined; onChange: (interval: number | undefined) => void }) {
  const isPreset = (n?: number) => INTERVAL_MINUTES.some((preset) => preset === n);
  const [custom, setCustom] = useState(() => !isPreset(value));
  return <fieldset className="min-w-0 space-y-2">
    <legend className="gfl-group-title">Tần suất kiểm tra</legend>
    <FieldRow min="10rem">
      <Field label="Chu kỳ">
        <Select aria-label="Tần suất kiểm tra" value={custom || !isPreset(value) ? "custom" : value} onChange={(e) => {
          const nextCustom = e.target.value === "custom";
          setCustom(nextCustom);
          if (!nextCustom) onChange(Number(e.target.value));
        }}>
          {INTERVAL_MINUTES.map((n) => <option value={n} key={n}>{formatWatchDuration(n)}</option>)}
          <option value="custom">Tùy chỉnh</option>
        </Select>
      </Field>
      {(custom || !isPreset(value)) && <Field label="Chu kỳ tùy chỉnh (phút)">
        <Input type="number" aria-label="Chu kỳ tùy chỉnh (phút)" min={MIN_INTERVAL_MINUTES} max={MAX_INTERVAL_MINUTES}
          value={value ?? ""} onChange={(e) => onChange(number(e.target.value))} />
      </Field>}
    </FieldRow>
    <p className="text-xs text-slate-600">Chu kỳ mong muốn, tùy nguồn dữ liệu và tiến trình kiểm tra.</p>
  </fieldset>;
}

export function RouteWatchFields({ value, onChange, interval, onIntervalChange, prefillRule, priceDefaults, disabled }: {
  value: RouteWatchDraft; onChange: (draft: RouteWatchDraft) => void;
  interval?: number; onIntervalChange: (interval: number | undefined) => void;
  prefillRule?: FilterDraft; priceDefaults?: PriceDefaults; disabled?: boolean;
}) {
  const group = useId();
  const { rule } = value;
  const savedFilters = useRef<FilterDraft | undefined>(undefined);
  const filters: FilterDraft = rule.mode === "MATCH_NEW" ? rule : { mode: "MATCH_NEW" };
  const change = (patch: Partial<FilterDraft>) => onChange({ ...value, rule: { ...filters, ...patch } });
  const setMode = (mode: RouteWatchDraft["rule"]["mode"]) => {
    if (rule.mode === "MATCH_NEW") savedFilters.current = rule;
    onChange({ ...value, rule: mode === "ALL_NEW" ? { mode } : savedFilters.current ?? prefillRule ?? { mode } });
  };
  const toggle = (key: Condition) => {
    const defaults: Record<Condition, Partial<FilterDraft>> = {
      etd: { etd: {} }, eta: { eta: {} }, transit: { transit: {} },
      maxTransshipments: { maxTransshipments: 0 }, carriers: { carriers: [] },
      buyingRate: { buyingRate: { currency: "USD", ...priceDefaults, productType: "ALL" } },
    };
    change(filters[key] === undefined ? defaults[key] : { [key]: undefined });
  };
  const price = filters.buyingRate ?? {};
  const patchPrice = (patch: PriceDraft) => change({ buyingRate: { ...price, ...patch } });
  const dates = (key: "etd" | "eta", label: string) => (
    <FieldRow min="8rem">{(["from", "to"] as const).map((bound) => {
      const text = `${label} ${bound === "from" ? "từ" : "đến"}`;
      return <Field key={bound} label={text}><Input type="date" aria-label={text} value={filters[key]?.[bound] ?? ""}
        onChange={(e) => change({ [key]: { ...filters[key], [bound]: e.target.value || undefined } })} /></Field>;
    })}</FieldRow>
  );
  const carrierCodes = [...new Set([...CARRIER_DIRECTORY.map(({ code }) => code), ...(filters.carriers ?? [])])];
  const controls: Record<Condition, ReactNode> = {
    etd: dates("etd", "ETD"),
    eta: dates("eta", "ETA"),
    transit: <FieldRow min="8rem">{(["from", "to"] as const).map((bound) => {
      const label = bound === "from" ? "Số ngày tối thiểu" : "Số ngày tối đa";
      return <Field key={bound} label={label}><Input type="number" aria-label={label} min={0} value={filters.transit?.[bound] ?? ""}
        onChange={(e) => change({ transit: { ...filters.transit, [bound]: number(e.target.value) } })} /></Field>;
    })}</FieldRow>,
    maxTransshipments: <Select aria-label="Chuyển tải tối đa" value={filters.maxTransshipments ?? 0} onChange={(e) => change({ maxTransshipments: Number(e.target.value) })}>
      {Array.from({ length: 11 }, (_, i) => <option key={i} value={i}>{i ? `Tối đa ${i} lần` : "Đi thẳng (0 lần)"}</option>)}
    </Select>,
    carriers: <div role="group" aria-label="Hãng tàu theo dõi" className="flex flex-wrap gap-x-4 gap-y-2">
      {carrierCodes.map((code) => <label className="flex items-center gap-2" key={code}>
        <input type="checkbox" className="accent-primary-700" checked={filters.carriers?.includes(code) ?? false}
          onChange={(e) => change({ carriers: e.target.checked ? [...filters.carriers ?? [], code] : filters.carriers?.filter((c) => c !== code) })} />
        {getCarrierDisplayName(code)}
      </label>)}
    </div>,
    buyingRate: <>
      <p className="mb-2 text-xs text-slate-600">{ROUTE_WATCH_RATE_LABEL_VI} cho mỗi container ({ROUTE_WATCH_RATE_SCOPE_VI} cho cả lô), theo đồng tiền và thông tin hàng đã chọn.</p>
      {price.cargo && <p className="mb-2 text-xs text-slate-600">Điều kiện giá đã lưu · {[
        `${price.cargo.receiptType}/${price.cargo.deliveryType}`,
        price.cargo.cargoGrossWeightKg && `${price.cargo.cargoGrossWeightKg.toLocaleString("vi-VN")} kg`,
        price.cargo.commodityTypeGroup, price.cargo.isHazardous && "Hàng nguy hiểm",
      ].filter(Boolean).join(" · ")}</p>}
      <FieldRow min="8rem">
        {(["from", "to"] as const).map((bound) => {
          const label = bound === "from" ? "Giá mua tối thiểu" : "Giá mua tối đa";
          return <Field key={bound} label={label}><Input aria-label={label} type="number" min={0} step="any"
            value={price[bound] ?? ""} onChange={(e) => patchPrice({ [bound]: number(e.target.value) })} /></Field>;
        })}
        <Field label="Tiền tệ"><Input aria-label="Tiền tệ" maxLength={3} value={price.currency ?? ""} onChange={(e) => patchPrice({ currency: e.target.value.toUpperCase() })} /></Field>
        <Field label="Loại container"><Select aria-label="Loại container theo dõi" value={price.equipmentType ?? ""} onChange={(e) => patchPrice({ equipmentType: (e.target.value || undefined) as PriceDraft["equipmentType"] })}><option value="">Chọn loại</option><option>20GP</option><option>40GP</option><option>40HC</option></Select></Field>
        <Field label="Số lượng container"><Input aria-label="Số lượng container theo dõi" type="number" min={1} max={20} value={price.quantity ?? ""} onChange={(e) => patchPrice({ quantity: number(e.target.value) })} /></Field>
        <Field label="Sản phẩm giá"><Select aria-label="Sản phẩm giá" value={price.productType ?? "ALL"} onChange={(e) => patchPrice({ productType: e.target.value as PriceDraft["productType"] })}>
          <option value="ALL">Tất cả</option><option value="QUICK_QUOTES">Quick Quotes</option><option value="QUICK_QUOTES_SPOT">Quick Quotes Spot</option>
        </Select></Field>
      </FieldRow>
    </>,
  };
  const parsed = routeWatchRule.safeParse(rule);
  return <fieldset disabled={disabled} className="min-w-0 space-y-4">
    <fieldset className="space-y-2">
      <legend className="gfl-group-title">Tuyến</legend>
      <FieldRow min="10rem">
        <Field label="Cảng đi"><PortPicker aria-label="Cảng đi theo dõi" value={value.polCode} onCommit={(polCode) => onChange({ ...value, polCode })} /></Field>
        <Field label="Cảng đến"><PortPicker aria-label="Cảng đến theo dõi" value={value.podCode} onCommit={(podCode) => onChange({ ...value, podCode })} /></Field>
      </FieldRow>
    </fieldset>
    <fieldset className="space-y-2">
      <legend className="gfl-group-title">Báo tôi khi</legend>
      {(Object.entries(ROUTE_WATCH_MODES) as [RouteWatchDraft["rule"]["mode"], typeof ROUTE_WATCH_MODES.ALL_NEW][]).map(([mode, meta]) => (
        <label className="flex items-start gap-2" key={mode}>
          <input type="radio" className="mt-1 accent-primary-700" name={group} checked={rule.mode === mode} onChange={() => setMode(mode)} />
          <span><span className="font-medium">{meta.label}</span><span className="block text-xs text-slate-600">{meta.description}</span></span>
        </label>
      ))}
    </fieldset>
    {rule.mode === "MATCH_NEW" && <fieldset className="space-y-2">
      <legend className="gfl-group-title">Điều kiện tùy chọn</legend>
      <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
        {(Object.keys(labels) as Condition[]).map((key) => <div key={key} className={key === "buyingRate" && filters[key] ? "sm:col-span-2" : "min-w-0"}>
          <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-700" checked={filters[key] !== undefined} onChange={() => toggle(key)} />{labels[key]}</label>
          {filters[key] !== undefined && <div className="mt-2 pl-5">{controls[key]}</div>}
        </div>)}
      </div>
      {parsed.success && parsed.data.mode === "MATCH_NEW" && !hasRouteWatchFilters(parsed.data)
        && <p className="text-xs text-slate-600">Muốn nhận mọi chuyến mới? Chọn “Có chuyến mới” ở trên.</p>}
    </fieldset>}
    <WatchFrequency value={interval} onChange={onIntervalChange} />
    {parsed.success && <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700">
      {routeWatchSummary(parsed.data)}{interval && interval >= MIN_INTERVAL_MINUTES && interval <= MAX_INTERVAL_MINUTES ? ` · Kiểm tra mỗi ${formatWatchDuration(interval)}` : ""}
    </p>}
  </fieldset>;
}

export function RouteWatchEditor({ initial, initialInterval = defaultInterval, onSave, onClose, live, prefillRule, priceDefaults }: {
  initial: RouteWatchDraft; initialInterval?: number; onSave: (criteria: RouteWatchCriteria, intervalMinutes: number) => Promise<void>;
  onClose?: () => void; live?: boolean; prefillRule?: FilterDraft; priceDefaults?: PriceDefaults;
}) {
  const [draft, setDraft] = useState(initial);
  const [interval, setInterval] = useState<number | undefined>(initialInterval);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <form className="gfl-card w-full max-w-2xl space-y-4 text-sm" onSubmit={async (event) => {
    event.preventDefault();
    if (busy) return;
    const route = validateRoute(draft.polCode, draft.podCode);
    const rule = routeWatchRule.safeParse(draft.rule);
    const settings = validateWatchSettings({ intervalMinutes: interval });
    if (!route.ok) { setError(route.problem); return; }
    if (!rule.success) {
      const issue = rule.error.issues[0];
      const label = labels[issue?.path[0] as Condition];
      const message = issue?.code === "custom" ? issue.message : "Kiểm tra các trường đã bật và thông tin giá.";
      setError(label ? `${label} · ${message}` : message);
      return;
    }
    if (!settings.ok || interval == null) { setError(settings.ok ? "Nhập tần suất kiểm tra." : settings.error); return; }
    setError(""); setBusy(true);
    try { await onSave({ polCode: route.polCode, podCode: route.podCode, rule: rule.data }, interval); }
    catch (e) { setError(e instanceof Error ? e.message : "Không thể lưu theo dõi."); }
    finally { setBusy(false); }
  }}>
    <h3 className="flex items-center gap-2 font-semibold text-slate-900">
      <span className="rounded-lg bg-primary-50 p-2 text-primary-700"><Bell size={16} aria-hidden /></span>
      Theo dõi tuyến
    </h3>
    {live && <Notice tone="warning">{ROUTE_WATCH_LIVE_NOTICE_VI}</Notice>}
    <RouteWatchFields value={draft} onChange={setDraft} interval={interval} onIntervalChange={setInterval}
      prefillRule={prefillRule} priceDefaults={priceDefaults} disabled={busy} />
    {error && <div role="alert"><Notice tone="danger">{error}</Notice></div>}
    <div className="flex flex-wrap gap-2">
      <Button variant="primary" disabled={busy}>{busy ? "Đang lưu…" : "Lưu theo dõi tuyến"}</Button>
      {onClose && <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>Đóng</Button>}
    </div>
  </form>;
}
