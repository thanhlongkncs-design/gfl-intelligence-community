import React, { useEffect, useId, useRef, useState } from "react";
import { Bookmark, BookmarkCheck, Bell } from "lucide-react";
import type { ScheduleOption } from "@shared/types";
import {
  INTERVAL_MINUTES, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES, CUTOFF_CATEGORIES, REMINDER_HOURS,
  formatWatchDuration, type WatchMonitoringInfo,
  resolveWatchSettings,
  validateWatchSettings,
  type WatchSettings,
  type WatchSettingsPatch,
} from "@shared/watchSettings";
import { Button, Disclosure, Input, Select } from "./ui";
import { api } from "../api/operationsApi";
import { fetchCarrierStatus, type CarrierRuntimeStatus } from '../api/carrierApi';
import { ViewportDrawer } from "./layout";

export function WatchMonitoringSummary({ monitoring, requested }: { monitoring?: WatchMonitoringInfo | null; requested: number }) {
  return <div className="space-y-1 text-[11px] leading-relaxed text-slate-500" aria-label="Tần suất theo dõi">
    <p>Yêu cầu của tôi: {formatWatchDuration(requested)}.</p>
    {monitoring?.sharedIntervalMinutes !== undefined && <p>Chu kỳ chung hiện tại: {formatWatchDuration(monitoring.sharedIntervalMinutes)}.</p>}
    <p>Mục dùng chung xét chu kỳ ngắn nhất của những người đang theo dõi.</p>
    {!monitoring ? <p>Chưa xác nhận trạng thái giám sát nền. Tần suất này là yêu cầu, không phải cam kết cập nhật.</p> : <>
      <p>Tự kiểm tra LIVE (admin cài đặt): {monitoring.liveEnabled ? "đang bật" : "đang tắt"}.</p>
      {monitoring.subscriptionActive === false && <p>Theo dõi của bạn đang tạm dừng; không nhận cảnh báo. Mục chung có thể vẫn được kiểm tra cho người khác.</p>}
      {!monitoring.schedulerEnabled ? <p>Bộ lập lịch đang tắt; không tự kiểm tra.</p>
        : monitoring.active === false ? <p>Mục này đang tạm dừng; không tự kiểm tra.</p>
        : monitoring.dataKind === 'TEST' ? <p>TEST/MOCK: kiểm tra dữ liệu mô phỏng.</p>
        : !monitoring.liveEnabled && <p>Không tự gọi hãng khi LIVE nền đang tắt.</p>}
    </>}
    <p>Lượt chạy thực tế phụ thuộc worker, quota, cache và khoảng cách gọi tối thiểu của hãng; không bảo đảm có dữ liệu mới sau mỗi chu kỳ.</p>
  </div>;
}

const CUTOFF_LABELS = { SI: 'SI / Chứng từ', VGM: 'VGM', CY: 'CY / FCL closing', DG: 'DG / Hàng nguy hiểm', OTHER: 'Khác / Chưa phân loại' };

