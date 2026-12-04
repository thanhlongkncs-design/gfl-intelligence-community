import { ValueAddedServices } from "./ValueAddedServices";
import {
  formatTransitDays,
  formatTransshipment,
  transshipmentCountOf,
} from "@shared/shipmentInsights";
import {
  hasUnitemizedRate,
  businessText,
} from "@shared/operationalPresentation";
import { useOverlay } from "./useOverlay";
import { OfferPriceOverview } from "./OfferPriceOverview";
import type { PreviousOfferComparison } from "@shared/offerPricePresentation";
import { buildRoutingProductPrices, summarizeOfferPrice } from "@shared/offerPricePresentation";
import type { OfferDepartureAvailability, QuoteOfferSelection } from "@shared/types";
import { Button, ProductPricePair } from "./ui";
import { vesselDisplayName } from "@shared/sourceMatching";
import {
  itinerarySourceVi,
  OPTION_SOURCE_VI,
  optionSourceOf,
  commercialPriceBasis,
  quoteRateFor,
} from "@shared/shipmentOptions";
import { CreateQuoteAction, type QuoteContext } from "./QuotationsWorkspace";
import React, { useEffect, useState } from "react";
import {
  X,
  Ship,
  Clock,
  MapPin,
  Bookmark,
  BookmarkCheck,
  ArrowRight,
  AlertCircle,
  CheckCircle2,
} from "lucide-react";
import {
  ContainerEquipmentType,
  DemoFreightRateOffer,
  MatchedScheduleRate,
  QuoteProductFilter,
  ScheduleOption,
} from "@shared/types";
import {
  getCarrierBadgeMeta,
} from "@shared/oceanDomain";
import { formatOceanCurrency, formatOptionTime, formatViDateTime } from "@shared/intelligence";
import { CarrierQuotationPanel } from "./CarrierQuotationPanel";
import { UI_TO_ISO_EQUIPMENT_MAP } from "@shared/carrierCore";
import {
  formatTransshipmentPort,
  buildDeadlineTimeline,
  getOfferRiskFlags,
  getOfferValidity,
} from "@shared/shipmentInsights";
import { Notice, DeadlineTimeline, FlagList, Pill } from "./ui";

interface ScheduleDetailDrawerProps {
  now: number;
  schedule: ScheduleOption | null;
  initialTab?: "SCHEDULE" | "PRICE";
  latestEtaDeadline: string;
  equipmentType?: ContainerEquipmentType;
  containerQuantity?: number;
  quoteProductFilter?: QuoteProductFilter;
  rateOffers?: DemoFreightRateOffer[];
  /** Full search result: an offer matching several schedules is not linked (ambiguous). */
  candidateSchedules?: ScheduleOption[];
  /** Δ vs the previous stored offer (same route/equipment/product/mode), by offer id. */
  offerComparisons?: Record<string, PreviousOfferComparison>;
  /** Prices answer per routing (QQ / Spot status), from the rate diagnostics. */
  offerAvailability?: OfferDepartureAvailability[];
  /** Customer of the linked email request (shared shipment context), if any. */
  customerName?: string;
  /** "Tạo báo giá" for a priced option (recorded search + customer context). */
  quoteContext?: QuoteContext;
  offerSelection?: QuoteOfferSelection;
  onSelectOffer?: (selection: QuoteOfferSelection) => void;
  isSaved: boolean;
  /** Server switch for real carrier quotations; false = LIVE offers cannot be sent (pilot is read-only). */
  carrierQuotationsEnabled?: boolean;
  onClose: () => void;
  onToggleWatchlist?: (schedule: ScheduleOption) => void;
  scheduleOnly?: boolean;
  savedWatchRate?: MatchedScheduleRate;
}

const formatShortDate = formatViDateTime;
const formatCurrency = formatOceanCurrency;

