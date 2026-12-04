import { watchPriceRequestFromFilters } from "@shared/watchSettings";
import { RouteWatchEditor } from "./RouteWatchEditor";
import type { RouteWatchCriteria } from "@shared/routeWatch";
import { PlannerPresets } from "./PlannerPresets";
import { Button, Field, FieldRow, Input, ProductPricePair, Select, SpotStatusChip } from "./ui";
import { OfferAvailabilityNotice, OfferPriceOverview } from "./OfferPriceOverview";
import { ShipmentOptionCard } from "./ShipmentOptionCard";
import {
  buildRoutingProductPrices,
  type PreviousOfferComparison,
  summarizeSpotAvailability,
} from "@shared/offerPricePresentation";
import { vesselDisplayName } from "@shared/sourceMatching";
import { OPTION_SOURCE_VI, optionSourceOf, quoteRateFor } from "@shared/shipmentOptions";
import { CreateQuoteAction, type QuoteContext } from "./QuotationsWorkspace";
import React, { useEffect, useRef, useState } from "react";
import {
  Search,
  ArrowLeftRight,
  SlidersHorizontal,
  ArrowRight,
  Bookmark,
  BookmarkCheck,
  Check,
  Columns,
  FileText,
  X,
  Ship,
  Sparkles,
  RotateCcw,
} from "lucide-react";
import {
  CarrierFilter,
  ContainerEquipmentType,
  DemoFreightRateOffer,
  LinkedRequestContext,
  MatchedScheduleRate,
  NormalizedVesselSchedule,
  OptimizationPriority,
  PlannerSearchFilters,
  QuoteProductFilter,
  type QuoteOfferSelection,
  RouteIntelligenceSummary,
  ScheduleOption,
} from "@shared/types";
import {
  buildInitialPlannerSearchFilters,
  CarrierExecutionResult,
  confirmPlannerCargoField,
  describePricesDgRequestMode,
  type LiveQuotaUsage,
  PRICES_ALLOWED_DG_IMO_CLASSES,
  resolvePricesDeparture,
} from "@shared/carrierCore";
import {
  type CarrierRuntimeStatus,
  executeAuthoritativeVesselScheduleSearch,
} from "../api/carrierApi";
import {
  formatTransshipment,
  formatTransitDays,
  evaluateEtaDeadline,
  applyGuidanceFix,
  buildCutOffRows,
  buildRouteRecommendation,
  getDummyVesselFlag,
  getOfferRiskFlags,
  getOfferValidity,
  type GuidanceFix,
} from "@shared/shipmentInsights";
import {
  CarrierIssueList,
  EmptyState,
  FlagList,
  LiveStatusBar,
  Notice,
  Pill,
  UnconfirmedCargoBar,
} from "./ui";
import {
  getCarrierBadgeMeta,
} from "@shared/oceanDomain";
import { describeRouteProblem } from "@shared/ports";
import { PortPicker } from "./PortPicker";
import { WatchButton } from "./WatchButton";
import type { WatchSettings, WatchSettingsPatch, WatchMonitoringInfo } from "@shared/watchSettings";
import {
  formatOceanCurrency,
  formatOptionTime,
  formatShortDayMonth,
  formatViDateTime,
} from "@shared/intelligence";

interface AIShipmentPlannerProps {
  now: number;
  filters: PlannerSearchFilters;
  onUpdateFilters: (next: PlannerSearchFilters) => void;
  linkedRequest: LinkedRequestContext | null;
  onClearLinkedRequest: () => void;
  onNavigateToRequests: () => void;
  schedules: ScheduleOption[];
  rateOffers?: DemoFreightRateOffer[];
  /** Full search result: an offer matching several schedules is not linked (ambiguous). */
  candidateSchedules?: ScheduleOption[];
  /** Δ vs the previous stored offer (same route/equipment/product/mode), by offer id. */
  offerComparisons?: Record<string, PreviousOfferComparison>;
  carrierDiagnostics?: CarrierExecutionResult<ScheduleOption>[];
  /** Route the current results and diagnostics belong to. */
  searchedRoute?: { polCode: string; podCode: string } | null;
  rateDiagnostics?: CarrierExecutionResult<DemoFreightRateOffer>[];
  intelligence: RouteIntelligenceSummary;
  sortBy: OptimizationPriority;
  onChangeSortBy: (sort: OptimizationPriority) => void;
  compareIds: string[];
  onToggleCompare: (id: string) => void;
  onOpenCompareModal: () => void;
  onClearCompare: () => void;
  onSelectScheduleDetail: (
    schedule: ScheduleOption,
    initialTab?: "SCHEDULE" | "PRICE",
    inspectedOffer?: QuoteOfferSelection,
  ) => void;
  watchlistIds: string[];
  onToggleWatchlist: (schedule: ScheduleOption) => void;
  /** Per-user watch settings (interval, alert kinds, thresholds) for the sailing in the current context. */
  watchSettings?: {
    forSchedule: (scheduleId: string) => { settings: WatchSettings; monitoring?: WatchMonitoringInfo } | null;
    save: (schedule: ScheduleOption, patch: WatchSettingsPatch) => void | Promise<void>;
    canWatchPrice: boolean;
  };
  isSearching: boolean;
  onTriggerSearch: (
    overrideFilters?: PlannerSearchFilters,
    opts?: { explicit?: boolean; refresh?: boolean },
  ) => void;
  /** Backend data-source modes and LIVE quota (from /api/carriers/status). */
  carrierStatus?: CarrierRuntimeStatus | null;
  /** Quota after an explicit connection check. */
  onQuotaUpdate?: (api: "SCHEDULES" | "PRICES", usage?: LiveQuotaUsage) => void;
  highlightedScheduleId: string | null;
  onClearHighlight: () => void;
  isCurrentRouteMonitored?: boolean;
  onMonitorCurrentRoute?: (criteria: RouteWatchCriteria, intervalMinutes: number) => Promise<void>;
  /** "Tạo báo giá" on priced options (recorded search + customer context). */
  quoteContext?: QuoteContext;
  offerSelections?: Record<string, QuoteOfferSelection>;
  onSelectOffer?: (scheduleId: string, selection: QuoteOfferSelection) => void;
}

const formatDayMonthYear = formatViDateTime;
const formatDayMonth = formatShortDayMonth;
const formatCurrencyAmount = formatOceanCurrency;