/** One shared form; preferences and carrier evidence remain separate. */
export function WatchSettingsForm({ initial, canWatchPrice, submitLabel, busy, onSubmit, monitoring, inDrawer = false }: {
  initial?: unknown; canWatchPrice: boolean; submitLabel: string; busy?: boolean;
  onSubmit: (patch: WatchSettingsPatch) => void | Promise<void>; monitoring?: WatchMonitoringInfo;
  inDrawer?: boolean;
}) {
  const start = resolveWatchSettings(initial), id = useId();
  const [value, setValue] = useState<WatchSettings>(start);
  const [custom, setCustom] = useState(!INTERVAL_MINUTES.some(m => m === start.intervalMinutes));
  const [minutes, setMinutes] = useState(String(start.intervalMinutes));
  const [runtime, setRuntime] = useState<WatchMonitoringInfo | null>(monitoring ?? null);
  const [provider, setProvider] = useState<CarrierRuntimeStatus | null>(null);
  const [error, setError] = useState(''), [saving, setSaving] = useState(false);
  useEffect(() => {
    if (monitoring) { setRuntime(monitoring); return; }
    let active = true;
    api<{dataKind:string;monitoring?: Omit<WatchMonitoringInfo,'dataKind'>}>('runtime').then(r => {
      if (active && r.monitoring) setRuntime({ ...r.monitoring, dataKind:r.dataKind });
    }).catch(() => {});
    return () => { active = false; };
  }, [monitoring]);
  useEffect(() => {
    let active = true;
    void fetchCarrierStatus().then(status => { if (active) setProvider(status); });
    return () => { active = false; };
  }, []);
  const offsets = [...new Set([...REMINDER_HOURS,...value.deadlineOffsetsHours])].sort((a,b) => b-a);
  const selected = value.cutoffCategories;
  const technicalDetails = <>
    <WatchMonitoringSummary monitoring={runtime} requested={value.intervalMinutes} />
      {runtime?.dataKind === 'LIVE' && provider && <div className="space-y-1 text-[11px] text-slate-600" aria-label="Giới hạn nguồn dữ liệu">
        {(['schedules','prices'] as const).map(source => {
          const quota=provider.liveQuota?.[source];
          const wanted=source==='prices' ? canWatchPrice && value.alerts.price : value.alerts.schedule || selected.length>0;
          if (!wanted || !quota || (source==='prices' ? provider.pricesMode : provider.schedulesMode)!=='LIVE') return null;
          const minimum=quota.minIntervalMs<60000 ? `${Math.ceil(quota.minIntervalMs/1000)} giây` : formatWatchDuration(Math.ceil(quota.minIntervalMs/60000));
          return <p key={source} className={value.intervalMinutes*60000<quota.minIntervalMs || quota.allocation?.monitoring===0 ? 'text-amber-800' : ''}>
            Nguồn {source==='prices' ? 'giá' : 'lịch tàu'}: khoảng cách gọi hãng tối thiểu {minimum}; ngân sách nền {quota.allocation ? `${quota.allocation.monitoring} lượt/24 giờ` : 'dùng chung quỹ ngày'} cho tất cả mục theo dõi.
            {value.intervalMinutes*60000<quota.minIntervalMs && ' Chu kỳ yêu cầu ngắn hơn giới hạn nguồn; không thể gọi hãng theo tần suất này.'}
            {quota.allocation?.monitoring===0 && ' Chưa có ngân sách cho kiểm tra nền.'}
          </p>;
        })}
      </div>}
  </>;
  return <form aria-label="Cài đặt theo dõi" className={inDrawer ? "flex min-h-0 flex-1 flex-col text-sm" : "space-y-4 text-xs"} noValidate onSubmit={async e => {
    e.preventDefault();
    if (saving || busy) return;
    const checked = validateWatchSettings(value);
    if (!checked.ok) { setError(checked.error); return; }
    setError(''); setSaving(true);
    try { await onSubmit(checked.value); }
    catch (e) { setError(e instanceof Error ? e.message : 'Chưa lưu được cài đặt. Vui lòng thử lại.'); }
    finally { setSaving(false); }
  }}>
    <fieldset disabled={busy || saving} className={`space-y-4 disabled:opacity-60 ${inDrawer ? "gfl-drawer-scroll" : ""}`}>
      <label className="block font-semibold text-slate-700">Chu kỳ kiểm tra
        <Select aria-label="Chu kỳ kiểm tra" value={custom ? 'custom' : value.intervalMinutes} onChange={e => {
          const next=e.target.value; setCustom(next==='custom');
          if (next!=='custom') { setValue({...value,intervalMinutes:Number(next)});setMinutes(next); }
        }} className="mt-1 w-full">
          {INTERVAL_MINUTES.map(m => <option key={m} value={m}>Mỗi {formatWatchDuration(m)}</option>)}
          <option value="custom">Tùy chỉnh…</option>
        </Select>
      </label>
      {custom && <label className="block text-slate-700">Số phút tùy chỉnh
        <Input type="number" aria-label="Số phút tùy chỉnh" min={MIN_INTERVAL_MINUTES} max={MAX_INTERVAL_MINUTES} step={1} value={minutes}
          onChange={e => {setMinutes(e.target.value);setValue({...value,intervalMinutes:Number(e.target.value)});}} className="mt-1 w-full" />
        <span className="mt-1 block text-[11px] text-slate-500">Từ 15 phút đến 168 giờ; chỉ nhập số phút nguyên.</span>
      </label>}
      {!inDrawer && technicalDetails}
      <fieldset className="space-y-2"><legend className="mb-2 font-semibold text-slate-700">Báo cho tôi khi có</legend>
        <label className="gfl-check flex items-start gap-2"><Input type="checkbox" checked={value.alerts.schedule}
          onChange={e => setValue({...value,alerts:{...value.alerts,schedule:e.target.checked}})} />Thay đổi lịch tàu, ETA, tàu/chuyến</label>
        <label className="gfl-check flex items-start gap-2"><Input type="checkbox" checked={value.alerts.price && canWatchPrice} disabled={!canWatchPrice}
          onChange={e => setValue({...value,alerts:{...value.alerts,price:e.target.checked}})} />Thay đổi giá (có giá, tăng, giảm, hết giá, phương án rẻ hơn)</label>
        {!canWatchPrice && <p className="text-[11px] text-slate-500">Cần xác nhận hàng hóa (loại container, số lượng, trọng lượng) trước khi theo dõi giá.</p>}
      </fieldset>
      {canWatchPrice && value.alerts.price && <fieldset className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/50 p-3">
        <legend className="px-1 font-semibold text-slate-700">Cảnh báo giá</legend>
        {([['ALL_CHANGES','Mọi thay đổi giá'],['PERCENT_THRESHOLD','Theo ngưỡng phần trăm'],['STATUS_ONLY','Chỉ thay đổi có giá / hết giá']] as const).map(([mode,label]) =>
          <label key={mode} className="flex items-start gap-2"><Input type="radio" name={`${id}-price-mode`} value={mode} checked={value.priceAlertMode===mode}
            onChange={() => setValue({...value,priceAlertMode:mode})} />{label}</label>)}
        {canWatchPrice && value.alerts.price && value.priceAlertMode==='PERCENT_THRESHOLD' && <label className="block">Ngưỡng báo giá (%)
          <Input type="number" aria-label="Ngưỡng báo giá" min={0.1} max={50} step={0.1} value={value.priceThresholdPct}
            onChange={e => setValue({...value,priceThresholdPct:Number(e.target.value)})} className="mt-1 w-full" /></label>}
        <p className="text-[11px] leading-relaxed text-slate-500">So với giá đã báo gần nhất; chỉ so sánh cùng tiền tệ và cấu trúc phí. Phát hiện giá độc lập với nhắc hạn chót. Hết hiệu lực giá vẫn được thông báo.</p>
      </fieldset>}
      <fieldset className="space-y-2"><legend className="mb-2 font-semibold text-slate-700">Hạn chót muốn theo dõi</legend>
        <div className="grid grid-cols-2 gap-2">{CUTOFF_CATEGORIES.map(category => <label key={category} className="gfl-check flex items-start gap-2 rounded-lg border border-slate-200 p-2">
          <Input type="checkbox" checked={selected.includes(category)} onChange={e => {
            const categories=e.target.checked ? [...selected,category] : selected.filter(c => c!==category);
            setValue({...value,cutoffCategories:categories,alerts:{...value.alerts,deadlines:categories.length>0}});
          }} />{CUTOFF_LABELS[category]}</label>)}</div>
        <p className="text-[11px] text-slate-500">Chọn một, nhiều hoặc bỏ tất cả. Chỉ hạn hãng công bố; mã chưa biết được giữ trong nhóm Khác, không suy đoán.</p>
      </fieldset>
      <fieldset disabled={!selected.length} className="space-y-2 disabled:opacity-60"><legend className="mb-2 font-semibold text-slate-700">Nhắc trước hạn đã chọn</legend>
        <p className="text-[11px] text-slate-500">Chọn tối đa 7 mốc; bỏ tất cả nếu chỉ cần báo đổi hạn.</p>
        <div className="flex flex-wrap gap-1.5">{offsets.map(h => <Button key={h} type="button" aria-pressed={value.deadlineOffsetsHours.includes(h)}
          onClick={() => setValue({...value,deadlineOffsetsHours:value.deadlineOffsetsHours.includes(h) ? value.deadlineOffsetsHours.filter(v => v!==h) : [...value.deadlineOffsetsHours,h].sort((a,b) => b-a)})}
          className={`rounded-full border px-2.5 py-1.5 ${value.deadlineOffsetsHours.includes(h) ? 'border-primary-300 bg-primary-50 text-primary-800' : 'border-slate-200 text-slate-600'}`}>{h} giờ</Button>)}</div>
      </fieldset>
      <p className="rounded-lg bg-slate-50 p-3 leading-relaxed text-slate-600" aria-live="polite">
        {!selected.length ? 'Chưa chọn hạn chót; không nhận cảnh báo đổi hạn hoặc nhắc hạn.' : <>Hạn đã chọn: {selected.map(c => CUTOFF_LABELS[c]).join(', ')}.<br />
          {value.deadlineOffsetsHours.length ? `Nhắc tôi trước hạn đã chọn: ${new Intl.ListFormat('vi',{type:'conjunction'}).format([...value.deadlineOffsetsHours].sort((a,b)=>b-a).map(h=>formatWatchDuration(h*60)))}.`
            : 'Không nhắc trước hạn; vẫn báo khi hạn đã chọn thay đổi.'} Chỉ nhắc khi hạn và múi giờ đã được hãng xác nhận.</>}
      </p>
      {inDrawer && <Disclosure title="Thông tin giám sát và giới hạn nguồn">{technicalDetails}</Disclosure>}
    </fieldset>
    <div className={inDrawer ? "gfl-drawer-footer space-y-2" : "space-y-2"}>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      <Button type="submit" variant="primary" className="w-full" disabled={busy || saving}>{saving ? 'Đang lưu…' : submitLabel}</Button>
    </div>
  </form>;
}

