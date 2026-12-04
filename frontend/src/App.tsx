import type { RouteWatchMatch } from "@shared/routeWatch";
import { CarrierIntegrations } from "./components/CarrierIntegrations";
import { rfqPlannerWeight } from "@shared/operations";
import { pricingConditionsForFilters } from "@shared/aiGrounding";
import { resolvePlannerDeparture } from "@shared/plannerPresets";
import { CopilotLauncher } from "./components/CopilotLauncher";
import { allowNavigation } from "./components/navigation";
import { useOverlay } from "./components/useOverlay";
import { PageHeader, Button, ErrorBoundary, useNow } from "./components/ui";
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import { api } from "./api/operationsApi";
import { operationalContextKey } from "@shared/operationalPresentation";
import { useWatches } from "./useWatches";
import { watchConstraintsFromFilters, watchPriceRequestFromFilters } from "@shared/watchSettings";
import { useOperationalRequests } from "./useOperationalRequests";
import type { OperationalCopilotRefs } from "@shared/operations";
import { ShippingWorkspace } from "./components/ShippingWorkspace";
import { WatchlistWorkspace } from "./components/WatchlistWorkspace";
import {
  QuotationsWorkspace,
  type QuoteContext,
} from "./components/QuotationsWorkspace";
import { buildShipmentOptions } from "@shared/shipmentOptions";
import { OperationsTools, RequestCustomerSelection } from "./components/OperationsTools";
import type { OperationalRequest } from "@shared/operations";
import { confirmPlannerCargoField } from "@shared/carrierCore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isOptimizationPriority,
  ContainerEquipmentType,
  DemoFreightRateOffer,
  LinkedRequestContext,
  ModuleId,
  OptimizationPriority,
  PlannerCargoField,
  PlannerSearchFilters,
  type QuoteOfferSelection,
  ScheduleOption,
  ServiceMode,
  SmartEmailRequest,
} from "@shared/types";
import { isUsablePortCode, normalizeUnlocode, validateRoute } from "@shared/ports";
import {
  computeRouteIntelligence,
  filterPlannerOptions,
  normalizeDateString,
  parseExtractedQuantity,
} from "@shared/intelligence";
import {
  buildInitialPlannerSearchFilters,
  CarrierExecutionResult,
  markUnconfirmedCargo,
  type LiveFetchPolicy,
  stripUnconfirmedDemoCargo,
} from "@shared/carrierCore";
import {
  type CarrierRuntimeStatus,
  executeAuthoritativeCarrierSearch,
  fetchCarrierStatus,
} from "./api/carrierApi";
import { Sidebar } from "./components/Sidebar";
import { CommandPalette } from "./components/CommandPalette";
import { Topbar } from "./components/Topbar";
import { AIShipmentPlanner } from "./components/AIShipmentPlanner";
import { SmartRequestsWorkspace } from "./components/SmartRequestsWorkspace";
import { ScheduleDetailDrawer } from "./components/ScheduleDetailDrawer";
import { ScheduleCompareModal } from "./components/ScheduleCompareModal";
import type { PreviousOfferComparison } from "@shared/offerPricePresentation";
import { ComingNextPhaseView } from "./components/ComingNextPhaseView";
import {
  AICopilotSidebar,
  type CopilotPendingQuery,
} from "./components/AICopilotSidebar";
export default function App({
  operational,
}: {
  operational: {
    email: string;
    dataKind: string;
    logout: () => Promise<void>;
  };
}) {
  const ops = useOperationalRequests(Boolean(operational));
  // Preserve direct record links; requests remain the default operational landing page.
  const [activeModule, setActiveModuleUnchecked] = useState<ModuleId>(
    location.hash === "#settings/carriers"
      ? "settings"
      : location.hash.startsWith("#monitor=")
      ? "watchlist"
      : location.hash.startsWith("#shipment=")
        ? "tracking"
        : (location.hash.startsWith("#quote=") || new URLSearchParams(location.hash.slice(1)).has("carrierQuotations"))
          ? "rates"
          : "requests",
  );
  const [navigationCollapsed, setNavigationCollapsed] = useState(() => {
    try { return localStorage.getItem("gfl:navigation-collapsed") === "true"; }
    catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem("gfl:navigation-collapsed", String(navigationCollapsed)); }
    catch { /* The shell still works when local storage is unavailable. */ }
  }, [navigationCollapsed]);
  const [recordLocationVersion, setRecordLocationVersion] = useState(0);
  const setActiveModule = (module: ModuleId) => {
    if (module !== activeModule && !allowNavigation()) return false;
    if (module === "settings")
      history.replaceState(null, "", "#settings/carriers");
    else if (location.hash === "#settings/carriers")
      history.replaceState(null, "", location.pathname + location.search);
    setActiveModuleUnchecked(module);
    return true;
  };
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileNavRef = useOverlay(mobileMenuOpen, () =>
    setMobileMenuOpen(false),
  );
  // Operational Schedule Search + Pricing State
  const [filters, setFilters] = useState<PlannerSearchFilters>(() =>
    buildInitialPlannerSearchFilters("MOCK"),
  );
  // One effective preference: sorting and recommendations always honor it.
  const sortBy = filters.priority;
  const setSortBy = (priority: OptimizationPriority) => setFilters(prev => ({ ...prev, priority }));
  const [linkedRequest, setLinkedRequest] =
    useState<LinkedRequestContext | null>(null);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  // Backend data source modes + LIVE quota (read dynamically, never hardcoded)
  const [carrierStatus, setCarrierStatus] =
    useState<CarrierRuntimeStatus | null>(null);
  // Server provenance id of the results on screen (cleared when a new search starts).
  const [searchProvenanceId, setSearchProvenanceId] = useState<
    string | undefined
  >(undefined);
  const [offerSelections, setOfferSelections] = useState<Record<string, QuoteOfferSelection>>({});
  const selectOffer = (scheduleId: string, selection: QuoteOfferSelection) =>
    setOfferSelections(previous => previous[scheduleId]?.offerId === selection.offerId &&
      previous[scheduleId]?.productType === selection.productType ? previous : { ...previous, [scheduleId]: selection });
  // Policy for the next search: set only by explicit user actions (search / refresh).
  const explicitLivePolicyRef = useRef<LiveFetchPolicy | null>(null);
  const [manualSearchNonce, setManualSearchNonce] = useState<number>(0);
  const [searchSchedules, setCarrierSchedules] = useState<ScheduleOption[]>(
    [],
  );
  const [offerComparisons, setOfferComparisons] = useState<
    Record<string, PreviousOfferComparison>
  >({});
  const [searchOffers, setCarrierRateOffers] = useState<
    DemoFreightRateOffer[]
  >([]);
  // One option list: Schedules routes ∪ Prices offer routings (shared/shipmentOptions.ts).
  const { options: carrierSchedules, offers: carrierRateOffers } = useMemo(
    () => buildShipmentOptions(searchSchedules, searchOffers),
    [searchSchedules, searchOffers],
  );
  const [carrierDiagnostics, setCarrierDiagnostics] = useState<
    CarrierExecutionResult<ScheduleOption>[]
  >([]);
  const [searchedRoute, setSearchedRoute] = useState<{
    polCode: string;
    podCode: string;
  } | null>(null);
  const [carrierRateDiagnostics, setCarrierRateDiagnostics] = useState<
    CarrierExecutionResult<DemoFreightRateOffer>[]
  >([]);
  const searchRequestSeqRef = useRef<number>(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  // Highlighted Schedule (triggered by AI Copilot or Dashboard alternative action)
  const [highlightedScheduleId, setHighlightedScheduleId] = useState<
    string | null
  >(null);
  // Triggers from Copilot into Smart Requests Workspace
  const [highlightMissingTrigger, setHighlightMissingTrigger] =
    useState<number>(0);
  const [externalAnalyzeTrigger, setExternalAnalyzeTrigger] =
    useState<number>(0);
  // Compare & Detail Drawer State
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [isCompareModalOpen, setIsCompareModalOpen] = useState<boolean>(false);
  const [drawer, setDrawer] = useState<{
    schedule: ScheduleOption;
    watch?: RouteWatchMatch;
    inspectedOffer?: QuoteOfferSelection;
  } | null>(null);
  const detailSchedule = drawer?.schedule ?? null;
  const watchDetail = drawer?.watch;
  const watchRate = watchDetail?.rate;
  const setDetailSchedule = (schedule: ScheduleOption | null) => setDrawer(schedule ? { schedule } : null);
  const [detailDrawerTab, setDetailDrawerTab] = useState<"SCHEDULE" | "PRICE">(
    "SCHEDULE",
  );
  const openPlannerDetail = (
    schedule: ScheduleOption,
    tab: "SCHEDULE" | "PRICE" = "SCHEDULE",
    inspectedOffer?: QuoteOfferSelection,
  ) => {
    setDetailDrawerTab(tab);
    setDrawer({ schedule, inspectedOffer });
  };
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  // AI Pet & Copilot Sidebar State (Hidden by default, preserved across screens)
  const [isCopilotOpen, setIsCopilotOpen] = useState<boolean>(false);
  const [copilotRecordIntent, setCopilotRecordIntent] = useState(0);
  const [operationalCopilotContext, setOperationalCopilotContext] =
    useState<OperationalCopilotRefs>({});
  const openOperationalCopilot = (
    refs: OperationalCopilotRefs,
    open = true,
  ) => {
    setOperationalCopilotContext(refs);
    if (open) {
      setIsCopilotOpen(true);
      setCopilotRecordIntent(n => n + 1);
    }
  };
  const [copilotPendingQuery, setCopilotPendingQuery] = useState<CopilotPendingQuery | null>(
    null,
  );
  const [isCommandOpen, setIsCommandOpen] = useState(false);
  // Ctrl+K / Cmd+K opens quick command & search from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setIsCommandOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    setOperationalCopilotContext({});
  }, [activeModule]);
  const smartRequests = ops.requests;
  const [selectedRequestId, setSelectedRequestId] = useState("");
  const [rfqComposing, setRfqComposing] = useState(false);
  useEffect(() => {
    if (!ops.loaded || ops.busy) return;
    const requested = new URLSearchParams(location.hash.slice(1)).get(
      "request",
    );
    let active = true;
    if (requested) {
      setSelectedRequestId(requested);
      if (!ops.requests.some(r=>r.id===requested)) void api<OperationalRequest[]>(`operations/requests?visibility=${ops.hidden ? 'visible' : 'hidden'}`)
        .then(rows=>{
          if(!active)return;
          if(rows.some(r=>r.id===requested))ops.setHidden(!ops.hidden);
          else ops.setError('Không tìm thấy yêu cầu trong môi trường dữ liệu hiện tại.');
        })
        .catch(e=>{if(active)ops.setError(e.message);});
    } else if (!ops.requests.some((r) => r.id === selectedRequestId))
      setSelectedRequestId(ops.requests[0]?.id || "");
    return ()=>{active=false;};
  }, [operational, ops.loaded, ops.busy, ops.requests, ops.hidden, selectedRequestId]);
  useEffect(() => {
    const changed = (event: HashChangeEvent) => {
      const params = new URLSearchParams(location.hash.slice(1));
      const next: ModuleId | undefined = params.get("request")
        ? "requests"
        : params.get("quote") || params.has("carrierQuotations")
          ? "rates"
          : params.get("shipment")
            ? "tracking"
            : params.get("monitor")
              ? "watchlist"
              : undefined;
      if (!next) return;
      if (!allowNavigation()) {
        history.replaceState(null, "", event.oldURL);
        return;
      }
      setActiveModuleUnchecked(next);
      setRecordLocationVersion((n) => n + 1);
      if (next === "requests") setSelectedRequestId(params.get("request")!);
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);

  useEffect(() => {
    if (activeModule === "requests") {
      setOperationalCopilotContext({});
    }
  }, [selectedRequestId, rfqComposing]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (ops.dirty.length) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [operational, ops.dirty.length]);
  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 2800);
  };
  const clearSearchResults = useCallback(() => {
    setOfferSelections({});
    setDrawer(current => current?.inspectedOffer ? null : current);
    setCarrierSchedules([]);
    setCarrierRateOffers([]);
    setOfferComparisons({});
    setCarrierDiagnostics([]);
    setCarrierRateDiagnostics([]);
    setSearchProvenanceId(undefined);
    setSearchedRoute(null);
  }, []);
  const runAuthoritativeSearch = useCallback(
    (activeFilters: PlannerSearchFilters, livePolicy: LiveFetchPolicy) => {
      activeFilters = resolvePlannerDeparture(activeFilters);
      const requestId = ++searchRequestSeqRef.current;
      if (searchAbortRef.current) {
        searchAbortRef.current.abort();
      }
      const controller = new AbortController();
      searchAbortRef.current = controller;
      setIsSearching(true);
      clearSearchResults();
      if (
        (activeFilters.relativeDeparture && livePolicy === "CACHE_ONLY") ||
        // Missing, malformed or self-route: never sent to a carrier (the backend rejects it too).
        !validateRoute(activeFilters.polCode, activeFilters.podCode).ok
      ) {
        setIsSearching(false);
        return;
      }
      executeAuthoritativeCarrierSearch(activeFilters, {
        rfqId: linkedRequest?.requestId,
        rfqVersion: linkedRequest?.rfqVersion,
        livePolicy,
        signal: controller.signal,
      })
        .then((result) => {
          if (requestId !== searchRequestSeqRef.current) return;
          const quota = result.liveQuota;
          if (quota)
            setCarrierStatus((prev) =>
              prev ? { ...prev, liveQuota: quota } : prev,
            );
          setCarrierSchedules(result.schedules);
          setCarrierRateOffers(result.offers);
          setOfferComparisons(result.offerComparisons || {});
          setSearchProvenanceId(result.provenanceId);
          setCarrierDiagnostics(result.scheduleDiagnostics);
          setSearchedRoute({
            polCode: activeFilters.polCode,
            podCode: activeFilters.podCode,
          });
          setCarrierRateDiagnostics(result.rateDiagnostics);
        })
        .catch(() => {})
        .finally(() => {
          if (requestId === searchRequestSeqRef.current) {
            setIsSearching(false);
          }
        });
    },
    [operational, linkedRequest, clearSearchResults],
  );
  useEffect(() => {
    let active = true;
    fetchCarrierStatus().then((status) => {
      if (!active || !status) return;
      setCarrierStatus(current =>
        current?.settings && status.settings &&
        current.settings.quotation.version > status.settings.quotation.version
          ? current : status,
      );
      if (status.schedulesMode === "LIVE" || status.pricesMode === "LIVE") {
        // Never keep DEMO preset dates or unconfirmed DEMO cargo (18000 kg, 2 cont) in LIVE.
        setFilters((prev) =>
          prev.isUsingDemoSnapshotDefaults
            ? buildInitialPlannerSearchFilters("LIVE")
            : status.pricesMode === "LIVE"
              ? stripUnconfirmedDemoCargo(prev)
              : prev,
        );
      }
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    // Automatic loads (filter edits, tabs, other screens) are CACHE_ONLY: in LIVE they
    // reuse stored results and never spend quota; DEMO ignores the policy and searches
    // as before. Only explicit actions (search button / refresh) set another policy.
    // Hide the previous search immediately, including during the debounce interval.
    clearSearchResults();
    setIsSearching(validateRoute(filters.polCode, filters.podCode).ok);
    const timer = setTimeout(() => {
      const livePolicy = explicitLivePolicyRef.current ?? "CACHE_ONLY";
      explicitLivePolicyRef.current = null;
      runAuthoritativeSearch(filters, livePolicy);
    }, 350);
    return () => {
      clearTimeout(timer);
      // An aborted fetch may already have completed: invalidate its response too.
      searchRequestSeqRef.current++;
      if (searchAbortRef.current) {
        searchAbortRef.current.abort();
      }
    };
  }, [
    filters.relativeDeparture,
    filters.polCode,
    filters.podCode,
    filters.etdFrom,
    filters.pricesEarliestDeparture,
    filters.etdTo,
    filters.latestEta,
    filters.maxTransshipments,
    filters.serviceMode,
    filters.equipmentType,
    filters.containerQuantity,
    filters.quoteProductFilter,
    filters.carrierFilter,
    filters.cargoGrossWeightKg,
    filters.cargoGrossWeightUnit,
    filters.commodityTypeGroup,
    filters.isHazardous,
    filters.imoClass,
    filters.unNumber,
    filters.shippersOwnedContainer,
    manualSearchNonce,
    runAuthoritativeSearch,
    clearSearchResults,
  ]);
  /**
   * `explicit` = the user asked for a search (button, "Tìm chuyến phù hợp"): in LIVE it
   * may call the API (cache first). `refresh` bypasses the cache. Anything else only
   * reloads from cache in LIVE.
   */
  const handleTriggerSearch = (
    overrideFilters?: PlannerSearchFilters,
    opts: {
      explicit?: boolean;
      refresh?: boolean;
    } = {},
  ) => {
    if (!overrideFilters && filters.relativeDeparture)
      overrideFilters = resolvePlannerDeparture(filters);
    if (overrideFilters) {
      setFilters(overrideFilters);
    }
    explicitLivePolicyRef.current = opts.refresh
      ? "REFRESH"
      : opts.explicit
        ? "CACHE_FIRST"
        : null;
    setManualSearchNonce((n) => n + 1);
  };
  const priceEvaluationTime = useNow(1000);
  const filteredSchedules = useMemo(
    () =>
      filterPlannerOptions(
        carrierSchedules,
        filters,
        carrierRateOffers,
        priceEvaluationTime,
        carrierSchedules,
      ),
    [filters, carrierSchedules, carrierRateOffers, priceEvaluationTime],
  );
  const routeIntelligence = useMemo(
    () => computeRouteIntelligence(filteredSchedules, filters, carrierRateOffers, priceEvaluationTime, carrierSchedules),
    [filteredSchedules, filters, carrierRateOffers, priceEvaluationTime, carrierSchedules],
  );
  const filteredAndSortedSchedules = routeIntelligence.orderedOptions || filteredSchedules;
  const handleToggleCompare = (scheduleId: string) => {
    setCompareIds((prev) => {
      if (prev.includes(scheduleId)) {
        return prev.filter((id) => id !== scheduleId);
      }
      if (prev.length >= 3) {
        showToast("Chỉ có thể chọn tối đa 3 phương án để so sánh.");
        return prev;
      }
      return [...prev, scheduleId];
    });
  };
  const watches = useWatches({
    refreshKey: activeModule,
    showToast,
    searchId: searchProvenanceId,
    rfqId: linkedRequest?.requestId,
    routeFilters: {
      polCode: filters.polCode,
      podCode: filters.podCode,
    },
    priceRequest: useMemo(() => watchPriceRequestFromFilters(filters), [filters]),
    constraints: useMemo(() => watchConstraintsFromFilters(filters), [filters]),
  });
  const {
    monitors: monitorRows,
    alerts: alertRows,
    watchlist,
    activeCount: activeMonitoredCount,
    actionableAlerts: openActionAlertsCount,
    unwatch: handleRemoveFromWatchlist,
    toggle: handleToggleWatchlist,
    isRouteWatched: isCurrentRouteMonitored,
    watchRoute: handleMonitorCurrentRoute,
  } = watches;
  // Transfer from Smart Requests -> Schedule Search ("Tìm chuyến phù hợp")
  const handleFindBestSchedulesFromRequest = (request: SmartEmailRequest) => {
    if (!setActiveModule("planner")) return;
    const ext = request.extracted;
    // Preserve the RFQ's actual code (directory or syntax-valid unverified) end-to-end.
    const normalizedPol = isUsablePortCode(ext.originLocode)
      ? normalizeUnlocode(ext.originLocode)
      : "";
    const normalizedPod = isUsablePortCode(ext.destinationLocode)
      ? normalizeUnlocode(ext.destinationLocode)
      : "";
    const normalizedEtdFrom =
      ext.etdFrom && ext.etdFrom !== "Not provided"
        ? normalizeDateString(ext.etdFrom)
        : ext.cargoReadyDate && ext.cargoReadyDate !== "Not provided"
          ? normalizeDateString(ext.cargoReadyDate)
          : "";
    const normalizedEtdTo =
      ext.etdTo && ext.etdTo !== "Not provided"
        ? normalizeDateString(ext.etdTo)
        : "";
    const normalizedLatestEta =
      ext.latestEta &&
      ext.latestEta !== "Not provided" &&
      ext.latestEta !== "Chưa cung cấp"
        ? normalizeDateString(ext.latestEta)
        : "";
    const parsedMaxTs =
      ext.maxTransshipments &&
      ext.maxTransshipments !== "Not provided" &&
      !isNaN(Number(ext.maxTransshipments))
        ? Number(ext.maxTransshipments)
        : 99;
    const normalizedPriority: OptimizationPriority = isOptimizationPriority(ext.priority)
      ? ext.priority
      : "SHORTEST_TRANSIT";
    const normalizedServiceMode: ServiceMode =
      ext.serviceMode === "CY/SD" ||
      ext.serviceMode === "SD/CY" ||
      ext.serviceMode === "SD/SD"
        ? ext.serviceMode
        : "CY/CY";
    const parsedEqType: ContainerEquipmentType =
      ext.equipment === "20GP" ||
      ext.equipment === "40GP" ||
      ext.equipment === "40HC"
        ? ext.equipment
        : "40HC";
    // Values read from the email are AI extractions: shown, but confirmed by the user
    // before any LIVE Prices request (same mechanism as DEMO preset values).
    const emailQty = parseExtractedQuantity(ext.quantity);
    const emailWeightKg = rfqPlannerWeight(ext);
    const parsedQty = emailQty;
    const baseFilters: PlannerSearchFilters = {
      polCode: normalizedPol,
      podCode: normalizedPod,
      etdFrom: normalizedEtdFrom,
      etdTo: normalizedEtdTo,
      latestEta: normalizedLatestEta,
      maxTransshipments: parsedMaxTs,
      serviceMode: normalizedServiceMode,
      priority: normalizedPriority,
      equipmentType: parsedEqType,
      containerQuantity: parsedQty,
      quoteProductFilter: "ALL",
      maxBudgetPerContainerUsd: null,
      cargoGrossWeightKg: emailWeightKg,
      ...(ext.isHazardous ? { isHazardous: ext.isHazardous === "YES" } : {}),
      ...(ext.isHazardous === "YES" && ext.imoClass ? { imoClass: ext.imoClass } : {}),
      ...(ext.isHazardous === "YES" && ext.unNumber ? { unNumber: ext.unNumber } : {}),
    };
    const aiFields: PlannerCargoField[] = [
      ...(emailQty !== undefined ? (["containerQuantity"] as const) : []),
      ...(emailWeightKg !== undefined ? (["cargoGrossWeightKg"] as const) : []),
    ];
    const markedFilters = markUnconfirmedCargo(
      aiFields.length
        ? markUnconfirmedCargo(baseFilters, aiFields, "AI_EMAIL")
        : baseFilters,
      [],
      "AI_EMAIL",
    );
    // LIVE Prices never shows DEMO assumptions (AI values stay, pending confirmation).
    let nextFilters =
      carrierStatus?.pricesMode === "LIVE"
        ? stripUnconfirmedDemoCargo(markedFilters)
        : markedFilters;
    {
      const confirmations = (request as OperationalRequest).confirmations;
      if (confirmations?.quantity)
        nextFilters = confirmPlannerCargoField(
          nextFilters,
          "containerQuantity",
          nextFilters.containerQuantity,
        );
      if (confirmations?.cargoWeightKg)
        nextFilters = confirmPlannerCargoField(
          nextFilters,
          "cargoGrossWeightKg",
          nextFilters.cargoGrossWeightKg,
        );
    }
    const equipmentFormatted =
      ext.quantity && ext.quantity !== "Not provided"
        ? `${ext.quantity} × ${ext.equipment !== "Not provided" ? ext.equipment : "40HC"}`
        : ext.equipment;
    setLinkedRequest({
      requestId: request.id,
      customerId: (request as OperationalRequest).customerId || undefined,
      rfqVersion: (request as OperationalRequest).version,
      subject: request.subject,
      customerName: request.companyName,
      equipmentSummary: equipmentFormatted,
      commodity: ext.commodity,
      cargoReadyDate: ext.cargoReadyDate,
      incoterms: normalizedServiceMode,
      specialNotes: `Chuyển từ yêu cầu ${request.referenceCode}`,
      syncedAt: "Vừa xong",
    });
    setHighlightedScheduleId(null);
    setFilters(nextFilters);
    setSortBy(normalizedPriority);
    setCompareIds([]);
    // Handoff is navigation, not permission to spend LIVE carrier quota.
    explicitLivePolicyRef.current = null;
    searchRequestSeqRef.current++;
    searchAbortRef.current?.abort();
    clearSearchResults();
    showToast('Đã lưu xác nhận. Planner sẵn sàng; tìm kiếm khi bạn cần.');
  };
  // Planner markers follow the current request/customer context, not every watch with the same sailing id.
  const watchlistIds = watches.watchedHereIds;
  const navigateStoredRecord = (href: string) => {
    const params = new URLSearchParams(href.slice(1));
    const module = params.has('carrierQuotations') || params.has('quote') ? 'rates' : params.has('request') ? 'requests' : params.has('shipment') ? 'tracking' : params.has('monitor') ? 'watchlist' : undefined;
    const id = params.get('carrierQuotation') || params.get('quote') || params.get('request') || params.get('shipment') || params.get('monitor');
    if (!module || !id || !/^[a-f0-9-]{36}$/i.test(id) || !allowNavigation()) return false;
    history.replaceState(null, '', href);
    setActiveModuleUnchecked(module);
    if (module === 'requests') setSelectedRequestId(id);
    setRecordLocationVersion(value => value + 1);
    return true;
  };
  // "Tạo báo giá" on a priced option: recorded search + linked RFQ customer.
  const quoteContext: QuoteContext = {
    searchId: searchProvenanceId,
    customers: ops.customers,
    customerId: linkedRequest?.customerId,
    onBeforeCreate: allowNavigation,
    onOpenCarrierQuotation: id => { if (navigateStoredRecord(`#carrierQuotations=1&carrierQuotation=${id}`)) setDetailSchedule(null); },
    // CreateQuoteAction checks the shared navigation guard before saving.
    onOpen: () => { setActiveModuleUnchecked("rates"); setDetailSchedule(null); },
  };
  const selectedCompareSchedules = useMemo(
    () => carrierSchedules.filter((s) => compareIds.includes(s.id)),
    [carrierSchedules, compareIds],
  );
  const currentOperationalCopilotContext = Object.keys(
    operationalCopilotContext,
  ).length
    ? operationalCopilotContext
    : activeModule === "requests"
      ? {
          rfqId: rfqComposing ? undefined : selectedRequestId || undefined,
          rfqVersion: rfqComposing ? undefined : ops.requests.find((r) => r.id === selectedRequestId)
            ?.version,
        }
      : activeModule === "planner"
        ? { searchId: searchProvenanceId }
        : operationalCopilotContext;
  return (
    <div className="h-dvh flex overflow-hidden bg-canvas text-slate-900">
      <a
        href="#workspace"
        className="sr-only focus:not-sr-only focus:fixed focus:z-[100] focus:bg-white focus:p-3"
      >
        Đến nội dung chính
      </a>
      {/* LEFT: Compact Navigation Sidebar */}
      <div className="relative z-20 hidden shrink-0 lg:flex">
        <Sidebar
          collapsed={navigationCollapsed}
          onToggleCollapsed={() => setNavigationCollapsed(value => !value)}
          activeModule={activeModule}
          onSelectModule={(id) => setActiveModule(id)}
          watchlistCount={activeMonitoredCount}
          requestsCount={smartRequests.length}
          alertsActionCount={openActionAlertsCount}
          onOpenCopilot={() => setIsCopilotOpen(true)}
        />
      </div>

      {/* Mobile Drawer Sidebar */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/50"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div
            ref={mobileNavRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Điều hướng"
            className="relative z-10 flex"
          >
            <Button
              type="button"
              className="absolute right-2 top-2 text-white z-10"
              aria-label="Đóng menu"
              onClick={() => setMobileMenuOpen(false)}
            >
              ×
            </Button>
            <Sidebar
              activeModule={activeModule}
              onSelectModule={(id) => {
                setActiveModule(id);
                setMobileMenuOpen(false);
              }}
              watchlistCount={activeMonitoredCount}
              requestsCount={smartRequests.length}
              alertsActionCount={openActionAlertsCount}
              onOpenCopilot={() => {
                setIsCopilotOpen(true);
                setMobileMenuOpen(false);
              }}
            />
          </div>
        </div>
      )}

      {/* CENTER + RIGHT: Main Operational Area & Optional Docked Copilot */}
      <div className="flex-1 flex flex-col min-w-0 h-dvh overflow-hidden">
        <Topbar
          account={operational}
          copilotLauncher={<CopilotLauncher isOpen={isCopilotOpen} onClick={() => setIsCopilotOpen(true)} />}
          onLogout={() => {
            if (
              ops.dirty.length &&
              !confirm("Đăng xuất sẽ bỏ các thay đổi chưa lưu. Tiếp tục?")
            )
              return;
            if (!allowNavigation()) return;
            void operational
              .logout()
              .catch((e) =>
                showToast(
                  e instanceof Error ? e.message : "Không thể đăng xuất.",
                ),
              );
          }}
          dataMode={{
            schedules: carrierStatus?.schedulesMode ?? "MOCK",
            prices: carrierStatus?.pricesMode ?? "MOCK",
          }}
          onOpenCommand={() => setIsCommandOpen(true)}
          activeModule={activeModule}
          onSelectModule={(id) => setActiveModule(id)}
          watchlist={watchlist}
          onRemoveFromWatchlist={handleRemoveFromWatchlist}
          onInspectWatchlistSchedule={(schedule) => setDetailSchedule(schedule)}
          onToggleMobileMenu={() => setMobileMenuOpen((prev) => !prev)}
        />

        {/* Toast Notification */}
        {toastMessage && (
          <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 bg-ink-900 text-white px-4 py-2 rounded-xl shadow-lg border border-slate-700 text-xs font-medium">
            {toastMessage}
          </div>
        )}

        {/* Workspace + Right Copilot Container */}
        <div className="flex-1 flex min-w-0 min-h-0 overflow-hidden relative">
          {/* CENTER: Main Operational Workspace (Resizes automatically when Copilot docks) */}
          <main
            id="workspace"
            tabIndex={-1}
            data-copilot-docked={isCopilotOpen || undefined}
            className={`flex-1 overflow-y-auto overflow-x-hidden min-w-0 @container ${!isCopilotOpen && compareIds.length ? "pb-[calc(13rem+env(safe-area-inset-bottom))] sm:pb-[calc(5.5rem+env(safe-area-inset-bottom))]" : ""}`}
          >
            {activeModule === "settings" && (
              <CarrierIntegrations status={carrierStatus} onStatusChange={setCarrierStatus}
                onOpenTracking={() => setActiveModule("tracking")} />
            )}
            {(activeModule === "tracking" || activeModule === "watchlist") &&
              (() => {
                const onNavigate = (module: ModuleId, id?: string) => {
                  if (!setActiveModule(module)) return;
                  history.replaceState(
                    null,
                    "",
                    id
                      ? `#${module === "watchlist" ? "monitor" : "shipment"}=${id}`
                      : location.pathname,
                  );
                };
                return activeModule === "watchlist" ? (
                  <WatchlistWorkspace
                    key={recordLocationVersion}
                    dataKind={operational.dataKind}
                    monitors={monitorRows}
                    alerts={alertRows}
                    refresh={watches.refresh}
                    onInspectSchedule={(match) => setDrawer({ schedule: match.schedule, watch: match })}
                    onNavigate={onNavigate}
                    onCopilot={openOperationalCopilot}
                  />
                ) : (
                  <ShippingWorkspace
                    key={`${activeModule}:${recordLocationVersion}`}
                    dataKind={operational.dataKind}
                    monitoringData={{ monitors: monitorRows, alerts: alertRows }}
                    onNavigate={onNavigate}
                    onCopilot={openOperationalCopilot}
                  />
                );
              })()}
            {activeModule === "rates" && (
              <QuotationsWorkspace
                key={recordLocationVersion}
                onCopilot={openOperationalCopilot}
              />
            )}
            {activeModule === "planner" && (
              <div className="gfl-workspace gfl-planner-workspace !pb-0">
                <PageHeader
                  title="Tìm phương án"
                  description="Lịch tàu, giá cước và nguồn đối chiếu cho cùng một hành trình."
                />
              </div>
            )}
            {activeModule === "planner" && (
              <AIShipmentPlanner
                now={priceEvaluationTime}
                filters={filters}
                onUpdateFilters={(next) => {
                  if (
                    next.polCode !== filters.polCode ||
                    next.podCode !== filters.podCode ||
                    JSON.stringify(pricingConditionsForFilters(next)) !==
                      JSON.stringify(pricingConditionsForFilters(filters))
                  ) {
                    clearSearchResults();
                    searchRequestSeqRef.current++;
                    searchAbortRef.current?.abort();
                    setIsSearching(false);
                  }
                  explicitLivePolicyRef.current = null;
                  if (
                    next.relativeDeparture === filters.relativeDeparture &&
                    (next.etdFrom !== filters.etdFrom || next.etdTo !== filters.etdTo || next.latestEta !== filters.latestEta)
                  ) next = { ...next, relativeDeparture: undefined };
                  setFilters(next);
                }}
                linkedRequest={linkedRequest}
                onClearLinkedRequest={() => setLinkedRequest(null)}
                onNavigateToRequests={() => setActiveModule("requests")}
                schedules={filteredAndSortedSchedules}
                rateOffers={carrierRateOffers}
                candidateSchedules={carrierSchedules}
                offerComparisons={offerComparisons}
                quoteContext={quoteContext}
                offerSelections={offerSelections}
                onSelectOffer={selectOffer}
                carrierDiagnostics={carrierDiagnostics}
                searchedRoute={searchedRoute}
                rateDiagnostics={carrierRateDiagnostics}
                intelligence={routeIntelligence}
                sortBy={sortBy}
                onChangeSortBy={setSortBy}
                compareIds={compareIds}
                onToggleCompare={handleToggleCompare}
                onOpenCompareModal={() => setIsCompareModalOpen(true)}
                onClearCompare={() => setCompareIds([])}
                onSelectScheduleDetail={openPlannerDetail}
                watchlistIds={watchlistIds}
                onToggleWatchlist={handleToggleWatchlist}
                watchSettings={{
                  forSchedule: (id) => watches.watchSettingsFor(id),
                  save: watches.saveWatchSettings,
                  canWatchPrice: watches.canWatchPrice,
                }}
                isSearching={isSearching}
                onTriggerSearch={handleTriggerSearch}
                carrierStatus={carrierStatus}
                onQuotaUpdate={(api, usage) =>
                  setCarrierStatus((prev) =>
                    prev && usage && prev.liveQuota
                      ? {
                          ...prev,
                          liveQuota: {
                            ...prev.liveQuota,
                            [api === "PRICES" ? "prices" : "schedules"]: usage,
                          },
                        }
                      : prev,
                  )
                }
                highlightedScheduleId={highlightedScheduleId}
                onClearHighlight={() => setHighlightedScheduleId(null)}
                isCurrentRouteMonitored={isCurrentRouteMonitored}
                onMonitorCurrentRoute={handleMonitorCurrentRoute}
              />
            )}

            {activeModule === "requests" && (
              <OperationsTools
                state={ops}
                composing={rfqComposing}
                selected={rfqComposing ? undefined : ops.requests.find((r) => r.id === selectedRequestId)}
                onCopilot={openOperationalCopilot}
              />
            )}
            {activeModule === "executive" && (
              <ShippingWorkspace
                overview
                dataKind={operational.dataKind}
                monitoringData={{ monitors: monitorRows, alerts: alertRows }}
                onNavigate={(module, id) => {
                  if (!setActiveModule(module)) return;
                  if (id)
                    history.replaceState(
                      null,
                      "",
                      `#${module === "watchlist" ? "monitor" : "shipment"}=${id}`,
                    );
                }}
                onCopilot={openOperationalCopilot}
              />
            )}
            {activeModule === "requests" && (
              <SmartRequestsWorkspace
                onDraftChange={setRfqComposing}
                operational={Boolean(operational)}
                busy={ops.busy}
                selectedCustomerName={
                  ops.customers.find((c) => c.id === ops.customerId)?.name
                }
                customerSelection={rfqComposing ? <RequestCustomerSelection state={ops} className="sm:grid-cols-2" /> : undefined}
                customers={ops.customers}
                onSaveRequest={async (r, confirmations) => {
                  return confirmations ? ops.saveReviewed(r, confirmations) : ops.save(r);
                }}
                requests={smartRequests}
                selectedRequestId={selectedRequestId}
                onSelectRequest={(id) => {
                  setSelectedRequestId(id);
                  history.replaceState(null, "", `#request=${id}`);
                }}
                onUpdateRequest={(updated) => {
                  {
                    ops.update(updated);
                    return;
                  }
                }}
                onCreateCustomRequest={async (newReq, confirmations) => {
                  {
                    const saved = await ops.create(newReq, confirmations);
                    setSelectedRequestId(saved.id);
                    history.replaceState(null, "", `#request=${saved.id}`);
                    return saved;
                  }
                }}
                onOpenPlanner={handleFindBestSchedulesFromRequest}
                highlightMissingTrigger={highlightMissingTrigger}
                externalAnalyzeTrigger={externalAnalyzeTrigger}
              />
            )}

            {activeModule !== "executive" &&
              activeModule !== "planner" &&
              activeModule !== "watchlist" &&
              activeModule !== "requests" &&
              !(activeModule === "rates" || activeModule === "tracking") && (
                <ComingNextPhaseView
                  moduleId={activeModule}
                  watchlist={watchlist}
                  onBackToDashboard={() => setActiveModule("executive")}
                  onGoToPlanner={() => setActiveModule("planner")}
                  onInspectSchedule={(schedule) => setDetailSchedule(schedule)}
                  onRemoveWatchlist={handleRemoveFromWatchlist}
                />
              )}
          </main>

          {/* RIGHT: Context-Aware AI Copilot Sidebar */}
          <AICopilotSidebar
            plannerPriority={activeModule === "planner" ? filters.priority : undefined}
            isOpen={isCopilotOpen}
            operationalContext={currentOperationalCopilotContext}
            recordOpenIntent={copilotRecordIntent}
            onClose={() => setIsCopilotOpen(false)}
            onNavigate={navigateStoredRecord}
            filters={filters}
            schedules={filteredAndSortedSchedules}
            rateOffers={carrierRateOffers}
            provenanceId={searchProvenanceId}
            pendingQuery={copilotPendingQuery}
            onPendingQueryHandled={() => setCopilotPendingQuery(null)}
            scope={`${operational.email}:${operational.dataKind}`}
            onActionSortSchedules={(priority) => {
              setSortBy(priority);
            }}
            onOpenPlannerSearch={(next) => {
              // Same conditions and order as the AI card; LIVE reads the search it just cached.
              if (!setActiveModule("planner")) return;
              handleTriggerSearch(next);
            }}
            onActionHighlightSchedule={(scheduleId) => {
              if (!setActiveModule("planner")) return;
              setHighlightedScheduleId(scheduleId);
            }}
            onActionCompareSchedules={(scheduleIds) => {
              setCompareIds(scheduleIds);
              setIsCompareModalOpen(true);
            }}
            onActionApplyBudgetFilter={(maxBudgetUsd) => {
              if (!setActiveModule("planner")) return;
              setFilters((prev) => ({
                ...prev,
                maxBudgetPerContainerUsd: maxBudgetUsd,
              }));
            }}
          />
        </div>
      </div>

      {/* Slide-Over Schedule & Price Detail Drawer */}
      <ErrorBoundary label="chi tiết giá" resetKey={`${watchDetail ? "watch" : "planner"}:${detailSchedule?.id ?? ""}`} onClose={() => setDetailSchedule(null)}>
      <ScheduleDetailDrawer
        now={priceEvaluationTime}
        schedule={detailSchedule}
        initialTab={watchDetail ? "SCHEDULE" : detailDrawerTab}
        latestEtaDeadline={watchDetail ? "" : filters.latestEta}
        equipmentType={watchDetail ? watchRate?.equipmentType : filters.equipmentType || "40HC"}
        containerQuantity={watchDetail ? watchRate?.quantity ?? 0 : filters.containerQuantity ?? 0}
        quoteProductFilter={watchDetail ? watchRate?.offer.productType ?? "ALL" : filters.quoteProductFilter || "ALL"}
        rateOffers={watchDetail ? watchRate ? [watchRate.offer] : [] : carrierRateOffers}
        savedWatchRate={watchRate}
        scheduleOnly={Boolean(watchDetail && !watchRate)}
        candidateSchedules={watchDetail ? [watchDetail.schedule] : carrierSchedules}
        offerComparisons={watchDetail ? undefined : offerComparisons}
        offerAvailability={watchDetail ? undefined : carrierRateDiagnostics.flatMap((d) => d.offerAvailability || [])}
        customerName={watchDetail ? undefined : linkedRequest?.customerName}
        quoteContext={watchDetail ? undefined : quoteContext}
        offerSelection={!watchDetail && detailSchedule ? drawer?.inspectedOffer ?? offerSelections[detailSchedule.id] : undefined}
        onSelectOffer={!watchDetail && detailSchedule ? selection => {
          selectOffer(detailSchedule.id, selection);
          setDrawer(current => current?.inspectedOffer ? { ...current, inspectedOffer: undefined } : current);
        } : undefined}
        isSaved={!watchDetail && Boolean(detailSchedule && watchlistIds.includes(detailSchedule.id))}
        carrierQuotationsEnabled={!watchDetail && carrierStatus?.liveQuotationsEnabled}
        onClose={() => setDetailSchedule(null)}
        onToggleWatchlist={watchDetail ? undefined : handleToggleWatchlist}
      />
      </ErrorBoundary>

      <CommandPalette
        open={isCommandOpen}
        onClose={() => setIsCommandOpen(false)}
        filters={filters}
        onSearch={(next) => {
          if (!setActiveModule("planner")) return;
          handleTriggerSearch(next, { explicit: true });
        }}
        onNavigate={(module) => setActiveModule(module)}
        onAskAi={(question) => {
          setIsCopilotOpen(true);
          setCopilotPendingQuery({ text: question, contextKey: operationalContextKey(currentOperationalCopilotContext) });
        }}
      />

      {/* Side-by-Side Comparison Modal */}
      <ScheduleCompareModal
        now={priceEvaluationTime}
        isOpen={isCompareModalOpen}
        schedules={selectedCompareSchedules}
        latestEtaDeadline={filters.latestEta}
        equipmentType={filters.equipmentType || "40HC"}
        containerQuantity={filters.containerQuantity ?? 0}
        quoteProductFilter={filters.quoteProductFilter || "ALL"}
        rateOffers={carrierRateOffers}
        candidateSchedules={carrierSchedules}
        intelligence={routeIntelligence}
        offerSelections={offerSelections}
        watchlistIds={watchlistIds}
        onClose={() => setIsCompareModalOpen(false)}
        onToggleWatchlist={handleToggleWatchlist}
        onRemoveFromCompare={(id) =>
          setCompareIds((prev) => prev.filter((item) => item !== id))
        }
        onInspectPriceDetail={(schedule, offer) => openPlannerDetail(schedule, "PRICE", offer)}
      />
    </div>
  );
}
