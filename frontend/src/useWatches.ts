import type { RouteWatchCriteria } from "@shared/routeWatch";
import { useCallback, useEffect, useRef, useState } from "react";
import { monitoringCounts } from "@shared/operationalPresentation";
import { api, OPERATIONS_CHANGED } from "./api/operationsApi";
import { findContextWatch, hasSameRequest, isInWatchContext } from "@shared/watchContext";
import { resolveWatchSettings, type WatchConstraints, type WatchPriceRequest, type WatchSettings, type WatchSettingsPatch, type WatchMonitoringInfo } from "@shared/watchSettings";
import type { ScheduleOption, WatchlistEntry } from "@shared/types";

/**
 * The signed-in user's watches (shared monitors seen through their own subscription).
 * `state` of a row is the user's subscription state: unwatching removes the row from the
 * active list at once, and watching the same option again is idempotent on the server.
 */
export interface RouteFilters {
  polCode: string;
  podCode: string;
}

export async function setWatchState(
  monitorId: string,
  state: "ACTIVE" | "PAUSED" | "CLOSED",
) {
  return api<any>(`operations/monitoring/${monitorId}/subscription`, "PATCH", {
    state,
  });
}

export function useWatches({
  refreshKey,
  showToast,
  searchId,
  rfqId,
  routeFilters,
  priceRequest,
  constraints,
}: {
  /** Changing it (e.g. the active module) triggers a refresh. */
  refreshKey: unknown;
  showToast: (message: string) => void;
  searchId?: string;
  rfqId?: string;
  routeFilters: RouteFilters;
  /** The price request of the current Planner search (null when the cargo is unconfirmed). */
  priceRequest?: WatchPriceRequest | null;
  /** The Planner conditions chosen for this search (used to judge alternatives). */
  constraints?: WatchConstraints | null;
}) {
  const [monitors, setMonitors] = useState<any[]>([]);
  const [alerts, setAlerts] = useState<any[]>([]);
  const inFlight = useRef<Promise<void> | null>(null);
  const pending = useRef(false);
  const refresh = useCallback(function load(): Promise<void> {
    if (inFlight.current) {
      pending.current = true;
      return inFlight.current;
    }
    const request = (async () => {
      const [m, a] = await Promise.all([
        api<any[]>("operations/monitoring?limit=500"),
        api<any[]>("operations/alerts"),
      ]);
      setMonitors(m);
      setAlerts(a);
    })().finally(() => {
      inFlight.current = null;
      if (pending.current) {
        pending.current = false;
        void load().catch(() => {});
      }
    });
    inFlight.current = request;
    return request;
  }, []);
  useEffect(() => {
    void refresh().catch((e) => showToast(e.message));
  }, [refreshKey, refresh]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!document.hidden) void refresh().catch(() => {});
      }, 150);
    };
    const interval = setInterval(schedule, 10000);
    window.addEventListener(OPERATIONS_CHANGED, schedule);
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      clearInterval(interval);
      clearTimeout(timer);
      window.removeEventListener(OPERATIONS_CHANGED, schedule);
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [refresh]);

  const watchlist: WatchlistEntry[] = monitors
    .filter((m) => m.state === "ACTIVE" && m.schedule)
    .map((m) => ({
      schedule: m.schedule,
      savedAt: m.created_at,
      linkedCustomer: m.customer_name,
      monitorId: m.id,
    }));
  const { active: activeCount, actionable: actionableAlerts } =
    monitoringCounts(monitors, alerts);

  // One toggle per itinerary at a time: a second click while the first is in flight would flip it back.
  const saving = useRef(new Set<string>());
  const unwatch = async (scheduleId: string, monitorId?: string) => {
    const m = findContextWatch(monitors, { scheduleId, monitorId, rfqId, request: priceRequest });
    if (!m) return;
    // The row leaves the active list at once; the server answer (or a refresh after a failure) is the truth.
    setMonitors((rows) => rows.filter((r) => r.id !== m.id));
    try {
      await setWatchState(m.id, "CLOSED");
      await refresh();
      showToast("Đã bỏ theo dõi. Xem lại trong Lịch sử.");
    } catch (e) {
      await refresh().catch(() => {});
      showToast(e instanceof Error ? e.message : "Không thể lưu.");
    }
  };
  const toggle = async (schedule: ScheduleOption, settings?: WatchSettingsPatch) => {
    if (saving.current.has(schedule.id)) {
      if (settings) throw new Error('Mục này đang được lưu. Vui lòng đợi rồi lưu cài đặt lại.');
      return;
    }
    saving.current.add(schedule.id);
    try {
      // Saved from any earlier search of the same itinerary: toggling removes it, it never duplicates it.
      if (findContextWatch(monitors, { scheduleId: schedule.id, rfqId, request: priceRequest })) {
        await unwatch(schedule.id);
        return;
      }
      setMonitors((rows) => [
        ...rows,
        {
          id: `pending:${schedule.id}`,
          state: "ACTIVE",
          target_kind: "ITINERARY",
          schedule,
          baseline: { scheduleId: schedule.id, ...(priceRequest ? { request: priceRequest } : {}) },
          rfq_id: rfqId ?? null,
          customer_id: null,
          is_creator: true,
          created_at: new Date().toISOString(),
          version: 1,
        },
      ]);
      try {
        await api("operations/monitoring", "POST", {
          searchId,
          scheduleId: schedule.id,
          rfqId,
          ...(priceRequest ? { request: priceRequest } : {}),
          ...(constraints ? { constraints } : {}),
          ...(settings ? { settings } : {}),
        });
        await refresh();
        showToast("Đã lưu theo dõi.");
      } catch (e) {
        await refresh().catch(() => {});
        showToast(e instanceof Error ? e.message : "Không thể lưu.");
        if (settings) throw e;
      }
    } finally {
      saving.current.delete(schedule.id);
    }
  };
  /** The caller's settings for a sailing watched in the current context (null when not watched). */
  const watchSettingsFor = (scheduleId: string): { monitorId: string; settings: WatchSettings; priceState: any; monitoring?: WatchMonitoringInfo } | null => {
    const m = findContextWatch(monitors, { scheduleId, rfqId, request: priceRequest });
    return m && !String(m.id).startsWith("pending:")
      ? { monitorId: m.id, settings: resolveWatchSettings((m as any).settings), priceState: (m as any).price_state ?? null, monitoring: m.monitoring }
      : null;
  };
  const saveWatchSettings = async (schedule: ScheduleOption, patch: WatchSettingsPatch) => {
    const current = watchSettingsFor(schedule.id);
    try {
      if (!current) {
        await toggle(schedule, patch);
        return;
      }
      await api(`operations/monitoring/${current.monitorId}/subscription`, "PATCH", { settings: patch });
      await refresh();
      showToast("Đã lưu cài đặt theo dõi.");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Không thể lưu.");
      throw e;
    }
  };
  const isRouteWatched = monitors.some((m) => m.target_kind === "ROUTE_REQUIREMENT" && m.baseline.rule
    && isInWatchContext(m, rfqId) && m.baseline.polCode === routeFilters.polCode && m.baseline.podCode === routeFilters.podCode
    && m.state === "ACTIVE");
  const watchRoute = async (criteria: RouteWatchCriteria, intervalMinutes: number) => {
    await api("operations/monitoring", "POST", {
      targetKind: "ROUTE_REQUIREMENT", rfqId, criteria, settings: { intervalMinutes },
    });
    await refresh();
    showToast("Đã lưu theo dõi tuyến.");
  };
  // Sailings already watched in THIS request/customer context (Planner "đã lưu" markers).
  const watchedHereIds = monitors
    .filter((m) => m.state === "ACTIVE" && m.target_kind !== "ROUTE_REQUIREMENT" && m.baseline?.scheduleId && isInWatchContext(m, rfqId) && hasSameRequest(m, priceRequest))
    .map((m) => m.baseline.scheduleId as string);
  return {
    monitors,
    alerts,
    refresh,
    watchlist,
    watchedHereIds,
    watchSettingsFor,
    saveWatchSettings,
    canWatchPrice: Boolean(priceRequest),
    activeCount,
    actionableAlerts,
    unwatch,
    toggle,
    isRouteWatched,
    watchRoute,
  };
}
