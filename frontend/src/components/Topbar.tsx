import { AccountProfile } from "./AccountProfile";
import { useNotifications } from "../useNotifications";
import { NotificationCenter } from "./NotificationCenter";
import { useOverlay } from "./useOverlay";
import { navigation } from "./navigation";
import { Button } from "./ui";
import React, { useState } from "react";
import {
  Bell,
  BookmarkCheck,
  Trash2,
  ArrowUpRight,
  Menu,
  Search,
} from "lucide-react";
import {
  CarrierIntegrationMode,
  ModuleId,
  ScheduleOption,
  WatchlistEntry,
} from "@shared/types";

interface TopbarProps {
  account: { email: string; dataKind: string };
  onLogout: () => void;
  activeModule: ModuleId;
  onSelectModule: (id: ModuleId) => boolean;
  watchlist: WatchlistEntry[];
  onRemoveFromWatchlist: (scheduleId: string, monitorId?: string) => void;
  onInspectWatchlistSchedule: (schedule: ScheduleOption) => void;
  onToggleMobileMenu: () => void;
  /** Effective backend data source per API (from /api/carriers/status). */
  dataMode?: {
    schedules: CarrierIntegrationMode;
    prices: CarrierIntegrationMode;
  };
  onOpenCommand?: () => void;
  copilotLauncher?: React.ReactNode;
}

const MODULE_TITLES = Object.fromEntries(
  navigation.map((n) => [n.id, n.label]),
);