/**
 * The Planner's save control: one click saves with sensible defaults (or removes), the bell opens
 * the per-user settings before or after saving.
 */
export function WatchButton({
  schedule,
  isSaved,
  settings,
  canWatchPrice,
  onToggle,
  onSaveSettings,
  monitoring,
}: {
  schedule: ScheduleOption;
  isSaved: boolean;
  settings?: WatchSettings | null;
  monitoring?: WatchMonitoringInfo;
  canWatchPrice: boolean;
  onToggle: (schedule: ScheduleOption) => void;
  onSaveSettings: (schedule: ScheduleOption, patch: WatchSettingsPatch) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const bell = useRef<HTMLButtonElement>(null);
  return (
    <div className="inline-flex gap-1">
      <Button
        type="button"
        onClick={() => onToggle(schedule)}
        title={isSaved ? "Đã lưu theo dõi — bấm để bỏ lưu" : "Lưu để theo dõi"}
        className={`gfl-button-sm !min-h-9 px-2.5 whitespace-nowrap ${
          isSaved ? "bg-teal-50 border-teal-200 text-teal-800" : "border-slate-200 text-slate-700 hover:bg-slate-50"
        }`}
      >
        {isSaved ? (
          <>
            <BookmarkCheck className="w-3.5 h-3.5 text-teal-600" />
            <span>Bỏ lưu</span>
          </>
        ) : (
          <>
            <Bookmark className="w-3.5 h-3.5 text-slate-400" />
            <span>Lưu</span>
          </>
        )}
      </Button>
      <Button
        ref={bell}
        type="button"
        aria-haspopup="dialog"
        aria-label="Cài đặt theo dõi"
        aria-expanded={open}
        title="Cài đặt theo dõi"
        onClick={() => setOpen(!open)}
        className="px-2 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer"
      >
        <Bell className="w-3.5 h-3.5" aria-hidden />
      </Button>
      <ViewportDrawer title="Cài đặt theo dõi" subtitle={schedule.motherVessel || schedule.vesselName}
        open={open} closeLabel="Đóng cài đặt theo dõi" returnFocusRef={bell} onClose={() => setOpen(false)}>
        {open && <WatchSettingsForm
          inDrawer
          initial={settings ?? undefined}
          monitoring={monitoring}
          canWatchPrice={canWatchPrice}
          submitLabel={isSaved ? "Lưu cài đặt" : "Theo dõi với cài đặt này"}
          onSubmit={async (patch) => {
            await onSaveSettings(schedule, patch);
            setOpen(false);
          }}
        />}
      </ViewportDrawer>
    </div>
  );
}
