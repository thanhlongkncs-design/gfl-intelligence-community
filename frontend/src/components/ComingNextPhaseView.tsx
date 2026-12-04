import {
  formatTransshipment,
  formatTransitDays,
} from "@shared/shipmentInsights";
import { Button } from "./ui";
import React from "react";
import {
  BookmarkCheck,
  ArrowLeft,
  Trash2,
  ArrowUpRight,
  Ship,
  Search,
} from "lucide-react";
import { ModuleId, ScheduleOption, WatchlistEntry } from "@shared/types";

interface ComingNextPhaseViewProps {
  moduleId: ModuleId;
  watchlist: WatchlistEntry[];
  onBackToDashboard: () => void;
  onGoToPlanner: () => void;
  onInspectSchedule: (schedule: ScheduleOption) => void;
  onRemoveWatchlist: (id: string) => void;
}

function formatDayMonth(dateTimeStr: string): string {
  const [datePart] = dateTimeStr.split(" ");
  const parts = datePart.split("-");
  if (parts.length !== 3) return dateTimeStr;
  return `${parts[2]}/${parts[1]}`;
}

export const ComingNextPhaseView: React.FC<ComingNextPhaseViewProps> = ({
  watchlist,
  onBackToDashboard,
  onGoToPlanner,
  onInspectSchedule,
  onRemoveWatchlist,
}) => {
  return (
    <div className="max-w-5xl mx-auto px-6 py-7 space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display font-bold text-lg text-slate-900 flex items-center gap-2">
            <BookmarkCheck className="w-5 h-5 text-primary-600" />
            <span>Theo dõi & Cảnh báo ({watchlist.length} phương án)</span>
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Danh sách các phương án lịch tàu và yêu cầu vận chuyển đang được
            theo dõi.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            onClick={onBackToDashboard}
            className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Về Tổng quan</span>
          </Button>

          <Button variant="primary" onClick={onGoToPlanner}
            className="inline-flex items-center gap-1.5 transition-colors cursor-pointer">
            <Search className="w-3.5 h-3.5" />
            <span>Tìm phương án mới</span>
          </Button>
        </div>
      </div>

      {/* Saved Watchlist List */}
      {watchlist.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center space-y-3">
          <div className="w-10 h-10 rounded-full bg-slate-100 text-slate-500 flex items-center justify-center mx-auto">
            <Ship className="w-5 h-5" />
          </div>
          <div className="font-display font-semibold text-sm text-slate-900">
            Chưa có chuyến tàu nào được lưu theo dõi
          </div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Bạn có thể nhấn &ldquo;Lưu để theo dõi&rdquo; ở bất kỳ phương án
            lịch tàu nào trong màn hình Tìm phương án để lưu vào danh sách này.
          </p>
          <div className="pt-2">
            <Button variant="primary" onClick={onGoToPlanner}
              className="cursor-pointer">
              Chuyển đến Tìm phương án
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {watchlist.map((entry) => (
            <div
              key={entry.schedule.id}
              className="bg-white p-5 rounded-xl border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-2xs"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-display font-bold text-sm text-slate-900">
                    {entry.schedule.motherVessel}
                  </span>
                  <span className="text-slate-300">·</span>
                  <span className="text-xs text-slate-600">
                    {entry.schedule.pol.name}:{" "}
                    <strong className="font-mono-tabular">
                      {formatDayMonth(entry.schedule.etd)}
                    </strong>{" "}
                    → {entry.schedule.pod.name}:{" "}
                    <strong className="font-mono-tabular">
                      {formatDayMonth(entry.schedule.eta)}
                    </strong>
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                  <span>
                    Transit: {formatTransitDays(entry.schedule.transitDays)}
                  </span>
                  <span>·</span>
                  <span>
                    {formatTransshipment(entry.schedule)}
                  </span>
                  {entry.linkedCustomer && (
                    <>
                      <span>·</span>
                      <span className="text-primary-700 font-medium">
                        Khách hàng: {entry.linkedCustomer}
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <Button
                  onClick={() => onInspectSchedule(entry.schedule)}
                  className="px-3.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 flex items-center gap-1 cursor-pointer"
                >
                  <span>Xem chi tiết</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </Button>
                <Button
                  onClick={() => onRemoveWatchlist(entry.schedule.id)}
                  title="Bỏ theo dõi"
                  className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