export const ScheduleDetailDrawer: React.FC<ScheduleDetailDrawerProps> = ({
  now,
  schedule,
  initialTab = "SCHEDULE",
  equipmentType = "40HC",
  containerQuantity = 0,
  quoteProductFilter = "ALL",
  rateOffers,
  candidateSchedules,
  offerComparisons,
  offerAvailability,
  customerName,
  quoteContext,
  offerSelection,
  onSelectOffer,
  isSaved,
  carrierQuotationsEnabled,
  onClose,
  onToggleWatchlist,
  scheduleOnly,
  savedWatchRate,
}) => {
  const [activeTab, setActiveTab] = useState<"SCHEDULE" | "PRICE">(initialTab);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, schedule, scheduleOnly, savedWatchRate]);

  // Hooks must run before any early return.

  const dialogRef = useOverlay(Boolean(schedule), onClose);
  if (!schedule) return null;

  const carrierMeta = getCarrierBadgeMeta(
    schedule.carrierCode,
    schedule.carrierName,
  );

  const criteria = { equipmentType, containerQuantity, quoteProductFilter };
  const productPrices = buildRoutingProductPrices(schedule, criteria, rateOffers, offerAvailability, candidateSchedules, now, offerSelection);
  const matchedRate: MatchedScheduleRate | null = savedWatchRate ?? (offerSelection
    ? (offerSelection.productType === "QUICK_QUOTES" ? productPrices.qq.price : productPrices.qqs.price)
    : quoteRateFor(schedule, criteria, rateOffers, candidateSchedules, now));
  const bothPriced = Boolean(productPrices.qq.price && productPrices.qqs.price);
  const deadlines = buildDeadlineTimeline(schedule, matchedRate?.offer, now);
  const optionSource = OPTION_SOURCE_VI[optionSourceOf(schedule, productPrices)];
  // Per-leg facts only the offer states (IMO, flag, call sign) when the offer routing is this route.
  const offerVesselLegs =
    matchedRate && (schedule.routeSource === "PRICES" || matchedRate.matchConfidence === "VERIFIED_LEG_MATCH")
      ? (matchedRate.offer.legs || []).filter((l) => !l.modeOfTransport || l.modeOfTransport === "VESSEL")
      : [];
  const validity = matchedRate
    ? getOfferValidity(matchedRate.offer, now)
    : null;
  const riskFlags = matchedRate
    ? getOfferRiskFlags(matchedRate.offer, matchedRate.breakdown, now).filter(
        (f) => f.code !== "OFFER_EXPIRING", // already shown by the validity pill
      )
    : [];

  const lumpSum = matchedRate
    ? hasUnitemizedRate(matchedRate.breakdown)
    : false;
  const primaryCurrency = matchedRate
    ? summarizeOfferPrice(matchedRate.breakdown).currency
    : "UNKNOWN";
  const inPrimarySubtotal = (c: import("@shared/types").FreightChargeLine) =>
    c.includedInComparableTotal &&
    c.currency === primaryCurrency &&
    c.basis === "PER_CONTAINER" &&
    c.unitOfMeasure === "CONTAINER";
  const includedCharges = matchedRate
    ? matchedRate.breakdown.charges.filter(inPrimarySubtotal)
    : [];
  const excludedCharges = matchedRate
    ? matchedRate.breakdown.charges.filter((c) => !inPrimarySubtotal(c))
    : [];
  const valueAddedServices = matchedRate?.breakdown.valueAddedServices || [];

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/30 backdrop-blur-[1px]">
      <div
        className="fixed inset-0"
        onClick={onClose}
        aria-label="Đóng bảng chi tiết"
      />

      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Chi tiết phương án"
        className="relative z-10 w-full max-w-lg bg-white h-full shadow-xl border-l border-slate-200 flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                <span
                  className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${carrierMeta.badgeClass}`}
                >
                  {carrierMeta.label}
                </span>
                <span>·</span>
                <span>
                  {schedule.pol.name} → {schedule.pod.name}
                </span>
                <span>·</span>
                <span className="text-amber-700 font-medium">
                  {schedule.sourceLabelVi || "Giá & Dữ liệu demo"}
                </span>
                <span data-testid="drawer-option-source">
                  <Pill tone={optionSource.tone} title={optionSource.meaning}>
                    {optionSource.label}
                  </Pill>
                </span>
              </div>
              <h2 className="font-display font-bold text-base text-slate-900 mt-1 flex items-center gap-2">
                <span>
                  {vesselDisplayName(
                    schedule.vesselName || schedule.motherVessel,
                  )}
                </span>
                <span className="text-xs font-mono-tabular font-normal text-slate-500">
                  ({schedule.voyageNumber || schedule.motherVoyage})
                </span>
                <span className="text-slate-300 font-normal">·</span>
                <span className="text-sm font-normal text-slate-600 font-mono-tabular">
                  {formatTransitDays(schedule.transitDays)}
                </span>
              </h2>
            </div>

            <Button
              onClick={onClose}
              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
              aria-label="Đóng"
            >
              <X className="w-5 h-5" />
            </Button>
          </div>

          {!scheduleOnly && <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg text-xs">
            <Button
              type="button"
              aria-pressed={activeTab === "PRICE"}
              onClick={() => setActiveTab("PRICE")}
              className={`flex-1 py-1.5 px-3 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === "PRICE"
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Chi tiết giá ({containerQuantity || "—"} × {equipmentType})
            </Button>
            <Button
              type="button"
              aria-pressed={activeTab === "SCHEDULE"}
              onClick={() => setActiveTab("SCHEDULE")}
              className={`flex-1 py-1.5 px-3 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === "SCHEDULE"
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Hành trình &amp; Cut-off
            </Button>
          </div>}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {activeTab === "PRICE" ? (
            !matchedRate ? (
              <div className="p-8 rounded-xl border border-slate-200 bg-slate-50/60 text-center space-y-2.5">
                <AlertCircle className="w-6 h-6 text-slate-400 mx-auto" />
                <div className="font-display font-semibold text-sm text-slate-900">
                  Chưa có giá cho chuyến tàu này
                </div>
                <p className="text-xs text-slate-500 leading-relaxed max-w-sm mx-auto">
                  Chưa có báo giá khớp hành trình và điều kiện đã tra cứu của
                  hãng <strong>{carrierMeta.label}</strong> liên kết với hành
                  trình{" "}
                  <strong>
                    {schedule.vesselName || schedule.motherVessel}
                  </strong>{" "}
                  ({schedule.pol.name} → {schedule.pod.name}). Hệ thống không tự
                  tạo giá giả định hoặc gán chéo giá từ hãng tàu khác.
                </p>
              </div>
            ) : (
              <>
                <div className="rounded-xl border border-line bg-white p-3" data-testid="drawer-price-summary" data-offer-id={matchedRate.offer.id}>
                  <OfferPriceOverview
                    detailed
                    hideHeadline={bothPriced}
                    comparison={offerComparisons?.[matchedRate.offer.id]}
                    offer={matchedRate.offer}
                    breakdown={matchedRate.breakdown}
                    equipmentType={matchedRate.equipmentType}
                  >
                    <div data-testid="drawer-product-prices" className="empty:hidden">
                      <ProductPricePair now={now} prices={productPrices}
                        selected={matchedRate.offer.productType} onSelectOffer={onSelectOffer} />
                    </div>
                  </OfferPriceOverview>
                  <p className="mt-2 text-xs text-slate-600" data-testid="drawer-price-source">
                    Nguồn giá: Prices API · {matchedRate.offer.productLabel} · {matchedRate.offer.sourceMode || "MOCK"}
                  </p>
                </div>
                {/* 1. Summary Rate Card (Distinguishes Complete Comparable vs Partial Amount) */}
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${carrierMeta.badgeClass}`}
                      >
                        {carrierMeta.label}
                      </span>
                      <span className="font-semibold text-slate-900">
                        {matchedRate.offer.productLabel}
                      </span>
                      <span className="text-slate-300">·</span>
                      <span className="text-amber-700 font-medium">
                        {matchedRate.offer.sourceLabelVi || "Giá demo"}
                      </span>
                    </div>
                    {validity && (
                      <Pill
                        tone={validity.tone}
                        title={
                          validity.expiresAt
                            ? `offerValidTo: ${formatShortDate(validity.expiresAt)}`
                            : undefined
                        }
                      >
                        {validity.labelVi}
                      </Pill>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono-tabular">
                    {matchedRate.offer.offerValidTo
                      ? `Thời gian quotation dự kiến: ${matchedRate.offer.potentialQuotationValidFrom || matchedRate.offer.validFrom} – ${matchedRate.offer.potentialQuotationValidTo || matchedRate.offer.validTo} (khác hạn offer)`
                      : `Thời hạn từ nguồn: ${formatShortDate(matchedRate.offer.validFrom)} – ${formatShortDate(matchedRate.offer.validTo)}`}
                  </div>

                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <div>
                      <div className="text-xs text-slate-500">
                        {`Phần tiền ${matchedRate.currency}/container (${matchedRate.equipmentType})`}
                      </div>
                      <div
                        className={`font-semibold text-sm font-mono-tabular mt-0.5 ${
                          commercialPriceBasis(matchedRate).comparable
                            ? "text-slate-900"
                            : "text-amber-800"
                        }`}
                      >
                        {formatCurrency(
                          matchedRate.unitPrice,
                          matchedRate.currency,
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Đơn vị tính: Mỗi container ({matchedRate.equipmentType}
                        {matchedRate.breakdown.isoEquipmentSizeType
                          ? ` · ISO ${matchedRate.breakdown.isoEquipmentSizeType}`
                          : ""}
                        )
                      </div>
                    </div>

                    <div className="text-right">
                      <div className="text-xs text-slate-500">
                        {`Phần ${matchedRate.currency} × ${matchedRate.quantity} cont (chưa phải all-in)`}
                      </div>
                      <div className="font-semibold text-sm font-mono-tabular text-primary-700 mt-0.5">
                        {formatCurrency(
                          matchedRate.totalEstimatedPrice,
                          matchedRate.currency,
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Tiền tệ: {matchedRate.currency} · {schedule.serviceMode}
                        {matchedRate.offer.commodityGroup
                          ? ` · Hàng ${matchedRate.offer.commodityGroup}`
                          : ""}
                      </div>
                    </div>
                  </div>

                  {matchedRate.offer.potentialQuotationValidTo && (
                    <p className="pt-2 border-t border-slate-200/70 text-[11px] text-slate-500">
                      Hiệu lực Quotation dự kiến từ offer: <strong className="text-slate-700">{formatShortDate(matchedRate.offer.potentialQuotationValidTo)}</strong>
                    </p>
                  )}

                  {riskFlags.length > 0 && (
                    <div className="pt-2.5 border-t border-slate-200/80">
                      <FlagList flags={riskFlags} detailed />
                    </div>
                  )}

                  {/* Comparability Notice */}
                  <div className="pt-2.5 border-t border-slate-200/80 text-xs">
                    {commercialPriceBasis(matchedRate).comparable ? (
                      <div className="flex items-start gap-2 text-teal-800">
                        <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" />
                        <span>
                          <strong>Đủ điều kiện so sánh trực tiếp:</strong>{" "}
                          {lumpSum
                            ? "Giá tổng hợp theo phạm vi nguồn đã lưu; chưa có bảng phí tách riêng."
                            : "Phần phí theo container đã xác định cùng tiền tệ; chưa phải giá all-in."}
                        </span>
                      </div>
                    ) : (
                      <div className="flex items-start gap-2 text-amber-900">
                        <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                        <span>
                          <strong>Chưa đủ điều kiện xếp hạng trực tiếp:</strong>{" "}
                          {matchedRate.incomparabilityReason}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* 2. Included Charges Breakdown (Ocean Freight + Included Surcharges) */}
                <div className="space-y-2.5">
                  <h3 className="font-display font-semibold text-xs text-slate-900">
                    {lumpSum
                      ? "Giá tổng hợp từ nguồn"
                      : "Các khoản giá nguồn đã cung cấp"}{" "}
                    · 1 cont {matchedRate.equipmentType}
                  </h3>

                  <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 text-xs">
                    {lumpSum && (
                      <p className="p-3 text-slate-600">
                        Nguồn chỉ cung cấp giá tổng hợp. Chưa có chi tiết cước
                        biển và từng phụ phí; không coi đây là bảng phí đã được
                        xác minh riêng.
                      </p>
                    )}
                    {!lumpSum &&
                      includedCharges.map((charge) => (
                        <div
                          key={charge.code}
                          className="p-3 flex items-center justify-between gap-3"
                        >
                          <div>
                            <div className="font-medium text-slate-900">
                              {charge.name}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono-tabular">
                              Mã phí: {charge.code} ·{" "}
                              {charge.rateBaseType === "DOCUMENT"
                                ? "Mỗi B/L"
                                : `Mỗi container${
                                    charge.unitOfMeasure
                                      ? ` (${charge.unitOfMeasure})`
                                      : ""
                                  }`}
                              {charge.locationProposal
                                ? ` · ${charge.locationProposal}`
                                : ""}
                            </div>
                          </div>
                          <div className="font-mono-tabular font-semibold text-slate-900 shrink-0">
                            {charge.amount !== undefined
                              ? formatCurrency(
                                  charge.amount,
                                  charge.currency || "USD",
                                )
                              : "Đã bao gồm"}
                          </div>
                        </div>
                      ))}

                    <div className="p-3 bg-slate-50 flex items-center justify-between font-semibold text-slate-900">
                      <span>
                        {`Subtotal ${matchedRate.currency}/cont (chưa phải all-in)`}
                      </span>
                      <span className="font-mono-tabular">
                        {formatCurrency(
                          matchedRate.unitPrice,
                          matchedRate.currency,
                        )}
                      </span>
                    </div>
                  </div>
                </div>

                {/* 3. Lump-sum Included, Document/Cargo-item, or Excluded Charges */}
                {excludedCharges.length > 0 && (
                  <div className="space-y-2.5">
                    <h3 className="font-display font-semibold text-xs text-slate-900">
                      Khoản phí đã gộp Lump sum / Thu theo lô (B/L) / Thu riêng
                      tại cảng
                    </h3>
                    <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 text-xs">
                      {excludedCharges.map((charge) => (
                        <div
                          key={`${charge.code}-${charge.rateBaseType || "NA"}`}
                          className="p-3 space-y-1 bg-slate-50/40"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-slate-800">
                              {charge.name} ({charge.code})
                            </span>
                            {charge.alreadyIncludedInLumpSum ? (
                              <span className="text-[11px] font-medium text-teal-700 shrink-0">
                                Đã gộp trong Lump sum (Không cộng trùng)
                              </span>
                            ) : charge.basis === "PER_BL" ? (
                              <span className="text-[11px] font-medium text-primary-700 shrink-0">
                                {charge.amount !== undefined
                                  ? `${formatCurrency(
                                      charge.amount,
                                      charge.currency || "USD",
                                    )} / B/L`
                                  : "Tính theo B/L"}
                              </span>
                            ) : (
                              <span className="text-[11px] font-medium text-amber-700 shrink-0">
                                {charge.amount !== undefined
                                  ? `${formatCurrency(
                                      charge.amount,
                                      charge.currency || "USD",
                                    )} (Chưa gộp)`
                                  : "Chưa gộp vào tổng"}
                              </span>
                            )}
                          </div>
                          {charge.note && (
                            <p className="text-[11px] text-slate-500">
                              {charge.note}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {valueAddedServices.length > 0 && <section className="space-y-2"><h3 className="text-xs font-semibold text-slate-800">Dịch vụ giá trị gia tăng (VAS)</h3><ValueAddedServices services={valueAddedServices} /></section>}

                {/* 3c. Commercial conditions: cancellation / no-show / compensation fees (OfferEquipment) */}
                {(() => {
                  const b = matchedRate.breakdown;
                  const fees = [
                    {
                      label: "Phí hủy",
                      amount: b.cancellationFeeAmount,
                      currency: b.cancellationFeeCurrency,
                      uom: b.cancellationFeeUoM,
                    },
                    {
                      label: "Phí không giao hàng (No-show)",
                      amount: b.noShowFeeAmount,
                      currency: b.noShowFeeCurrency,
                      uom: b.noShowFeeUoM,
                    },
                    {
                      label: "Phí bồi hoàn (Compensation)",
                      amount: b.compensationFeeAmount,
                      currency: b.compensationFeeCurrency,
                      uom: b.compensationFeeUoM,
                    },
                  ].filter((f) => typeof f.amount === "number" && Number.isFinite(f.amount));
                  if (fees.length === 0) return null;
                  return (
                    <div className="space-y-2">
                      <h3 className="font-display font-semibold text-xs text-slate-900">
                        Điều kiện thương mại
                      </h3>
                      <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 text-xs">
                        {fees.map((f) => (
                          <div
                            key={f.label}
                            className="p-3 flex items-center justify-between gap-2"
                          >
                            <span className="text-slate-600">{f.label}</span>
                            <span className="font-mono-tabular font-medium text-slate-900">
                              {formatCurrency(
                                f.amount!,
                                f.currency || matchedRate.currency,
                              )}
                              {f.uom
                                ? ` / ${f.uom === "CONTAINER" ? "cont" : f.uom}`
                                : " / cont"}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}

                {/* 4. Conditions & Exclusions */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-display font-semibold text-xs text-slate-900">
                      Điều khoản của hãng &amp; liên kết lịch tàu
                    </h3>
                    <span
                      className="text-[11px] font-mono-tabular px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200"
                      title={matchedRate.matchEvidence?.reasonVi}
                    >
                      {matchedRate.matchConfidence === "VERIFIED_LEG_MATCH"
                        ? matchedRate.matchEvidence?.confidence === "LOW"
                          ? "Khớp chặng theo tên tàu (thiếu IMO)"
                          : "Khớp chặng: IMO, chuyến, cảng, giờ"
                        : "Nguồn liên kết trực tiếp với lịch"}
                    </span>
                  </div>
                  <ul className="rounded-xl border border-slate-200 p-3.5 space-y-2 text-xs text-slate-600 list-disc pl-8">
                    {lumpSum ? (
                      <li>
                        Nguồn chỉ cung cấp giá tổng hợp. Cần đối chiếu phạm vi
                        bao gồm, loại trừ và các phí chưa được liệt kê trước khi
                        báo khách.
                      </li>
                    ) : (
                      [...new Set(matchedRate.offer.conditionsAndExclusions.map(cond => /^https?:\/\//.test(cond.trim()) ? cond.trim() : cond))].map(
                        (cond, idx) => (
                          <li key={idx} className="leading-relaxed break-words">
                            {/^https?:\/\//.test(cond.trim()) ? (
                              // Prices `termsAndConditions` are links to the carrier's clauses.
                              <a
                                href={cond.trim()}
                                target="_blank"
                                rel="noreferrer noopener"
                                className="text-primary-700 underline [overflow-wrap:anywhere]"
                              >
                                Điều khoản của hãng (Prices termsAndConditions)
                              </a>
                            ) : (
                              cond
                            )}
                          </li>
                        ),
                      )
                    )}
                    <li className="leading-relaxed text-slate-500">
                      Tra cứu giá chưa tạo báo giá hãng hoặc booking. Yêu cầu
                      báo giá hãng cần bạn kiểm tra thông tin và xác nhận gửi.
                    </li>
                  </ul>
                  {lumpSum && (
                    <details className="text-xs text-slate-500 mt-2">
                      <summary className="cursor-pointer py-2">
                        Chi tiết kỹ thuật · điều kiện nguồn giá
                      </summary>
                      <ul className="list-disc pl-4">
                        {matchedRate.offer.conditionsAndExclusions.map(
                          (condition, i) => (
                            <li key={i}>{condition}</li>
                          ),
                        )}
                      </ul>
                    </details>
                  )}
                </div>

                <Notice>
                  Báo giá khách hàng được lưu, tính tiền và xuất trong Báo giá
                  khách hàng. Dùng Lưu phương án thành báo giá tại Planner để
                  tạo bản nháp có nguồn.
                </Notice>

                {/* 5. Carrier quotation (POST /quotations): server-validated review + one-time confirmation */}
                {matchedRate.carrierCode === "HLCU" && (
                  <CarrierQuotationPanel
                    key={matchedRate.offer.id}
                    offer={matchedRate.offer}
                    isoEquipmentSizeType={
                      matchedRate.breakdown.isoEquipmentSizeType ||
                      UI_TO_ISO_EQUIPMENT_MAP[matchedRate.equipmentType] ||
                      "45GP"
                    }
                    valueAddedServices={valueAddedServices}
                    isExpired={validity?.state === "EXPIRED"}
                    carrierQuotationsEnabled={carrierQuotationsEnabled}
                    onOpenSaved={quoteContext?.onOpenCarrierQuotation}
                  />
                )}
              </>
            )
          ) : (
            /* SCHEDULE & CUT-OFF TAB */
            <>
              <p
                className="text-[11px] text-slate-500"
                data-testid="drawer-itinerary-source"
              >
                Nguồn hành trình: {itinerarySourceVi(schedule)}
                {schedule.routeSource !== "PRICES" && offerVesselLegs.length > 0
                  ? " · IMO/cờ tàu bổ sung từ offer Prices đã đối chiếu"
                  : ""}
              </p>
              {/* Route Overview */}
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200/80 space-y-3">
                <div className="flex items-center justify-between text-xs text-slate-500">
                  <span>Hành trình tổng quan</span>
                  <span>{formatTransshipment(schedule)}</span>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs text-slate-500">Cảng đi (POL)</div>
                    <div className="font-display font-semibold text-sm text-slate-900">
                      {schedule.pol.name} ({schedule.pol.unlocode})
                    </div>
                    <div className="font-mono-tabular text-xs text-slate-700 mt-0.5">
                      ETD:{" "}
                      {
                        formatOptionTime(
                          schedule.etd,
                          schedule.etdTimezone,
                          schedule.routeSource === "PRICES",
                        ).text
                      }{" "}
                      (
                      {
                        formatOptionTime(
                          schedule.etd,
                          schedule.etdTimezone,
                          schedule.routeSource === "PRICES",
                        ).zone
                      }
                      )
                    </div>
                  </div>

                  <ArrowRight className="w-4 h-4 text-slate-400 shrink-0" />

                  <div className="text-right">
                    <div className="text-xs text-slate-500">Cảng đến (POD)</div>
                    <div className="font-display font-semibold text-sm text-slate-900">
                      {schedule.pod.name} ({schedule.pod.unlocode})
                    </div>
                    <div className="font-mono-tabular text-xs text-slate-700 mt-0.5">
                      ETA:{" "}
                      {
                        formatOptionTime(
                          schedule.eta,
                          schedule.etaTimezone,
                          schedule.routeSource === "PRICES",
                        ).text
                      }{" "}
                      (
                      {
                        formatOptionTime(
                          schedule.eta,
                          schedule.etaTimezone,
                          schedule.routeSource === "PRICES",
                        ).zone
                      }
                      )
                    </div>
                  </div>
                </div>

                {(transshipmentCountOf(schedule) ?? 0) > 0 && (
                  <div className="pt-2.5 border-t border-slate-200/80 flex items-center justify-between text-xs text-slate-600">
                    <span>Cảng chuyển tải:</span>
                    <span className="font-medium text-slate-900">
                      {formatTransshipmentPort(schedule)}
                      {schedule.transshipmentPort?.trim() &&
                      schedule.transshipmentLocode?.trim()
                        ? ` (${schedule.transshipmentLocode.trim()})`
                        : ""}
                    </span>
                  </div>
                )}
              </div>

              {/* Leg-by-Leg Details */}
              <div className="space-y-3">
                <h3 className="font-display font-semibold text-xs text-slate-900">
                  Chi tiết từng chặng tàu
                </h3>

                <div className="space-y-3">
                  {schedule.legs.map((leg, idx) => (
                    <React.Fragment key={leg.legSequence}>
                      <div className="p-4 rounded-xl border border-slate-200 space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-primary-700">
                            Chặng {leg.legSequence} ·{" "}
                            {transshipmentCountOf(schedule) === undefined
                              ? "Chặng tàu"
                              : leg.role === "FEEDER"
                                ? "Feeder Vessel"
                                : leg.role === "MOTHER"
                                  ? "Mother Vessel"
                                  : "Tàu chính (Direct)"}
                          </span>
                          <span className="text-xs font-mono-tabular text-slate-500">
                            {formatTransitDays(leg.transitDays)}
                          </span>
                        </div>

                        <div className="flex items-center justify-between text-xs bg-slate-50 px-3 py-2 rounded-lg">
                          <div className="flex items-center gap-2 font-semibold text-slate-900">
                            <Ship className="w-3.5 h-3.5 text-primary-600" />
                            <span>
                              {vesselDisplayName(
                                leg.vesselName,
                                leg.imoNumber,
                              ) || "chưa chỉ định tàu"}
                            </span>
                          </div>
                          <span className="font-mono-tabular text-slate-600">
                            Voyage: <strong>{leg.voyageNumber || "—"}</strong>
                          </span>
                        </div>
                        {(() => {
                          const o = offerVesselLegs[idx];
                          const imo =
                            leg.imoNumber &&
                            !/^0{7}$|^9{7}$/.test(leg.imoNumber)
                              ? leg.imoNumber
                              : o?.vesselImoNumber;
                          const facts = [
                            imo && `IMO ${imo}`,
                            (leg.vesselFlag || o?.vesselFlag) &&
                              `Cờ ${leg.vesselFlag || o?.vesselFlag}`,
                            (leg.vesselCallSign || o?.vesselCallSign) &&
                              `Hô hiệu ${leg.vesselCallSign || o?.vesselCallSign}`,
                            (leg.carrierServiceCode ||
                              leg.carrierServiceName) &&
                              `Dịch vụ ${[leg.carrierServiceCode, leg.carrierServiceName].filter(Boolean).join(" · ")}`,
                            leg.operatorCarrierCode &&
                              `Khai thác ${leg.operatorCarrierCode}`,
                            leg.importVoyageNumber &&
                              `Chuyến nhập ${leg.importVoyageNumber}`,
                          ].filter(Boolean);
                          return facts.length ? (
                            <div
                              className="flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-slate-500 font-mono-tabular"
                              data-testid="drawer-leg-facts"
                            >
                              {facts.map((f) => (
                                <span key={String(f)}>{f}</span>
                              ))}
                            </div>
                          ) : null;
                        })()}

                        <div className="grid grid-cols-2 gap-3 text-xs pt-1">
                          <div>
                            <div className="text-slate-500 flex items-center gap-1">
                              <MapPin className="w-3 h-3 text-slate-400" />
                              <span>{leg.polName}</span>
                            </div>
                            <div className="font-mono-tabular font-medium text-slate-900 mt-0.5">
                              ETD:{" "}
                              {
                                formatOptionTime(
                                  leg.etd,
                                  leg.etdTimezone,
                                  schedule.routeSource === "PRICES",
                                ).text
                              }{" "}
                              <span className="text-[10px] font-normal text-slate-400 whitespace-nowrap">
                                {
                                  formatOptionTime(
                                    leg.etd,
                                    leg.etdTimezone,
                                    schedule.routeSource === "PRICES",
                                  ).zone
                                }
                              </span>
                            </div>
                            {leg.originTerminal &&
                              leg.originTerminal !==
                                "Not specified in snapshot" && (
                                <div className="text-[11px] text-slate-500 mt-0.5">
                                  Terminal: {leg.originTerminal}
                                  {leg.originSmdgCode
                                    ? ` (SMDG ${leg.originSmdgCode})`
                                    : ""}
                                </div>
                              )}
                          </div>

                          <div>
                            <div className="text-slate-500 flex items-center gap-1">
                              <MapPin className="w-3 h-3 text-teal-600" />
                              <span>{leg.podName}</span>
                            </div>
                            <div className="font-mono-tabular font-medium text-slate-900 mt-0.5">
                              ETA:{" "}
                              {
                                formatOptionTime(
                                  leg.eta,
                                  leg.etaTimezone,
                                  schedule.routeSource === "PRICES",
                                ).text
                              }{" "}
                              <span className="text-[10px] font-normal text-slate-400 whitespace-nowrap">
                                {
                                  formatOptionTime(
                                    leg.eta,
                                    leg.etaTimezone,
                                    schedule.routeSource === "PRICES",
                                  ).zone
                                }
                              </span>
                            </div>
                            {leg.destinationTerminal &&
                              leg.destinationTerminal !==
                                "Not specified in snapshot" && (
                                <div className="text-[11px] text-slate-500 mt-0.5">
                                  Terminal: {leg.destinationTerminal}
                                  {leg.destinationSmdgCode
                                    ? ` (SMDG ${leg.destinationSmdgCode})`
                                    : ""}
                                </div>
                              )}
                          </div>
                        </div>
                      </div>

                      {idx < schedule.legs.length - 1 && (
                        <div className="px-3.5 py-2 rounded-lg bg-amber-50/70 border border-amber-200/70 flex items-center justify-between text-xs text-amber-900">
                          <span className="flex items-center gap-1.5">
                            <Clock className="w-3.5 h-3.5 text-amber-600" />
                            <span>
                              Chuyển tải tại {formatTransshipmentPort(schedule)}
                            </span>
                          </span>
                          <span className="font-mono-tabular font-medium">
                            {schedule.transshipmentDwellHours !== undefined
                              ? `Chờ nối tàu ~${schedule.transshipmentDwellHours} giờ`
                              : "Chưa có thời gian nối tàu"}
                          </span>
                        </div>
                      )}
                    </React.Fragment>
                  ))}
                </div>
              </div>

              {/* One deadline timeline: schedule cut-offs + price deadlines */}
              <div className="space-y-2.5">
                <h3 className="font-display font-semibold text-xs text-slate-900">
                  Mốc hạn chót
                </h3>
                <p className="text-[11px] text-slate-500">
                  Nguồn:{" "}
                  {schedule.routeSource === "PRICES"
                    ? ""
                    : "Schedules cutOffTimes · "}
                  {matchedRate
                    ? "Prices cutOffDateTime / documentationClosureDateTime / verifiedGrossMassDateTime / offerValidTo"
                    : "chưa có offer Prices"}
                </p>
                <div className="rounded-xl border border-slate-200 p-3.5">
                  <DeadlineTimeline
                    entries={deadlines}
                    formatAt={formatShortDate}
                  />
                </div>
              </div>

              {/* Terminal */}
              <div className="space-y-2.5">
                <h3 className="font-display font-semibold text-xs text-slate-900">
                  Thông tin Terminal
                </h3>
                <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 text-xs">
                  <div className="p-3 flex items-center justify-between">
                    <span className="text-slate-500">
                      Cảng xếp hàng (Origin Terminal)
                    </span>
                    <span className="font-medium text-slate-900">
                      {schedule.originTerminal &&
                      schedule.originTerminal !== "Not specified in snapshot"
                        ? schedule.originTerminal
                        : "Chưa ghi nhận trong dữ liệu mẫu"}
                    </span>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer Action */}
        <div className="p-4 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
          <Button
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            Đóng
          </Button>

          <CreateQuoteAction
            context={quoteContext}
            scheduleId={schedule.id}
            priced={Boolean(matchedRate) && validity?.state !== "EXPIRED"}
            offerSelection={offerSelection}
            className="ml-auto"
          />
          {onToggleWatchlist && <Button
            onClick={() => onToggleWatchlist(schedule)}
            aria-pressed={isSaved}
            variant="secondary"
            className="min-h-10"
          >
            {isSaved ? (
              <>
                <BookmarkCheck className="w-4 h-4" />
                <span>Bỏ lưu theo dõi</span>
              </>
            ) : (
              <>
                <Bookmark className="w-4 h-4" />
                <span>Lưu để theo dõi</span>
              </>
            )}
          </Button>}
        </div>
      </div>
    </div>
  );
};
