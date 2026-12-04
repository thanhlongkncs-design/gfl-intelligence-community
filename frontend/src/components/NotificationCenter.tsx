import React, { useState } from "react";
import { BellRing, CheckCheck, Settings2, ArrowLeft, Smartphone } from "lucide-react";
import type { AppNotification } from "../useNotifications";
import { Button, Input, Notice, VisibilityFilter } from "./ui";
import { usePushSettings } from '../useNotifications';
import { PUSH_CATEGORIES, notificationCategory } from '@shared/watchSettings';
import { StatusBadge, type Tone } from "./layout";

type Group = "all" | "unread" | "price" | "deadline" | "schedule";
const GROUPS: Array<[Group, string]> = [
  ["all", "Tất cả"],
  ["unread", "Chưa đọc"],
  ["price", "Giá"],
  ["deadline", "Hạn chót"],
  ["schedule", "Lịch & vận hành"],
];
const groupOf = (n: AppNotification): Exclude<Group, "all" | "unread"> | "system" =>
  notificationCategory(n.type);
const TYPE_LABEL: Record<string, [string, Tone]> = {
  price: ["Giá", "info"],
  deadline: ["Hạn chót", "warn"],
  schedule: ["Lịch & vận hành", "neutral"],
  system: ["Hệ thống", "danger"],
};
const SEVERITY_DOT: Record<string, string> = { info: "bg-sky-500", warning: "bg-amber-500", critical: "bg-red-600" };

/** "5 phút trước" style age; absolute time stays in the title attribute. */
export function ageVi(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "vừa xong";
  if (s < 3600) return `${Math.floor(s / 60)} phút trước`;
  if (s < 86400) return `${Math.floor(s / 3600)} giờ trước`;
  return `${Math.floor(s / 86400)} ngày trước`;
}