export const Topbar: React.FC<TopbarProps> = ({
  account,
  onLogout,
  activeModule,
  onSelectModule,
  watchlist,
  onRemoveFromWatchlist,
  onInspectWatchlistSchedule,
  onToggleMobileMenu,
  dataMode = { schedules: "MOCK", prices: "MOCK" },
  onOpenCommand,
  copilotLauncher,
}) => {
  const [showNotifications, setShowNotifications] = useState(false);
  const [panelTab, setPanelTab] = useState<"notifications" | "watching">("notifications");
  const notifications = useNotifications(true);
  const notificationRef = useOverlay(
    showNotifications,
    () => setShowNotifications(false),
    false,
  );

  return (
    <header className="min-h-14 bg-white/95 backdrop-blur border-b border-slate-200/80 px-3 lg:px-6 py-2 flex items-center justify-between gap-2 shrink-0 relative z-20">
      {/* Workspace title, business environment and carrier sources are distinct. */}
      <div className="flex items-center gap-2 min-w-0">
        <Button
          onClick={onToggleMobileMenu}
          className="lg:hidden min-h-10 min-w-10 shrink-0 p-1.5 rounded-lg text-slate-600 hover:bg-slate-100"
          aria-label="Mở menu"
        >
          <Menu className="w-5 h-5" />
        </Button>

        <p className="font-display font-semibold text-sm lg:text-base text-slate-900 min-w-0 truncate">
          {MODULE_TITLES[activeModule]}
        </p>

        <span className="text-[10px] font-semibold shrink-0 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5" title="Môi trường dữ liệu nghiệp vụ">{account.dataKind}</span>
        <span
          title={
            dataMode.schedules === "LIVE" || dataMode.prices === "LIVE"
              ? `Lịch tàu: ${dataMode.schedules} · Giá cước: ${dataMode.prices}`
              : "Sử dụng dữ liệu lịch tàu & giá cước mẫu để trình diễn"
          }
          className={`hidden sm:inline-flex items-center gap-1.5 text-[11px] font-semibold whitespace-nowrap px-2 py-0.5 rounded-full border ${
            dataMode.schedules === "LIVE" || dataMode.prices === "LIVE"
              ? "text-emerald-700 bg-emerald-50 border-emerald-200"
              : "text-brand-700 bg-brand-50 border-brand-200"
          }`}
        >
          <span
            aria-hidden="true"
            className={`w-1.5 h-1.5 rounded-full ${
              dataMode.schedules === "LIVE" || dataMode.prices === "LIVE"
                ? "bg-emerald-500"
                : "bg-brand-500"
            }`}
          />
          {dataMode.schedules === "LIVE" && dataMode.prices === "LIVE"
            ? "LIVE"
            : dataMode.schedules === "LIVE"
              ? "LIVE lịch tàu · MOCK giá"
              : dataMode.prices === "LIVE"
                ? "MOCK lịch tàu · LIVE giá"
                : "MOCK"}
        </span>
      </div>

      {/* Right: Quick command, Notifications & User Profile */}
      <div className="flex items-center gap-1 sm:gap-2 shrink-0">
        {onOpenCommand && (
          <Button
            type="button"
            onClick={onOpenCommand}
            aria-label="Tìm nhanh"
            title="Tìm nhanh tuyến, mở màn hình hoặc hỏi Trợ lý AI (Ctrl+K)"
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-500 hover:border-primary-300 hover:text-slate-700 cursor-pointer"
          >
            <Search className="h-3.5 w-3.5" />
            <span className="hidden md:inline">Tìm nhanh…</span>
            <kbd className="hidden md:inline rounded border border-slate-200 bg-white px-1 text-[10px]">
              Ctrl K
            </kbd>
          </Button>
        )}
        {copilotLauncher}
        <div className="relative">
          <Button
            onClick={() => setShowNotifications((prev) => !prev)}
            className="p-2 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition-colors relative cursor-pointer"
            aria-expanded={showNotifications}
            aria-controls="watchlist-notifications"
            aria-label="Thông báo & Chuyến đang theo dõi"
            aria-describedby={notifications.unread > 0 ? "notification-unread-text" : undefined}
            title="Thông báo & Chuyến đang theo dõi"
          >
            <Bell className="w-4 h-4" />
            {notifications.unread > 0 ? (
              <span
                id="notification-unread-text"
                aria-label={`${notifications.unread} thông báo chưa đọc`}
                data-testid="notification-badge"
                className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 rounded-full bg-primary-600 text-[10px] font-semibold leading-4 text-white text-center"
              >
                {notifications.unread > 9 ? "9+" : notifications.unread}
              </span>
            ) : (
              watchlist.length > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-slate-300" />
              )
            )}
          </Button>

          {showNotifications && (
            <div
              ref={notificationRef}
              id="watchlist-notifications"
              role="region"
              aria-label="Thông báo và chuyến đang theo dõi"
              className="fixed left-3 right-3 sm:left-auto sm:right-4 mt-2 sm:w-80 max-h-[70dvh] overflow-y-auto bg-white rounded-xl border border-slate-200 shadow-lg p-4 z-50"
            >
              <div className="flex items-center justify-between pb-2.5 mb-2.5 border-b border-slate-100">
                <div className="flex gap-1" role="tablist" aria-label="Thông báo và theo dõi">
                  <Button
                    role="tab"
                    aria-selected={panelTab === "notifications"}
                    onClick={() => setPanelTab("notifications")}
                    className={`rounded-md px-2 py-1 text-xs font-semibold ${panelTab === "notifications" ? "bg-primary-50 text-primary-800" : "text-slate-500"}`}
                  >
                    Thông báo{notifications.unread ? ` (${notifications.unread})` : ""}
                  </Button>
                  <Button
                    role="tab"
                    aria-selected={panelTab === "watching"}
                    onClick={() => setPanelTab("watching")}
                    className={`rounded-md px-2 py-1 text-xs font-semibold flex items-center gap-1 ${panelTab === "watching" ? "bg-primary-50 text-primary-800" : "text-slate-500"}`}
                  >
                    <BookmarkCheck className="w-3.5 h-3.5 text-primary-600" />
                    Đang theo dõi ({watchlist.length})
                  </Button>
                </div>
                <Button
                  onClick={() => setShowNotifications(false)}
                  className="text-xs text-slate-400 hover:text-slate-600"
                >
                  Đóng
                </Button>
              </div>

              {panelTab === "notifications" ? (
                <NotificationCenter
                  items={notifications.items}
                  unread={notifications.unread}
                  more={notifications.more}
                  onLoadMore={notifications.loadMore}
                  onMarkAllRead={() => void notifications.markAllRead()}
                  visibility={{hidden:notifications.hidden,busy:notifications.visibilityBusy,error:notifications.visibilityError,feedback:notifications.visibilityFeedback,onChange:notifications.setHidden,onApply:ids=>void notifications.changeVisibility(ids)}}
                  onOpen={(n) => {
                    void notifications.markRead(n.id);
                    setShowNotifications(false);
                    // The app's hash router opens the right module and record.
                    window.location.hash = n.deep_link;
                  }}
                />
              ) : watchlist.length === 0 ? (
                <div className="py-5 text-center text-xs text-slate-500">
                  Chưa có chuyến tàu nào trong danh sách theo dõi.
                </div>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto">
                  {watchlist.map((entry) => (
                    <div
                      key={entry.monitorId || entry.schedule.id}
                      className="p-2.5 rounded-lg border border-slate-100 bg-slate-50/70 flex items-start justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-900 truncate">
                          {entry.schedule.motherVessel}
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono-tabular mt-0.5">
                          {entry.schedule.pol.name} → {entry.schedule.pod.name}
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono-tabular">
                          ETD {entry.schedule.etd.split(" ")[0]} · ETA{" "}
                          {entry.schedule.eta.split(" ")[0]}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <Button
                          onClick={() => {
                            if (!onSelectModule("planner")) return;
                            setShowNotifications(false);
                            onInspectWatchlistSchedule(entry.schedule);
                          }}
                          className="p-1 rounded text-primary-600 hover:bg-primary-50"
                          title="Xem chi tiết"
                        >
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </Button>
                        <Button
                          onClick={() =>
                            onRemoveFromWatchlist(
                              entry.schedule.id,
                              entry.monitorId,
                            )
                          }
                          className="p-1 rounded text-slate-400 hover:text-red-600"
                          title="Bỏ theo dõi"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <AccountProfile email={account.email} dataKind={account.dataKind} dataMode={dataMode} onLogout={onLogout} />
      </div>
    </header>
  );
};