export const AIShipmentPlanner: React.FC<AIShipmentPlannerProps> = ({
  now,
  filters,
  onUpdateFilters,
  linkedRequest,
  onClearLinkedRequest,
  onNavigateToRequests,
  schedules,
  rateOffers,
  candidateSchedules,
  offerComparisons,
  carrierDiagnostics = [],
  searchedRoute = null,
  rateDiagnostics = [],
  intelligence,
  sortBy,
  onChangeSortBy,
  compareIds,
  onToggleCompare,
  onOpenCompareModal,
  onClearCompare,
  onSelectScheduleDetail,
  watchlistIds,
  onToggleWatchlist,
  watchSettings,
  isSearching,
  onTriggerSearch,
  highlightedScheduleId,
  onClearHighlight,
  isCurrentRouteMonitored = false,
  onMonitorCurrentRoute,
  carrierStatus = null,
  onQuotaUpdate,
  quoteContext,
  offerSelections,
  onSelectOffer,
}) => {
  if (searchedRoute && (searchedRoute.polCode !== filters.polCode || searchedRoute.podCode !== filters.podCode)) {
    carrierDiagnostics = [];
    rateDiagnostics = [];
    schedules = [];
    rateOffers = [];
    searchedRoute = null;
  }
  const isLive =
    carrierStatus?.schedulesMode === "LIVE" ||
    carrierStatus?.pricesMode === "LIVE";
  const hlFreshness = (diags: CarrierExecutionResult<unknown>[]) =>
    diags.find((d) => d.sourceMode === "LIVE")?.freshness;
  const notRequested = [...carrierDiagnostics, ...rateDiagnostics].some(
    (d) => d.status === "NOT_REQUESTED",
  );
  // LIVE warnings worth the user's attention (partial responses, expired offers dropped,
  // refused refresh). DEMO normalizer notes stay out of the way.
  const liveWarnings = [...carrierDiagnostics, ...rateDiagnostics]
    .filter((d) => d.sourceMode === "LIVE")
    .flatMap((d) => d.warnings || [])
    .slice(0, 3);
  // Guidance fixes only edit filters; LIVE still needs an explicit search.
  const handleApplyFix = (fix: GuidanceFix) => {
    if (fix.kind === "EDIT_FIELD") {
      setShowOptionalFilters(true);
      // Focus the field once the optional filter panel has rendered.
      setTimeout(
        () => document.getElementById(`planner-${fix.field}`)?.focus(),
        50,
      );
      return;
    }
    onUpdateFilters(applyGuidanceFix(filters, fix));
  };
  const [showRouteWatch, setShowRouteWatch] = useState(false);
  const [showOptionalFilters, setShowOptionalFilters] = useState(false);
  const [showAllResults, setShowAllResults] = useState(true);
  const [showVesselLookup, setShowVesselLookup] = useState(false);
  const [vesselQueryServiceCode, setVesselQueryServiceCode] = useState("");
  const [vesselQueryImo, setVesselQueryImo] = useState("");
  const [vesselQueryName, setVesselQueryName] = useState("");
  const [vesselQueryLocode, setVesselQueryLocode] = useState("");
  const [vesselSchedulesResult, setVesselSchedulesResult] = useState<
    NormalizedVesselSchedule[]
  >([]);
  const [vesselLookupError, setVesselLookupError] = useState<string | null>(
    null,
  );
  const [isSearchingVessel, setIsSearchingVessel] = useState(false);
  const [vesselNextCursor, setVesselNextCursor] = useState<string | null>(null);
  const [confirmNextPage, setConfirmNextPage] = useState(false);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const equipmentType: ContainerEquipmentType = filters.equipmentType || "40HC";
  // Display fallback only; the request itself never invents a quantity in LIVE.
  const containerQuantity: number = filters.containerQuantity ?? 0;
  const quoteProductFilter: QuoteProductFilter =
    filters.quoteProductFilter || "ALL";
  const carrierFilter: CarrierFilter = filters.carrierFilter || "ALL";
  const priceRequest = watchPriceRequestFromFilters({
    ...filters,
    // Preserve confirmed cargo independently of an unconfirmed weight or box count.
    unconfirmedCargoFields: [],
    cargoGrossWeightKg: filters.cargoGrossWeightUnit === "LBS" || filters.unconfirmedCargoFields?.includes("cargoGrossWeightKg")
      ? undefined : filters.cargoGrossWeightKg,
  });
  const { equipmentType: _equipment, quantity: _quantity, productType: _product, ...routeCargo } = priceRequest ?? {};

  const maxBudgetUsd = filters.maxBudgetPerContainerUsd ?? null;

  const routeProblem = describeRouteProblem(filters.polCode, filters.podCode);
  const errorOrUnavailableDiagnostics = carrierDiagnostics.filter(
    (d) => d.status === "ERROR" || d.status === "UNAVAILABLE",
  );
  // The same upstream failure may be reported by both APIs. Show it once.
  const issueKey = (d: CarrierExecutionResult<unknown>) =>
    JSON.stringify([d.carrierCode, d.sourceProvider, d.sourceMode, d.error?.code, d.error?.messageVi]);
  const scheduleIssueKeys = new Set(errorOrUnavailableDiagnostics.map(issueKey));
  const errorOrUnavailableRateDiagnostics = rateDiagnostics.filter(
    (d) => (d.status === "ERROR" || d.status === "UNAVAILABLE") && !scheduleIssueKeys.has(issueKey(d)),
  );

  const hasSearchFailure = errorOrUnavailableDiagnostics.length > 0 || errorOrUnavailableRateDiagnostics.length > 0;
  // Carrier answer per departure × product, including departures it did not price.
  const offerAvailability = rateDiagnostics.flatMap((d) => d.offerAvailability || []);
  // All routings refused with one reason → one summary line, no per-card repeat.
  const spotSummary = summarizeSpotAvailability(offerAvailability);
  const hideSpotChips = Boolean(spotSummary?.allRefused && spotSummary.uniformRefusal);

  const hasLiveSchedules = carrierDiagnostics.some(
    (d) => d.sourceMode === "LIVE",
  );
  const hasLiveRates = rateDiagnostics.some((d) => d.sourceMode === "LIVE");

  useEffect(() => {
    if (highlightedScheduleId && cardRefs.current[highlightedScheduleId]) {
      cardRefs.current[highlightedScheduleId]?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    }
  }, [highlightedScheduleId]);

  const handleSwapPorts = () => {
    const next: PlannerSearchFilters = {
      ...filters,
      polCode: filters.podCode,
      podCode: filters.polCode,
    };
    onClearHighlight();
    onUpdateFilters(next);
    onTriggerSearch(next);
  };

  const handleResetBenchmark = () => {
    const defaults = buildInitialPlannerSearchFilters(
      hasLiveSchedules || hasLiveRates ? "LIVE" : "MOCK",
    );
    onClearHighlight();
    onUpdateFilters(defaults);
    onChangeSortBy("SHORTEST_TRANSIT");
    onTriggerSearch(defaults);
  };

  /**
   * Opening the panel only reads cached LIVE data; the "Tra cứu tàu" button may call
   * the API. `cursor` loads the next DCSA page (Next-Page-Cursor) after the user
   * confirmed its quota cost; results are appended.
   */
  const handleRunVesselLookup = async (explicit = false, cursor?: string) => {
    setIsSearchingVessel(true);
    setVesselLookupError(null);
    setConfirmNextPage(false);
    try {
      const res = await executeAuthoritativeVesselScheduleSearch(
        {
          carrierServiceCode: vesselQueryServiceCode.trim() || undefined,
          vesselIMONumber: vesselQueryImo.trim() || undefined,
          vesselName: vesselQueryName.trim() || undefined,
          UNLocationCode: vesselQueryLocode.trim() || undefined,
          carrierFilter: "HLCU",
          cursor,
        },
        { livePolicy: explicit ? "CACHE_FIRST" : "CACHE_ONLY" },
      );
      setVesselSchedulesResult((prev) =>
        cursor ? [...prev, ...res.vesselSchedules] : res.vesselSchedules,
      );
      setVesselNextCursor(
        res.carrierDiagnostics.find((d) => d.nextPageCursor)?.nextPageCursor ??
          null,
      );
      const firstErr = res.carrierDiagnostics.find((d) => d.error)?.error;
      if (firstErr) {
        setVesselLookupError(firstErr.messageVi);
      }
    } catch (err) {
      setVesselLookupError(
        err instanceof Error
          ? err.message
          : "Không thể tra cứu lịch tàu theo tàu/dịch vụ.",
      );
    } finally {
      setIsSearchingVessel(false);
    }
  };

  // Per-API date rule: Schedules may search from today; Prices needs today + 4
  // (UTC day, same as the server check) and only uses a later date on request.
  const todayYmd = new Date().toISOString().slice(0, 10);
  const pricesLive = carrierStatus?.pricesMode === "LIVE";
  const pricesDeparture = resolvePricesDeparture(filters);
  // Restrictions set under "Nâng cao" stay visible while the panel is closed.
  const advancedSummary = [
    filters.etdTo && `ETD đến ${formatDayMonth(filters.etdTo)}`,
    filters.latestEta &&
      filters.latestEta !== "Not provided" &&
      `ETA trước ${formatDayMonth(filters.latestEta)}`,
    filters.maxTransshipments !== 99 &&
      (filters.maxTransshipments === 0
        ? "Đi thẳng"
        : `Tối đa ${filters.maxTransshipments} chuyển tải`),
    quoteProductFilter === "QUICK_QUOTES" && "Chỉ Quick Quotes",
    quoteProductFilter === "QUICK_QUOTES_SPOT" && "Chỉ Quick Quotes Spot",
    filters.commodityTypeGroup &&
      filters.commodityTypeGroup !== "FAK" &&
      `Nhóm ${filters.commodityTypeGroup}`,
    filters.isHazardous && "DG",
    filters.shippersOwnedContainer && "SOC",
  ].filter((v): v is string => Boolean(v));

  const displayedSchedules = showAllResults ? schedules : schedules.slice(0, 3);

  return (
    <div className="gfl-workspace gfl-planner-workspace space-y-4">
      <PlannerPresets
        filters={filters}
        onChange={onUpdateFilters}
        linked={Boolean(linkedRequest)}
      />
      {filters.containerQuantity === undefined && (
        <div role="status">
          <Notice title="Chưa có số lượng container">
            Vẫn tra cứu lịch tàu theo tuyến. Chưa tra cứu hoặc tính giá khi chưa
            có số lượng container; hệ thống không tự điền dữ liệu hàng hóa.
          </Notice>
        </div>
      )}
      {/* Linked Customer Request Context Bar */}
      {linkedRequest && (
        <div className="bg-primary-50/80 border border-primary-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-700 min-w-0">
            <span className="min-w-0 max-w-full font-semibold text-primary-800 flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 shrink-0" />
              <span className="break-words [overflow-wrap:anywhere]">Yêu cầu: {linkedRequest.subject || "Yêu cầu đã chọn"}</span>
            </span>
            <span className="text-slate-300">·</span>
            <span>
              Khách hàng: <strong>{linkedRequest.customerName}</strong>
            </span>
            <span className="text-slate-300">·</span>
            <span>
              Lượng hàng:{" "}
              <strong className="font-mono-tabular">
                {linkedRequest.equipmentSummary}
              </strong>
            </span>
            {linkedRequest.cargoReadyDate &&
              linkedRequest.cargoReadyDate !== "Not provided" && (
                <>
                  <span className="text-slate-300">·</span>
                  <span>
                    CRD:{" "}
                    <strong className="font-mono-tabular">
                      {linkedRequest.cargoReadyDate}
                    </strong>
                  </span>
                </>
              )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Button
              onClick={onNavigateToRequests}
              className="text-primary-700 hover:underline font-medium cursor-pointer"
            >
              Xem email gốc
            </Button>
            <Button
              onClick={onClearLinkedRequest}
              className="p-1 rounded text-slate-400 hover:text-slate-700 cursor-pointer"
              title="Ẩn thông tin yêu cầu"
            >
              <X className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* =====================================================================
          COMPACT OPERATIONAL & PRICING SEARCH BAR (Adapts to container width)
      ====================================================================== */}
      <section className="gfl-card space-y-3 min-w-0" aria-label="Điều kiện tìm kiếm">
        {/* 2 cols on phones, 6 on tablet/narrow desktop (route line + cargo line), one line when wide. */}
        <FieldRow className="grid-cols-2 @3xl:grid-cols-6 @[75rem]:grid-cols-[minmax(0,2.4fr)_minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.5fr)_auto]">
          <Field
            label="Cảng đi (POL)"
            htmlFor="planner-polCode"
            className="col-span-2 @3xl:col-span-3 @[75rem]:col-span-1"
          >
            <>
              <PortPicker
                id="planner-polCode"
                value={filters.polCode}
                onCommit={(code) => {
                  onClearHighlight();
                  onUpdateFilters({ ...filters, polCode: code });
                }}
                className="font-semibold"
              />
              <Button
                type="button"
                variant="secondary"
                onClick={handleSwapPorts}
                aria-label="Đảo chiều cảng đi / cảng đến"
                title="Đảo chiều cảng đi / cảng đến"
                className="!min-h-10 !min-w-10 !p-2 flex shrink-0 items-center justify-center"
              >
                <ArrowLeftRight aria-hidden className="w-4 h-4" />
              </Button>
            </>
          </Field>

          <Field
            label="Cảng đến (POD)"
            className="col-span-2 @3xl:col-span-3 @[75rem]:col-span-1"
          >
            <PortPicker
              id="planner-podCode"
              value={filters.podCode}
              validationError={routeProblem}
              onCommit={(code) => {
                onClearHighlight();
                onUpdateFilters({ ...filters, podCode: code });
              }}
              className="font-semibold"
            />
          </Field>

          <Field label="Loại cont">
            <Select
              id="planner-equipmentType"
              value={equipmentType}
              onChange={(e) =>
                onUpdateFilters({
                  ...filters,
                  equipmentType: e.target.value as ContainerEquipmentType,
                })
              }
              className="font-mono-tabular font-semibold"
            >
              <option value="20GP">20GP</option>
              <option value="40GP">40GP</option>
              <option value="40HC">40HC</option>
            </Select>
          </Field>

          <Field label="Số lượng">
            <Select
              id="planner-containerQuantity"
              value={filters.containerQuantity ?? ""}
              onChange={(e) =>
                onUpdateFilters(
                  confirmPlannerCargoField(
                    filters,
                    "containerQuantity",
                    e.target.value ? Number(e.target.value) : undefined,
                  ),
                )
              }
              className="font-mono-tabular font-semibold"
            >
              <option value="">Chọn</option>
              {Array.from({ length: 20 }, (_, i) => i + 1).map((qty) => (
                <option key={qty} value={qty}>
                  {qty} cont
                </option>
              ))}
            </Select>
          </Field>

          <Field
            label="Khởi hành sớm nhất"
            className="col-span-2 @[75rem]:col-span-1"
            hint={!(pricesLive && pricesDeparture.usesPricesOnlyDate) && filters.etdFrom
              ? `Lịch tàu: ${formatViDateTime(filters.etdFrom)}`
              : undefined}
          >
            <Input
              id="planner-etdFrom"
              aria-describedby={pricesLive && pricesDeparture.usesPricesOnlyDate ? "planner-selected-date-notice" : undefined}
              type="date"
              min={todayYmd}
              value={filters.etdFrom}
              onChange={(e) =>
                onUpdateFilters({
                  ...filters,
                  etdFrom: e.target.value,
                  pricesEarliestDeparture: undefined,
                  isUsingDemoSnapshotDefaults: false,
                })
              }
              className="font-mono-tabular"
            />
          </Field>

          <Field className="col-span-2 @[75rem]:col-span-1">
            <div className="flex w-full items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setShowOptionalFilters((prev) => !prev)}
                aria-expanded={showOptionalFilters}
                aria-controls="planner-advanced"
                aria-pressed={advancedSummary.length > 0 || undefined}
                title="Ngày, chuyển tải, sản phẩm báo giá, hàng hóa, DG và thiết bị"
                className="!min-h-10 flex shrink-0 items-center gap-1.5"
              >
                <SlidersHorizontal aria-hidden className="w-3.5 h-3.5" />
                <span>Nâng cao</span>
                {advancedSummary.length > 0 && (
                  <span className="font-mono-tabular">· {advancedSummary.length}</span>
                )}
              </Button>
              <Button
                type="button"
                variant="primary"
                onClick={() => onTriggerSearch(undefined, { explicit: true })}
                title={
                  isLive
                    ? "Tra cứu LIVE: dùng kết quả đã lưu nếu còn hạn, nếu không sẽ dùng 1 lượt API mỗi loại"
                    : undefined
                }
                className="!min-h-10 flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap"
              >
                <Search aria-hidden className="w-3.5 h-3.5 shrink-0" />
                <span>Tìm phương án</span>
              </Button>
            </div>
          </Field>
        </FieldRow>

        {onMonitorCurrentRoute && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-orange-100 bg-gradient-to-r from-orange-50/80 to-fuchsia-50/60 px-3.5 py-2.5">
            <p className="min-w-0 text-sm text-slate-700">
              {isCurrentRouteMonitored
                ? "Tuyến này đang được theo dõi. Bạn có thể thêm quy tắc báo khác."
                : "Muốn được báo khi tuyến này có chuyến mới hoặc giá đổi?"}
            </p>
            <Button
              type="button"
              variant="ai"
              disabled={Boolean(routeProblem)}
              aria-expanded={showRouteWatch}
              onClick={() => setShowRouteWatch((open) => !open)}
            >
              {isCurrentRouteMonitored ? "Thêm quy tắc theo dõi tuyến" : "Theo dõi tuyến này"}
            </Button>
          </div>
        )}
        {showRouteWatch && onMonitorCurrentRoute && <RouteWatchEditor
          key={`${filters.polCode}:${filters.podCode}`}
          initial={{ polCode: filters.polCode, podCode: filters.podCode, rule: { mode: "ALL_NEW" } }}
          prefillRule={{
            mode: "MATCH_NEW",
            etd: !filters.isUsingDemoSnapshotDefaults && (filters.etdFrom || filters.etdTo)
              ? { from: filters.etdFrom || undefined, to: filters.etdTo || undefined } : undefined,
            eta: /^\d{4}-\d{2}-\d{2}$/.test(filters.latestEta) ? { to: filters.latestEta } : undefined,
            maxTransshipments: filters.maxTransshipments < 99 ? filters.maxTransshipments : undefined,
            carriers: carrierFilter === "ALL" ? undefined : [carrierFilter],
          }}
          priceDefaults={{
            equipmentType: filters.equipmentType,
            quantity: filters.unconfirmedCargoFields?.includes("containerQuantity") ? undefined : filters.containerQuantity,
            cargo: priceRequest ? { ...routeCargo, receiptType: priceRequest.receiptType, deliveryType: priceRequest.deliveryType,
              isHazardous: priceRequest.isHazardous ? true : undefined } : undefined,
          }}
          live={isLive}
          onClose={() => setShowRouteWatch(false)}
          onSave={async (criteria, interval) => { await onMonitorCurrentRoute(criteria, interval); setShowRouteWatch(false); }}
        />}

        {pricesLive && pricesDeparture.tooEarlyForPrices && (
          <div data-testid="planner-prices-date-notice">
            <Notice
              tone="warning"
              title={`Giá cần khởi hành từ ${formatViDateTime(pricesDeparture.minPricesDate)}`}
              action={
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() =>
                    onUpdateFilters({
                      ...filters,
                      pricesEarliestDeparture: pricesDeparture.minPricesDate,
                    })
                  }
                >
                  Dùng {formatViDateTime(pricesDeparture.minPricesDate)} cho giá
                </Button>
              }
            >
              Lịch tàu giữ ngày bạn chọn.
            </Notice>
          </div>
        )}
        {pricesLive && pricesDeparture.usesPricesOnlyDate && (
          <div id="planner-selected-date-notice" data-testid="planner-prices-date-notice" className="[&>div]:flex-wrap">
            <Notice
              tone="info"
              title={`Lịch tàu: ${formatViDateTime(filters.etdFrom)} · Giá: ${formatViDateTime(pricesDeparture.pricesFrom)}`}
              action={
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() =>
                    onUpdateFilters({
                      ...filters,
                      pricesEarliestDeparture: undefined,
                    })
                  }
                >
                  Bỏ ngày riêng cho giá
                </Button>
              }
            />
          </div>
        )}

        {!showOptionalFilters && advancedSummary.length > 0 && (
          <p className="text-xs text-slate-600" data-testid="planner-advanced-summary">
            <span className="font-medium text-slate-700">Đang áp dụng:</span>{" "}
            {advancedSummary.join(" · ")}
          </p>
        )}

        <UnconfirmedCargoBar
          filters={filters}
          pricesLive={carrierStatus?.pricesMode === "LIVE"}
          onChange={onUpdateFilters}
        />

        {showOptionalFilters && (
          <div
            id="planner-advanced"
            className="pt-3 border-t border-slate-100 space-y-4"
          >
            <fieldset className="space-y-2 min-w-0">
              <legend className="gfl-group-title">Thời gian &amp; tuyến</legend>
              <FieldRow>
                <Field label="Khởi hành đến ngày (ETD)">
                  <Input
                    id="planner-etdTo"
                    type="date"
                    min={filters.etdFrom || undefined}
                    value={filters.etdTo}
                    onChange={(e) =>
                      onUpdateFilters({
                        ...filters,
                        etdTo: e.target.value,
                        isUsingDemoSnapshotDefaults: false,
                      })
                    }
                    className="font-mono-tabular"
                  />
                </Field>
                <Field label="Hạn cập cảng (ETA)">
                  <Input
                    id="planner-latestEta"
                    type="date"
                    min={filters.etdFrom || undefined}
                    value={
                      filters.latestEta && filters.latestEta !== "Not provided"
                        ? filters.latestEta
                        : ""
                    }
                    onChange={(e) =>
                      onUpdateFilters({
                        ...filters,
                        latestEta: e.target.value,
                        isUsingDemoSnapshotDefaults: false,
                      })
                    }
                    className="font-mono-tabular"
                  />
                </Field>
                <Field label="Chuyển tải tối đa">
                  <Select
                    id="planner-maxTransshipments"
                    value={filters.maxTransshipments}
                    onChange={(e) =>
                      onUpdateFilters({
                        ...filters,
                        maxTransshipments: Number(e.target.value),
                      })
                    }
                  >
                    <option value={0}>Đi thẳng (0 lần)</option>
                    <option value={1}>Tối đa 1 lần</option>
                    <option value={2}>Tối đa 2 lần</option>
                    <option value={99}>Tất cả</option>
                  </Select>
                </Field>
                <Field label="Sản phẩm báo giá">
                  <Select
                    id="planner-quoteProductFilter"
                    value={quoteProductFilter}
                    onChange={(e) =>
                      onUpdateFilters({
                        ...filters,
                        quoteProductFilter: e.target.value as QuoteProductFilter,
                      })
                    }
                  >
                    <option value="ALL">Quick Quotes + Spot</option>
                    <option value="QUICK_QUOTES">Chỉ Quick Quotes</option>
                    <option value="QUICK_QUOTES_SPOT">Chỉ Quick Quotes Spot</option>
                  </Select>
                </Field>
              </FieldRow>
            </fieldset>

            {/* Prices API v2.1.4: weight, price group, then DG and SOC as independent declarations */}
            <fieldset className="space-y-2 min-w-0">
              <legend className="gfl-group-title">Hàng hóa</legend>
              <FieldRow>
                <Field
                  label="Trọng lượng hàng"
                  htmlFor="planner-cargoGrossWeightKg"
                >
                  <>
                    <Input
                      type="number"
                      min={100}
                      max={500000}
                      id="planner-cargoGrossWeightKg"
                      value={filters.cargoGrossWeightKg ?? ""}
                      placeholder="VD: 18000"
                      onChange={(e) =>
                        onUpdateFilters(
                          confirmPlannerCargoField(
                            filters,
                            "cargoGrossWeightKg",
                            e.target.value === ""
                              ? undefined
                              : Math.max(0, Number(e.target.value) || 0),
                          ),
                        )
                      }
                      className="font-mono-tabular"
                    />
                    <Select
                      aria-label="Đơn vị trọng lượng"
                      value={filters.cargoGrossWeightUnit || "KG"}
                      onChange={(e) =>
                        onUpdateFilters({
                          ...filters,
                          cargoGrossWeightUnit: e.target.value as "KG" | "LBS",
                        })
                      }
                      className="font-mono-tabular !w-[4.75rem] shrink-0"
                    >
                      <option value="KG">KG</option>
                      <option value="LBS">LBS</option>
                    </Select>
                  </>
                </Field>
                <Field
                  label="Nhóm tính cước"
                  hint="Nhóm giá, không phải khai báo DG"
                  help="FAK/DRY/CHEM là nhóm tính cước của Hapag-Lloyd. Hàng nguy hiểm (DG) được khai báo riêng bên dưới và có thể đi cùng bất kỳ nhóm nào."
                >
                  <Select
                    id="planner-commodityTypeGroup"
                    value={filters.commodityTypeGroup || "FAK"}
                    onChange={(e) =>
                      onUpdateFilters({
                        ...filters,
                        commodityTypeGroup: e.target.value,
                      })
                    }
                  >
                    <option value="FAK">FAK · Hàng tổng hợp</option>
                    {/* Non-FAK groups need a carrier-issued group number (no lookup yet). */}
                    <option value="DRY" disabled>DRY · Hàng khô (cần mã nhóm — chưa hỗ trợ)</option>
                    <option value="CHEM" disabled>CHEM · Hóa chất (cần mã nhóm — chưa hỗ trợ)</option>
                  </Select>
                </Field>
              </FieldRow>
            </fieldset>

            <div className="grid items-start gap-4 @3xl:grid-cols-2">
              <fieldset className="gfl-subgroup">
                <legend className="sr-only">Hàng nguy hiểm</legend>
                <label className="gfl-check">
                  <input
                    id="planner-isHazardous"
                    type="checkbox"
                    checked={Boolean(filters.isHazardous)}
                    onChange={(e) =>
                      onUpdateFilters({
                        ...filters,
                        isHazardous: e.target.checked,
                        ...(!e.target.checked
                          ? { imoClass: "", unNumber: "" }
                          : {}),
                      })
                    }
                  />
                  <span>Hàng nguy hiểm (DG)</span>
                </label>
                {filters.isHazardous && (
                  <>
                    <FieldRow min="8rem">
                      <Field
                        label="IMO class"
                        hint="Tùy chọn"
                        help="Prices API: chỉ đánh dấu DG → DGP mặc định; thêm IMO class → DGP cao nhất của nhóm; thêm UN number → DGP theo UN. DGP cuối cùng được xác định khi booking. Nhóm 1, 6.2, 7 không được chào giá web."
                      >
                        <Select
                          id="planner-imoClass"
                          value={filters.imoClass || ""}
                          onChange={(e) =>
                            onUpdateFilters({
                              ...filters,
                              imoClass: e.target.value,
                            })
                          }
                          className="font-mono-tabular"
                        >
                          <option value="">Chưa rõ</option>
                          {PRICES_ALLOWED_DG_IMO_CLASSES.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field
                        label="UN number"
                        hint="Tùy chọn · 4 số"
                        error={
                          filters.unNumber && !/^\d{4}$/.test(filters.unNumber)
                            ? "Cần đúng 4 chữ số"
                            : undefined
                        }
                      >
                        <Input
                          id="planner-unNumber"
                          type="text"
                          inputMode="numeric"
                          maxLength={4}
                          value={filters.unNumber || ""}
                          onChange={(e) =>
                            onUpdateFilters({
                              ...filters,
                              unNumber: e.target.value.replace(/\D/g, ""),
                            })
                          }
                          className="font-mono-tabular"
                        />
                      </Field>
                    </FieldRow>
                    <p
                      className="text-[11px] text-slate-600"
                      data-testid="planner-dg-mode"
                    >
                      {describePricesDgRequestMode(filters).labelVi} · mức
                      cuối khi booking
                    </p>
                  </>
                )}
              </fieldset>

              <fieldset className="gfl-subgroup">
                <legend className="sr-only">Thiết bị</legend>
                <label className="gfl-check">
                  <input
                    id="planner-shippersOwnedContainer"
                    type="checkbox"
                    checked={Boolean(filters.shippersOwnedContainer)}
                    onChange={(e) =>
                      onUpdateFilters({
                        ...filters,
                        shippersOwnedContainer: e.target.checked,
                      })
                    }
                  />
                  <span>Container SOC (chủ hàng sở hữu)</span>
                </label>
              </fieldset>
            </div>
          </div>
        )}
      </section>

      {/* =====================================================================
          RESULTS HEADER, LIGHTWEIGHT CARRIER FILTER & SORT BAR
      ====================================================================== */}
      <div className="space-y-2.5 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span className="font-display font-semibold text-sm text-slate-900">
              Phương án lịch tàu &amp; Giá ({schedules.length})
            </span>
            <span className="text-slate-300">·</span>
            <span className="font-mono-tabular text-slate-700">
              {filters.containerQuantity ?? "—"} × {equipmentType}
            </span>
            {filters.latestEta && filters.latestEta !== "Not provided" && (
              <>
                <span className="text-slate-300">·</span>
                <span>
                  Hạn ETA:{" "}
                  <strong className="font-mono-tabular text-slate-800">
                    {formatDayMonth(filters.latestEta)}
                  </strong>
                </span>
              </>
            )}
            {maxBudgetUsd !== null && (
              <>
                <span className="text-slate-300">·</span>
                <span className="inline-flex items-center gap-1 text-primary-700 font-semibold">
                  <span>
                    Ngân sách: ≤ ${maxBudgetUsd.toLocaleString("en-US")}{" "}
                    USD/cont
                  </span>
                  <Button
                    type="button"
                    onClick={() =>
                      onUpdateFilters({
                        ...filters,
                        maxBudgetPerContainerUsd: null,
                      })
                    }
                    className="text-slate-400 hover:text-slate-700 underline ml-1 cursor-pointer"
                  >
                    Bỏ lọc
                  </Button>
                </span>
              </>
            )}

          </div>

          {/* Sort Controls */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-slate-500 mr-0.5">Ưu tiên:</span>
            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
              {(
                [
                  { id: "SHORTEST_TRANSIT", label: "Transit ngắn" },
                  { id: "EARLIEST_ETA", label: "ETA sớm" },
                  { id: "FEWEST_TRANSSHIPMENTS", label: "Ít chuyển tải" },
                  { id: "EARLIEST_ETD", label: "ETD sớm" },
                  { id: "LOWEST_PRICE", label: "Giá tốt nhất" },
                  { id: "BEST_BALANCE", label: "Cân bằng giá & ETA" },
                ] as { id: OptimizationPriority; label: string }[]
              ).map((tab) => (
                <Button
                  key={tab.id}
                  onClick={() => onChangeSortBy(tab.id)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    sortBy === tab.id
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {tab.label}
                </Button>
              ))}
            </div>
          </div>
        </div>

        {/* Lightweight Carrier Filter Strip: Tất cả hãng | Hapag-Lloyd | Maersk | ONE | CMA CGM */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-slate-500 mr-0.5">Hãng tàu:</span>
            {(
              [
                { id: "ALL", label: "Tất cả hãng" },
                { id: "HLCU", label: "Hapag-Lloyd" },
                { id: "MAEU", label: "Maersk" },
                { id: "ONEY", label: "ONE" },
                { id: "CMDU", label: "CMA CGM" },
              ] as { id: CarrierFilter; label: string }[]
            ).map((carrierTab) => (
              <Button
                key={carrierTab.id}
                type="button"
                onClick={() => {
                  onClearHighlight();
                  const next = {
                    ...filters,
                    carrierFilter: carrierTab.id,
                  };
                  onUpdateFilters(next);
                  onTriggerSearch(next);
                }}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  carrierFilter === carrierTab.id
                    ? "bg-slate-800 text-white"
                    : "bg-white border border-slate-200 text-slate-600 hover:bg-slate-100"
                }`}
              >
                {carrierTab.label}
              </Button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              onClick={() => {
                const nextOpen = !showVesselLookup;
                setShowVesselLookup(nextOpen);
                if (nextOpen && vesselSchedulesResult.length === 0) {
                  void handleRunVesselLookup();
                }
              }}
              className="text-[11px] font-medium px-2.5 py-1 rounded-md border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 flex items-center gap-1 cursor-pointer"
            >
              <Ship className="w-3.5 h-3.5 text-teal-600" />
              <span>Tra cứu Lịch Tàu theo Tàu / Dịch vụ (DCSA)</span>
            </Button>

            <LiveStatusBar
              status={carrierStatus}
              schedulesFreshness={hlFreshness(carrierDiagnostics)}
              pricesFreshness={hlFreshness(rateDiagnostics)}
              refreshing={isSearching}
              onRefresh={() => onTriggerSearch(undefined, { refresh: true })}
              onQuota={onQuotaUpdate}
            />
          </div>
        </div>

        {/* Vessel Schedules Lookup Panel (GET /vessel-schedules) */}
        {showVesselLookup && (
          <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-3 text-xs shadow-2xs">
            <div className="flex items-center justify-between gap-2">
              <div className="font-display font-semibold text-slate-900 flex items-center gap-1.5">
                <Ship className="w-4 h-4 text-teal-600" />
                <span>
                  Tra cứu Lịch trình Tàu &amp; Tuyến Dịch vụ (DCSA GET
                  /vessel-schedules · v1.0.2)
                </span>
              </div>
              <Button
                type="button"
                aria-label="Đóng tra cứu lịch tàu"
                onClick={() => setShowVesselLookup(false)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </Button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
              <Input
                type="text"
                value={vesselQueryServiceCode}
                onChange={(e) => setVesselQueryServiceCode(e.target.value)}
                placeholder="Mã tuyến (VD: VS1, EX2)"
                aria-label="Mã tuyến dịch vụ"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono-tabular text-slate-900"
              />
              <Input
                type="text"
                value={vesselQueryImo}
                onChange={(e) => setVesselQueryImo(e.target.value)}
                placeholder="IMO 7 số (VD: 9801013)"
                aria-label="Số IMO tàu"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono-tabular text-slate-900"
              />
              <Input
                type="text"
                value={vesselQueryName}
                onChange={(e) => setVesselQueryName(e.target.value)}
                placeholder="Tên tàu (VD: COMMUNITY PELICAN)"
                aria-label="Tên tàu"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-slate-900"
              />
              <Input
                type="text"
                value={vesselQueryLocode}
                onChange={(e) => setVesselQueryLocode(e.target.value)}
                placeholder="Cảng UN/LOCODE (VD: SGSIN)"
                aria-label="Cảng UN/LOCODE"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono-tabular text-slate-900"
              />
              <Button
                type="button"
                disabled={isSearchingVessel}
                onClick={() => void handleRunVesselLookup(true)}
                className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-semibold cursor-pointer"
              >
                {isSearchingVessel ? "Đang tra cứu..." : "Tra cứu tàu"}
              </Button>
            </div>

            {vesselLookupError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800">
                {vesselLookupError}
              </div>
            )}

            {vesselSchedulesResult.length > 0 && (
              <div className="space-y-2">
                {vesselSchedulesResult.map((vs) => (
                  <div
                    key={vs.id}
                    className="p-3 rounded-lg border border-slate-200 bg-slate-50/70 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-slate-900">
                        {vesselDisplayName(vs.vesselName, vs.vesselIMONumber) || "chưa chỉ định tàu"} (IMO: {vs.vesselIMONumber || "N/A"}) ·
                        Tuyến {vs.carrierServiceCode || "N/A"}{" "}
                        {vs.carrierServiceName
                          ? `— ${vs.carrierServiceName}`
                          : ""}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <FlagList
                          flags={[getDummyVesselFlag(vs.isDummyVessel)].filter(
                            (f): f is NonNullable<typeof f> => f !== null,
                          )}
                        />
                        <span className="text-[11px] font-mono-tabular px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-600">
                          {vs.sourceMode === "LIVE" ? "LIVE DCSA" : "DEMO DCSA"}
                        </span>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-700">
                      {vs.transportCalls.map((tc, idx) => (
                        <React.Fragment key={`${vs.id}-${tc.unlocode}-${idx}`}>
                          <div className="px-2.5 py-1 rounded bg-white border border-slate-200">
                            <span className="font-semibold text-slate-900">
                              {tc.locationName || tc.unlocode} ({tc.unlocode})
                            </span>
                            {tc.facilitySMDGCode
                              ? ` · Terminal ${tc.facilitySMDGCode}`
                              : ""}
                            <div className="font-mono-tabular text-[10px] text-slate-500">
                              {tc.arrivalDateTime
                                ? `Arr: ${formatDayMonthYear(tc.arrivalDateTime)}`
                                : ""}
                              {tc.arrivalDateTime && tc.departureDateTime
                                ? " · "
                                : ""}
                              {tc.departureDateTime
                                ? `Dep: ${formatDayMonthYear(tc.departureDateTime)}`
                                : ""}
                            </div>
                            {tc.cutOffs.length > 0 && (() => {
                              // Carrier codes (DGD/DOC/OOG/REF/SHI) are kept, never dropped.
                              const rows = buildCutOffRows(tc.cutOffs, now);
                              return (
                                <details className="mt-0.5" data-testid="vessel-call-cutoffs">
                                  <summary className="cursor-pointer text-[10px] text-slate-600">
                                    Cut-off ({rows.length})
                                  </summary>
                                  <ul className="mt-0.5 space-y-0.5 text-[10px]">
                                    {rows.map((row, i) => (
                                      <li key={`${row.key}-${i}`} title={row.noteVi}>
                                        <span className={row.isPast ? "text-slate-400 line-through" : "text-slate-800"}>
                                          {row.labelVi}
                                        </span>{" "}
                                        <span className="font-mono-tabular text-slate-500">
                                          {formatDayMonthYear(row.at)}
                                          {row.timezone ? ` (${row.timezone})` : ""}
                                          {row.codes && row.codes.length > 1 ? ` · ${row.codes.join(" = ")}` : ""}
                                        </span>
                                      </li>
                                    ))}
                                  </ul>
                                </details>
                              );
                            })()}
                          </div>
                          {idx < vs.transportCalls.length - 1 && (
                            <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                          )}
                        </React.Fragment>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {vesselNextCursor && (
              <div className="flex flex-wrap items-center justify-end gap-2">
                {confirmNextPage ? (
                  <>
                    <span className="text-[11px] text-amber-800">
                      Trang tiếp theo dùng 1 lượt lịch tàu.
                    </span>
                    <Button
                      type="button"
                      onClick={() => setConfirmNextPage(false)}
                      className="rounded-md border border-slate-200 bg-white px-2.5 py-1 font-medium text-slate-600 cursor-pointer"
                    >
                      Hủy
                    </Button>
                    <Button
                      type="button"
                      onClick={() =>
                        void handleRunVesselLookup(true, vesselNextCursor)
                      }
                      className="rounded-md bg-primary-600 px-2.5 py-1 font-semibold text-white hover:bg-primary-700 cursor-pointer"
                    >
                      Xác nhận tải trang tiếp
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    disabled={isSearchingVessel}
                    onClick={() => setConfirmNextPage(true)}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-semibold text-slate-700 hover:border-primary-300 cursor-pointer"
                  >
                    Tải thêm kết quả…
                  </Button>
                )}
              </div>
            )}
          </div>
        )}

        {liveWarnings.length > 0 && (
          <Notice tone="warning" title="Lưu ý dữ liệu LIVE">
            <ul className="list-disc pl-4 space-y-0.5">
              {liveWarnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </Notice>
        )}

        <div data-testid="schedule-diagnostics-banner">
          <CarrierIssueList
            title="Chưa thể hoàn tất tra cứu"
            tone="warning"
            diagnostics={errorOrUnavailableDiagnostics}
            onApplyFix={handleApplyFix}
            action={
              carrierFilter !== "ALL" ? (
                <Button
                  type="button"
                  onClick={() => {
                    const next: PlannerSearchFilters = {
                      ...filters,
                      carrierFilter: "ALL",
                    };
                    onUpdateFilters(next);
                    onTriggerSearch(next);
                  }}
                  className="rounded-md border border-amber-300 bg-white px-2.5 py-1 font-semibold hover:bg-amber-100/60 cursor-pointer"
                >
                  Xem tất cả hãng
                </Button>
              ) : undefined
            }
          />
        </div>

        {/* Rate-service issues are shown separately so a failed price search is never silent */}
        <div data-testid="rate-diagnostics-banner">
          <CarrierIssueList
            title="Báo giá cước"
            tone="danger"
            diagnostics={errorOrUnavailableRateDiagnostics}
            onApplyFix={handleApplyFix}
          />
        </div>
        {hasSearchFailure && (
          <Button variant="secondary" type="button" className="h-10" disabled={isSearching}
            onClick={() => onTriggerSearch(undefined, { explicit: true })}>
            Thử tra cứu lại
          </Button>
        )}
        <OfferAvailabilityNotice
          availability={offerAvailability}
          equipmentType={equipmentType}
          hasUsableOffers={(rateOffers || []).length > 0}
        />
      </div>

      {schedules.length > 0 && (filters.priority === 'LOWEST_PRICE' || filters.priority === 'BEST_BALANCE') && intelligence.priceComparisonIssue && (
        <p role="status" className="text-xs text-slate-600" data-testid="price-comparison-limitation">
          {intelligence.priceComparisonIssue} Hiển thị theo ETA.
        </p>
      )}

      {/* AI recommendation: deterministic, every figure comes from computed data */}
      {!isSearching &&
        schedules.length > 0 &&
        (() => {
          const rec = buildRouteRecommendation(
            intelligence,
            (sched) =>
              quoteRateFor(
                sched,
                { equipmentType, containerQuantity, quoteProductFilter },
                rateOffers,
                candidateSchedules,
                now,
              ),
            now,
          );
          if (!rec) return null;
          return (
            <div
              data-testid="planner-recommendation"
              data-recommended-option-id={rec.schedule.id}
              className="relative overflow-hidden rounded-2xl border border-primary-200 bg-white p-4 shadow-sm"
            >
              <div
                className="absolute inset-y-0 left-0 w-1 gfl-ai-gradient"
                aria-hidden="true"
              />
              <div className="flex flex-wrap items-start justify-between gap-3 pl-1">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide">
                    <span className="flex h-5 w-5 items-center justify-center rounded-md gfl-ai-gradient text-white">
                      <Sparkles className="h-3 w-3" />
                    </span>
                    <span className="gfl-ai-text">AI khuyến nghị</span>
                    <span className="normal-case font-normal text-slate-400">
                      · tính từ lịch tàu & giá hiện có, không ước đoán
                    </span>
                  </div>
                  <div className="font-display text-sm font-semibold text-slate-900">
                    {rec.headlineVi}
                  </div>
                  {rec.rate && (
                    <p className="text-[11px] text-slate-600">Giá theo khuyến nghị · {rec.rate.offer.productLabel}</p>
                  )}
                  <div className="flex flex-wrap gap-1">
                    {rec.reasonsVi.map((r) => (
                      <Pill key={r} tone="success">
                        {r}
                      </Pill>
                    ))}
                    <FlagList flags={rec.risks} />
                    {(() => {
                      const spot = buildRoutingProductPrices(
                        rec.schedule,
                        { equipmentType, containerQuantity, quoteProductFilter },
                        rateOffers,
                        offerAvailability,
                        candidateSchedules,
                        now,
                      ).qqs;
                      const show =
                        (spot.slot === "REFUSED" && !hideSpotChips) || spot.slot === "NOT_LINKED";
                      return show ? <SpotStatusChip state={spot} /> : null;
                    })()}
                  </div>
                  {rec.nextDeadline && (
                    <div className="text-[11px] text-slate-500">
                      Hạn gần nhất:{" "}
                      <strong className="text-slate-700">
                        {rec.nextDeadline.labelVi}
                      </strong>{" "}
                      <span className="font-mono-tabular">
                        {formatDayMonthYear(rec.nextDeadline.at)}
                        {rec.nextDeadline.timezone
                          ? ` (${rec.nextDeadline.timezone})`
                          : ""}
                      </span>
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    onClick={() => onToggleCompare(rec.schedule.id)}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:border-primary-300 cursor-pointer"
                  >
                    {compareIds.includes(rec.schedule.id)
                      ? "Đang so sánh"
                      : "So sánh"}
                  </Button>
                  <Button
                    type="button"
                    onClick={() =>
                      onSelectScheduleDetail(
                        rec.schedule,
                        rec.rate ? "PRICE" : "SCHEDULE",
                        rec.rate ? { offerId: rec.rate.offer.id, productType: rec.rate.offer.productType } : undefined,
                      )
                    }
                    className="rounded-lg bg-ink-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-ink-800 cursor-pointer"
                  >
                    {rec.rate && getOfferValidity(rec.rate.offer, now).state !== "EXPIRED"
                      ? "Xem giá & báo khách"
                      : "Xem chi tiết"}
                  </Button>
                </div>
              </div>
            </div>
          );
        })()}

      {/* =====================================================================
          UNIFIED SCHEDULE & PRICE RESULTS LIST (Container-Responsive Rows)
      ====================================================================== */}
      {isSearching ? (
        <div className="space-y-3">
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className="bg-white rounded-xl border border-slate-200 p-5 h-24 animate-pulse"
            />
          ))}
        </div>
      ) : schedules.length === 0 ? (
        routeProblem || hasSearchFailure ? null : <div role="status"><EmptyState
          icon={<Ship className="w-5 h-5" />}
          title={
            !filters.polCode || !filters.podCode || !searchedRoute || notRequested
              ? 'Chọn điều kiện rồi bấm “Tìm phương án”'
              : "Không tìm thấy lịch trong điều kiện hiện tại"
          }
          action={
            <div className="pt-1 flex flex-wrap items-center justify-center gap-2">
              {carrierFilter !== "ALL" && (
                <Button
                  onClick={() => {
                    const next: PlannerSearchFilters = {
                      ...filters,
                      carrierFilter: "ALL",
                    };
                    onUpdateFilters(next);
                    onTriggerSearch(next);
                  }}
                  className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold cursor-pointer"
                >
                  Chuyển về Tất cả hãng tàu
                </Button>
              )}
              {maxBudgetUsd !== null && (
                <Button
                  onClick={() =>
                    onUpdateFilters({
                      ...filters,
                      maxBudgetPerContainerUsd: null,
                    })
                  }
                  className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold cursor-pointer"
                >
                  Bỏ giới hạn ngân sách
                </Button>
              )}
              <Button variant="primary" onClick={handleResetBenchmark}
                className="inline-flex items-center gap-1.5 cursor-pointer">
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Xóa điều kiện tìm kiếm</span>
              </Button>
            </div>
          }
        /></div>
      ) : (
        <div className="gfl-option-results">
          {displayedSchedules.map((schedule) => {
            // The price shown is the price "Tạo báo giá" uses (valid product first).
            const defaultRate: MatchedScheduleRate | null = quoteRateFor(
              schedule,
              { equipmentType, containerQuantity, quoteProductFilter },
              rateOffers,
              candidateSchedules,
              now,
            );

            const carrierMeta = getCarrierBadgeMeta(
              schedule.carrierCode,
              schedule.carrierName,
            );

            const isEarliest =
              intelligence.earliestEtaOption?.id === schedule.id;
            const isShortest =
              intelligence.shortestTransitOption?.id === schedule.id;
            const isLowestPrice =
              intelligence.lowestPriceOption?.id === schedule.id;

            const isOverdue = evaluateEtaDeadline(schedule.eta, filters.latestEta).state === 'LATE';

            const isSaved = watchlistIds.includes(schedule.id);
            const isCompared = compareIds.includes(schedule.id);
            const selection = offerSelections?.[schedule.id];
            const productPrices = buildRoutingProductPrices(
              schedule,
              { equipmentType, containerQuantity, quoteProductFilter },
              rateOffers,
              offerAvailability,
              candidateSchedules,
              now,
              selection,
            );
            const matchedRate = selection
              ? (selection.productType === "QUICK_QUOTES" ? productPrices.qq.price : productPrices.qqs.price)
              : defaultRate;
            const rateExpired = matchedRate && getOfferValidity(matchedRate.offer, now).state === "EXPIRED";
            const isHighlightedByAI = highlightedScheduleId === schedule.id;
            const optionSource = OPTION_SOURCE_VI[optionSourceOf(schedule, productPrices)];
            // The shown price is the one quoted; an expired one is historical only.
            const quotable = Boolean(matchedRate) && !rateExpired;
            // Strictly ONE meaningful recommendation label per result
            let singleRecommendationLabel = "";
            if (isOverdue) {
              singleRecommendationLabel = `Trễ hạn ${formatDayMonth(
                filters.latestEta,
              )}`;
            } else if (isLowestPrice && !rateExpired && matchedRate?.offer.id === defaultRate?.offer.id) {
              singleRecommendationLabel = "Giá tốt nhất";
            } else if (isEarliest) {
              singleRecommendationLabel = "ETA sớm nhất";
            } else if (isShortest) {
              singleRecommendationLabel = "Transit ngắn nhất";
            }

            return (
              <ShipmentOptionCard
                key={schedule.id}
                cardRef={(el) => {
                  cardRefs.current[schedule.id] = el;
                }}
                schedule={schedule}
                matchedRate={matchedRate}
                productPrices={productPrices}
                now={now}
                carrierMeta={carrierMeta}
                optionSource={optionSource}
                carrierRefused={optionSourceOf(schedule, productPrices) === "CARRIER_REFUSED"}
                recommendation={
                  singleRecommendationLabel
                    ? { text: singleRecommendationLabel, tone: isOverdue ? "danger" : singleRecommendationLabel === "Giá tốt nhất" ? "price" : "info" }
                    : null
                }
                isOverdue={isOverdue}
                isCompared={isCompared}
                isHighlightedByAI={isHighlightedByAI}
                rateExpired={Boolean(rateExpired)}
                onSelectOffer={onSelectOffer ? choice => onSelectOffer(schedule.id, choice) : undefined}
                hideSpotChips={hideSpotChips}
                comparison={offerComparisons?.[matchedRate?.offer.id ?? ""]}
                onOpenDetail={(tab) => onSelectScheduleDetail(schedule, tab)}
                utilityActions={
                  <>
                    <Button
                      type="button"
                      variant={isCompared ? "primary" : "secondary"}
                      className="gfl-button-sm whitespace-nowrap"
                      icon={isCompared ? <Check className="h-3.5 w-3.5" /> : <Columns className="h-3.5 w-3.5" />}
                      onClick={() => onToggleCompare(schedule.id)}
                    >
                      {isCompared ? "Đã chọn" : "So sánh"}
                    </Button>
                    <WatchButton
                      schedule={schedule}
                      isSaved={isSaved}
                      settings={watchSettings?.forSchedule(schedule.id)?.settings}
                      monitoring={watchSettings?.forSchedule(schedule.id)?.monitoring}
                      canWatchPrice={watchSettings?.canWatchPrice ?? false}
                      onToggle={onToggleWatchlist}
                      onSaveSettings={(sch, patch) => watchSettings?.save(sch, patch)}
                    />
                  </>
                }
                quoteAction={<CreateQuoteAction context={quoteContext} scheduleId={schedule.id} priced={quotable} offerSelection={selection} />}
              />
            );
          })}

          {schedules.length > 3 && (
            <div className="col-span-full flex justify-center pt-1">
              <Button
                type="button"
                onClick={() => setShowAllResults((prev) => !prev)}
                className="text-xs font-medium text-primary-600 hover:underline cursor-pointer"
              >
                {showAllResults
                  ? "Chỉ hiện 3 phương án hàng đầu"
                  : `Xem tất cả (${schedules.length} phương án)`}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Floating Compare Bar */}
      {compareIds.length > 0 && (
        <div className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] sm:bottom-[max(1.25rem,env(safe-area-inset-bottom))] w-max max-w-[calc(100vw-1.5rem)] left-1/2 -translate-x-1/2 z-30 bg-ink-900 text-white px-4 py-2.5 rounded-xl shadow-lg border border-slate-700 flex flex-wrap justify-center items-center gap-3 text-xs">
          <span>
            Đã chọn{" "}
            <strong className="font-mono-tabular text-primary-300">
              {compareIds.length}/3
            </strong>{" "}
            phương án
          </span>
          <Button
            onClick={onClearCompare}
            className="text-slate-300 hover:text-white cursor-pointer"
          >
            Bỏ chọn
          </Button>
          <Button variant="primary" onClick={onOpenCompareModal}
            className="flex items-center gap-1.5 cursor-pointer">
            <Columns className="w-3.5 h-3.5" />
            <span>So sánh lịch &amp; giá</span>
          </Button>
        </div>
      )}
    </div>
  );
};
