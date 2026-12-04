import { navigation } from "./navigation";
import { Button } from "./ui";
import React, { useId } from "react";
import { PanelLeftClose, PanelLeftOpen, Ship } from "lucide-react";
import { AiTile } from "./AiMark";
import { ModuleId } from "@shared/types";

interface SidebarProps {
  activeModule: ModuleId;
  onSelectModule: (id: ModuleId) => void;
  watchlistCount: number;
  requestsCount: number;
  alertsActionCount?: number;
  onOpenCopilot: () => void;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeModule,
  onSelectModule,
  watchlistCount,
  alertsActionCount = 0,
  onOpenCopilot,
  collapsed = false,
  onToggleCollapsed,
}) => {
  const navId = useId();
  const toggleLabel = collapsed ? "Mở rộng thanh điều hướng" : "Thu gọn thanh điều hướng";
  const navItems = navigation.map((item) => ({
    ...item,
    badgeCount:
      item.id === "watchlist" && (alertsActionCount > 0 || watchlistCount > 0)
        ? alertsActionCount || watchlistCount
        : undefined,
  }));

  return (
    <aside className="gfl-navigation gfl-shell" data-collapsed={collapsed || undefined}>
      <div className={`flex h-14 shrink-0 items-center border-b border-white/10 ${collapsed ? "justify-center" : "gap-2 px-3"}`}>
        {!collapsed && (
          <>
            <div className="grid size-8 shrink-0 place-items-center rounded-xl bg-brand-700 text-white">
              <Ship className="size-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1 truncate font-display text-xs font-bold text-white">
              GFL <span className="text-brand-400">Intelligence</span>
            </div>
          </>
        )}
        {onToggleCollapsed && (
          <Button type="button" aria-label={toggleLabel} title={toggleLabel}
            aria-expanded={!collapsed} aria-controls={navId}
            onClick={onToggleCollapsed} className="grid size-9 shrink-0 place-items-center rounded-lg text-slate-300 hover:bg-white/10 hover:text-white">
            {collapsed ? <PanelLeftOpen className="size-4" aria-hidden="true" /> : <PanelLeftClose className="size-4" aria-hidden="true" />}
          </Button>
        )}
      </div>

      <div className={`min-h-0 flex-1 overflow-y-auto py-3 ${collapsed ? "px-2" : "px-2.5"}`}>
        <nav id={navId} aria-label="Điều hướng chính" className="space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeModule === item.id;
            const badgeLabel = item.badgeCount === undefined ? undefined
              : alertsActionCount > 0 ? `Cảnh báo cần xử lý: ${alertsActionCount}` : `Mục theo dõi hoạt động: ${watchlistCount}`;
            const badgeId = `${navId}-${item.id}-count`;
            return (
              <Button
                key={item.id}
                onClick={() => onSelectModule(item.id)}
                aria-current={isActive ? "page" : undefined}
                aria-label={item.label}
                aria-describedby={badgeLabel ? badgeId : undefined}
                title={collapsed ? [item.label, badgeLabel].filter(Boolean).join(" · ") : undefined}
                className={`relative flex min-h-10 w-full items-center rounded-xl text-left transition-colors cursor-pointer ${collapsed ? "justify-center" : "justify-between px-2.5 py-2"} ${
                  isActive
                    ? "bg-white/10 text-white font-medium"
                    : "text-slate-300 hover:bg-white/5 hover:text-white"
                }`}
              >
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full bg-brand-500"
                  />
                )}
                <div className="flex items-center gap-2.5 min-w-0">
                  <Icon
                    aria-hidden="true"
                    className={`w-4 h-4 shrink-0 ${
                      isActive ? "text-brand-400" : "text-slate-400"
                    }`}
                  />
                  {!collapsed && <span className="text-xs whitespace-normal leading-5">{item.label}</span>}
                </div>

                {badgeLabel && (
                  <span id={badgeId} role="img" aria-label={badgeLabel} title={badgeLabel} className={`rounded-md font-mono-tabular ${collapsed
                    ? "absolute right-0.5 top-0 px-0.5 text-[9px] leading-4"
                    : "ml-1 shrink-0 px-1.5 py-0.5 text-[11px]"} ${alertsActionCount > 0 ? "bg-amber-300 text-ink-950" : "bg-white/10 text-white"}`}>
                    {collapsed && item.badgeCount! > 99 ? "99+" : item.badgeCount}
                  </span>
                )}
              </Button>
            );
          })}
        </nav>
      </div>

      {/* Footer: opens GFL AI (same panel as the toolbar launcher); a distinct
          accessible name from "Mở Trợ lý GFL" keeps both buttons uniquely targetable. */}
      <Button
        onClick={onOpenCopilot}
        aria-label="Mở Trợ lý GFL từ menu điều hướng"
        title="GFL AI · Trợ lý GFL"
        className={`m-2.5 flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 text-left text-xs font-semibold text-white transition-colors hover:bg-white/10 cursor-pointer ${collapsed ? "min-h-10 justify-center" : "px-3 py-2.5"}`}
      >
        <AiTile size={20} className="!rounded-md" />
        {!collapsed && "Trợ lý AI GFL"}
      </Button>
    </aside>
  );
};