/** Persisted in-app notifications: filter, read state, deep links. Pure view over useNotifications. */
export function NotificationCenter({
  items,
  unread,
  more,
  onLoadMore,
  onOpen,
  onMarkAllRead,
  visibility,
}: {
  items: AppNotification[];
  unread: number;
  more: boolean;
  onLoadMore: () => void;
  onOpen: (n: AppNotification) => void;
  onMarkAllRead: () => void;
  visibility?: { hidden:boolean; busy:boolean; error:string; feedback:string; onChange:(hidden:boolean)=>void; onApply:(ids:string[])=>void };
}) {
  const [group, setGroup] = useState<Group>("all");
  const [settings, setSettings] = useState(false);
  const visible = items.filter((n) => (group === "all" ? true : group === "unread" ? !n.read_at : groupOf(n) === group));
  return (
    <div data-testid="notification-center" className="space-y-2">
      <Button type="button" onClick={() => setSettings(v => !v)} aria-expanded={settings}
        className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-slate-600 hover:bg-slate-100">
        {settings ? <ArrowLeft className="h-3.5 w-3.5" /> : <Settings2 className="h-3.5 w-3.5" />}
        {settings ? 'Về thông báo' : 'Cài đặt thông báo'}
      </Button>
      {settings ? <NotificationSettings /> : <>
      {visibility && <div className="flex flex-wrap items-center gap-2">
        <VisibilityFilter hidden={visibility.hidden} onChange={visibility.onChange} disabled={visibility.busy} />
        <Button variant="secondary" disabled={visibility.busy || !items.some(n=>visibility.hidden || n.read_at)} onClick={()=>visibility.onApply(items.filter(n=>visibility.hidden || n.read_at).map(n=>n.id).slice(0,100))}>
          {visibility.hidden ? 'Khôi phục thông báo đã tải' : 'Xóa thông báo đã đọc đã tải'}
        </Button>
        {visibility.error && <p role="alert" className="text-xs text-red-700">{visibility.error}</p>}
        {visibility.feedback && <p role="status" className="text-xs text-slate-500">{visibility.feedback}</p>}
      </div>}
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Lọc thông báo">
          {GROUPS.map(([id, label]) => (
            <Button
              key={id}
              type="button"
              aria-pressed={group === id}
              onClick={() => setGroup(id)}
              className="gfl-button gfl-button-sm border border-slate-200 px-2 text-[11px]"
            >
              {label}
            </Button>
          ))}
        </div>
        <Button
          type="button"
          disabled={!unread || visibility?.hidden}
          onClick={onMarkAllRead}
          className="shrink-0 inline-flex items-center gap-1 text-[11px] text-primary-700 disabled:text-slate-400"
          title="Đánh dấu tất cả đã đọc"
        >
          <CheckCheck className="h-3.5 w-3.5" aria-hidden /> Đã đọc hết
        </Button>
      </div>
      {visible.length === 0 ? (
        <div className="py-6 text-center text-xs text-slate-500">
          <BellRing className="mx-auto mb-2 h-5 w-5 text-slate-300" aria-hidden />
          {items.length === 0 ? visibility?.hidden ? 'Chưa có thông báo đã xóa.' : "Chưa có thông báo. Cảnh báo giá, hạn chót và thay đổi lịch sẽ hiện ở đây." : "Không có thông báo khớp bộ lọc."}
        </div>
      ) : (
        <ul className="max-h-[50dvh] space-y-1.5 overflow-y-auto" aria-label="Danh sách thông báo">
          {visible.map((n) => {
            const [label, tone] = TYPE_LABEL[groupOf(n)];
            return (
              <li key={n.id}>
                <button
                  type="button"
                  data-testid={`notification-${n.id}`}
                  data-read={n.read_at ? "true" : "false"}
                  onClick={() => onOpen(n)}
                  className={`w-full rounded-lg border px-2.5 py-2 text-left hover:border-primary-300 ${n.read_at ? "border-slate-100 bg-white" : "border-primary-200 bg-primary-50/40"}`}
                >
                  <span className="flex items-start gap-2">
                    <span aria-hidden className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${n.read_at ? "bg-slate-200" : SEVERITY_DOT[n.severity] || "bg-sky-500"}`} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <span className={`text-xs ${n.read_at ? "font-medium text-slate-700" : "font-semibold text-slate-900"}`}>{n.title}</span>
                        <StatusBadge tone={tone}>{label}</StatusBadge>
                      </span>
                      <span className="mt-0.5 block text-[11px] text-slate-600 break-words">{n.body}</span>
                      <span className="mt-0.5 block text-[10px] text-slate-400" title={new Date(n.created_at).toLocaleString("vi-VN")}>
                        {ageVi(n.created_at)}
                      </span>
                    </span>
                  </span>
                </button>
                {visibility && <Button variant="secondary" className="gfl-button-sm" disabled={visibility.busy} aria-label={`${visibility.hidden ? 'Khôi phục' : 'Xóa'} thông báo: ${n.title}`} onClick={()=>visibility.onApply([n.id])}>{visibility.hidden ? 'Khôi phục' : 'Ẩn'}</Button>}
              </li>
            );
          })}
        </ul>
      )}
      {more && (
        <Button type="button" onClick={onLoadMore} className="gfl-button gfl-button-sm w-full border border-slate-200 text-xs">
          Tải thêm
        </Button>
      )}
      </>}
    </div>
  );
}

function NotificationSettings() {
  const push = usePushSettings();
  const labels = { price: 'Giá cước', deadline: 'Hạn chót', schedule: 'Lịch & vận hành', system: 'Trạng thái theo dõi' };
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone;
  return <section aria-label="Cài đặt thông báo" className="space-y-4 py-2 text-xs">
    <div><h2 className="font-display text-sm font-semibold text-slate-900">Luôn nắm thông tin cần xử lý</h2>
      <p className="mt-1 leading-relaxed text-slate-500">Nhận thông báo khi không mở GFL. Nội dung chi tiết chỉ hiển thị sau khi đăng nhập.</p></div>
    {push.loading ? <p role="status" className="py-4 text-slate-500">Đang tải cài đặt…</p> : <>
      {push.error && <div role="alert"><Notice tone="danger">{push.error}</Notice>
        <Button type="button" disabled={push.busy} onClick={push.retry} className="mt-2 underline">Thử lại</Button></div>}
      {push.status && <>
      {push.permission === 'unsupported' ? <Notice tone="info">Trình duyệt này chưa hỗ trợ thông báo đẩy. Bạn vẫn nhận thông báo trong GFL.</Notice>
        : push.permission === 'denied' ? <Notice tone="warning">Thông báo đang bị chặn. Mở cài đặt quyền của trình duyệt để cho phép GFL.</Notice>
        : !push.status?.configured ? <Notice tone="info">Máy chủ chưa bật thông báo đẩy. Thông báo trong GFL vẫn hoạt động.</Notice>
        : <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
          <label className="block text-slate-700">Tên thiết bị
            <Input value={push.label} maxLength={80} onChange={e => push.setLabel(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2" /></label>
          <Button type="button" disabled={push.busy || !push.status} onClick={push.enable}
            className="gfl-button w-full bg-primary-600 px-3 py-2 text-white disabled:opacity-50">{push.busy ? 'Đang lưu…' : 'Bật trên trình duyệt này'}</Button>
          <p className="text-[11px] text-slate-500">{push.permission === 'granted' ? 'Trình duyệt đã cho phép thông báo.' : 'GFL sẽ xin quyền khi bạn bấm bật.'}</p>
        </div>}
      {ios && !installed && <Notice tone="info">Trên iPhone/iPad: Thêm GFL vào Màn hình chính trong menu Chia sẻ, rồi mở ứng dụng đã cài để bật thông báo (iOS 16.4+).</Notice>}
      <fieldset disabled={push.busy || !push.status} className="space-y-2 disabled:opacity-60">
        <legend className="mb-2 font-semibold text-slate-800">Thông báo đẩy của tôi</legend>
        <label className="flex items-center gap-2 rounded-lg border border-slate-200 p-2.5">
          <input type="checkbox" checked={push.preferences.enabled} onChange={e => void push.save({ ...push.preferences, enabled: e.target.checked })} />
          Nhận thông báo đẩy trên các thiết bị đã bật</label>
        {PUSH_CATEGORIES.map(category => <label key={category} className="flex items-center justify-between gap-3 px-2.5 py-1">
          {labels[category]}<input type="checkbox" checked={push.preferences.categories[category]} onChange={e => void push.save({ ...push.preferences, categories: { ...push.preferences.categories, [category]: e.target.checked } })} />
        </label>)}
      </fieldset>
      <div className="space-y-2"><h3 className="font-semibold text-slate-800">Thiết bị đã bật</h3>
        {!push.status?.devices.length ? <p className="rounded-lg bg-slate-50 p-3 text-slate-500">Chưa có thiết bị nào. Bật trên trình duyệt này để bắt đầu.</p>
          : <ul className="space-y-2">{push.status.devices.map(device => <li key={device.id} className="flex items-center gap-2 rounded-lg border border-slate-200 p-2.5">
            <Smartphone className="h-4 w-4 shrink-0 text-slate-400" aria-hidden /><span className="min-w-0 flex-1 break-words">{device.label}</span>
            <Button type="button" disabled={push.busy} onClick={() => void push.revoke(device.id)} aria-label={`Thu hồi ${device.label}`} className="shrink-0 rounded-md px-2 py-1 text-red-700 hover:bg-red-50">Thu hồi</Button>
          </li>)}</ul>}
      </div>
      </>}
    </>}
  </section>;
}
