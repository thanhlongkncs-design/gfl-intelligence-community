import {
  formatTransitDays,
  evaluateEtaDeadline,
  scheduleDayTime,
  formatTransshipment,
} from "@shared/shipmentInsights";
import { getOfferValidity } from "@shared/shipmentInsights";
import {
  labelChargeBasis,
  labelChargeLocation,
  matchSelectedQuoteRate,
  summarizeOfferPrice,
} from "@shared/offerPricePresentation";
import { useOverlay } from "./useOverlay";
import { Button } from "./ui";
import { buildInitialPlannerSearchFilters } from "@shared/carrierCore";
import React, { useMemo } from "react";
import {
  X,
  CheckCircle2,
  AlertCircle,
  Bookmark,
  BookmarkCheck,
  Sparkles,
} from "lucide-react";
import {
  ContainerEquipmentType,
  DemoFreightRateOffer,
  MatchedScheduleRate,
  QuoteProductFilter,
  type QuoteOfferSelection,
  RouteIntelligenceSummary,
  ScheduleOption,
} from "@shared/types";
import { getCarrierBadgeMeta } from "@shared/oceanDomain";
import {
  quoteRateFor,
  commercialPriceBasis,
  eligibleCommercialPrice,
  commercialComparisonIssue,
} from "@shared/shipmentOptions";
import {
  computeRouteIntelligence,
  formatOceanCurrency,
  formatShortDayMonth,
  formatViDate,
} from "@shared/intelligence";

interface ScheduleCompareModalProps {
  now: number;
  isOpen: boolean;
  schedules: ScheduleOption[];
  latestEtaDeadline: string;
  equipmentType?: ContainerEquipmentType;
  containerQuantity?: number;
  quoteProductFilter?: QuoteProductFilter;
  rateOffers?: DemoFreightRateOffer[];
  /** Full search result: an offer matching several schedules is not linked (ambiguous). */
  candidateSchedules?: ScheduleOption[];
  intelligence: RouteIntelligenceSummary;
  offerSelections?: Record<string, QuoteOfferSelection>;
  watchlistIds: string[];
  onClose: () => void;
  onToggleWatchlist: (schedule: ScheduleOption) => void;
  onRemoveFromCompare: (id: string) => void;
  onInspectPriceDetail?: (schedule: ScheduleOption, offer: QuoteOfferSelection) => void;
}

const formatDayMonth = formatViDate;
const formatShortViDate = formatShortDayMonth;
const formatCurrency = formatOceanCurrency;

export const ScheduleCompareModal: React.FC<ScheduleCompareModalProps> = ({
  now,
  isOpen,
  schedules,
  latestEtaDeadline,
  equipmentType = "40HC",
  containerQuantity = 0,
  quoteProductFilter = "ALL",
  rateOffers,
  candidateSchedules,
  offerSelections,
  watchlistIds,
  onClose,
  onToggleWatchlist,
  onRemoveFromCompare,
  onInspectPriceDetail,
}) => {
  const comparedItems = useMemo(() => {
    return schedules.map((opt) => {
      const criteria = { equipmentType, containerQuantity, quoteProductFilter };
      // The matrix shows the selected product. The ranking uses the Planner default.
      const defaultRate = quoteRateFor(opt, criteria, rateOffers, candidateSchedules, now);
      const selection = offerSelections?.[opt.id];
      const rate = selection
        ? matchSelectedQuoteRate(opt, criteria, rateOffers ?? [], selection, candidateSchedules, now)
        : defaultRate;
      const usesDefaultOffer = rate?.offer.id === defaultRate?.offer.id;
      const expired = rate && getOfferValidity(rate.offer, now).state === "EXPIRED";
      const rankingRate = defaultRate && eligibleCommercialPrice(commercialPriceBasis(defaultRate), now)
        ? defaultRate
        : null;
      const etaDate = opt.eta.split(" ")[0];
      const etaState = evaluateEtaDeadline(opt.eta, latestEtaDeadline).state;
      const isLate = etaState === 'LATE';

      return {
        opt,
        rate,
        rankingRate,
        usesDefaultOffer,
        expired,
        etaDate,
        isLate,
        etaState,
      };
    });
  }, [
    schedules,
    equipmentType,
    containerQuantity,
    quoteProductFilter,
    rateOffers,
    candidateSchedules,
    offerSelections,
    latestEtaDeadline,
    now,
  ]);

  // Deterministic Smart Recommendations across the selected comparison set
  const smartComparisonSummary = useMemo(() => {
    if (comparedItems.length === 0) return null;

    const ranking = computeRouteIntelligence(
      schedules,
      {
        ...buildInitialPlannerSearchFilters("MOCK"),
        latestEta: latestEtaDeadline,
        equipmentType,
        containerQuantity,
        quoteProductFilter,
        priority: "BEST_BALANCE",
      },
      rateOffers || [],
      now,
      candidateSchedules || schedules,
    );
    const hasKnownEta = Boolean(ranking.earliestEtaOption);
    const hasKnownTransit = Boolean(ranking.shortestTransitOption);
    const itemFor = (id?: string) => comparedItems.find((x) => x.opt.id === id);
    const earliestEtaItem =
      itemFor(ranking.earliestEtaOption?.id) || comparedItems[0];
    const shortestTransitItem =
      itemFor(ranking.shortestTransitOption?.id) || comparedItems[0];
    const lowestPriceItem = itemFor(ranking.lowestPriceOption?.id) || null;
    const balanced = itemFor(ranking.bestBalanceOption?.id);
    const hasIncomparableOrUnpriced =
      Boolean(ranking.priceComparisonIssue) ||
      comparedItems.some((i) => !i.rankingRate);
    const eligible = comparedItems.filter((i) => i.rankingRate);
    const hasOtherModePrices =
      eligible.some((i) => i.rankingRate!.offer.sourceMode === "LIVE") &&
      eligible.some((i) => i.rankingRate!.offer.sourceMode !== "LIVE");
    const unit = (r: MatchedScheduleRate, amount = r.unitPrice) =>
      `${formatCurrency(amount, r.currency)}/${r.equipmentType}`;
    const comparableEtas =
      scheduleDayTime(lowestPriceItem?.etaDate) !== undefined &&
      hasKnownEta;
    const gap = Math.max(
      0,
      Math.round(
        (Date.parse(lowestPriceItem?.etaDate || "") -
          Date.parse(earliestEtaItem.etaDate)) /
          86_400_000,
      ),
    );
    const arrival = !comparableEtas
      ? "chưa đủ ETA để tính chênh lệch ngày đến"
      : gap > 0
        ? `đến sớm hơn ${gap} ngày`
        : "cùng ngày đến";
    const sameBasis =
      lowestPriceItem?.rankingRate &&
      earliestEtaItem.rankingRate &&
      !commercialComparisonIssue(
        commercialPriceBasis(lowestPriceItem.rankingRate),
        commercialPriceBasis(earliestEtaItem.rankingRate),
        now,
      );
    const bestBalanceVessel =
      balanced?.opt.motherVessel || "Chưa đủ dữ liệu cùng phạm vi";
    let balanceExplanation = balanced
      ? `${bestBalanceVessel} cân bằng tốt nhất theo 55% thời gian đến và 45% giá, chuẩn hóa trong nhóm cùng điều kiện. `
      : `${ranking.priceComparisonIssue || "Chưa đủ giá hoặc ETA để chấm điểm cân bằng."} `;
    if (
      hasKnownEta &&
      lowestPriceItem &&
      earliestEtaItem.opt.id === lowestPriceItem.opt.id
    ) {
      balanceExplanation += `${lowestPriceItem.opt.motherVessel} vừa có đơn giá thấp nhất (${unit(lowestPriceItem.rankingRate!)}), vừa đến cảng sớm nhất (${formatShortViDate(earliestEtaItem.opt.eta)}).`;
    } else if (hasKnownEta && lowestPriceItem && sameBasis) {
      const difference =
        earliestEtaItem.rankingRate!.unitPrice - lowestPriceItem.rankingRate!.unitPrice;
      balanceExplanation += `${lowestPriceItem.opt.motherVessel} tiết kiệm ${unit(lowestPriceItem.rankingRate!, difference)}, tổng ${formatCurrency(difference * containerQuantity, lowestPriceItem.rankingRate!.currency)} cho ${containerQuantity} cont. ${earliestEtaItem.opt.motherVessel} ${arrival} (${formatShortViDate(earliestEtaItem.opt.eta)}).`;
    } else {
      if (lowestPriceItem)
        balanceExplanation += `${lowestPriceItem.opt.motherVessel} có đơn giá thấp nhất trong các giá còn hiệu lực so sánh được (${unit(lowestPriceItem.rankingRate!)}). `;
      balanceExplanation += hasKnownEta
        ? `${earliestEtaItem.opt.motherVessel} đến cảng sớm nhất (${formatShortViDate(earliestEtaItem.opt.eta)}); chưa có giá còn hiệu lực cùng nguồn và phạm vi để tính chênh lệch.`
        : "Hãng chưa trả ETA để so sánh tiến độ.";
    }
    if (hasOtherModePrices)
      balanceExplanation +=
        " Giá demo (MOCK) không được xếp hạng cùng giá LIVE của hãng.";

    return {
      earliestEtaItem,
      hasEtaDeadline: ranking.hasEtaDeadline,
      hasKnownEta,
      hasKnownTransit,
      shortestTransitItem,
      lowestPriceItem,
      hasIncomparableOrUnpriced,
      bestBalanceVessel,
      balanceExplanation,
    };
  }, [
    comparedItems,
    schedules,
    rateOffers,
    candidateSchedules,
    equipmentType,
    containerQuantity,
    quoteProductFilter,
    latestEtaDeadline,
    now,
  ]);

  const dialogRef = useOverlay(isOpen && schedules.length > 0, onClose);
  if (!isOpen || schedules.length === 0) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 lg:p-6 bg-slate-900/40 backdrop-blur-[1px]">
      <div
        className="fixed inset-0"
        onClick={onClose}
        aria-label="Đóng bảng so sánh"
      />

      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="So sánh phương án"
        className="relative z-10 w-full max-w-4xl bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-500">
              So sánh lịch tàu &amp; Giá cước ({containerQuantity || "—"} ×{" "}
              {equipmentType}) ·{" "}
              <span className="text-slate-600 font-medium">
                Nguồn DEMO/LIVE theo từng phương án
              </span>
            </div>
            <h2 className="font-display font-bold text-base text-slate-900 mt-0.5">
              So sánh {schedules.length} phương án đã chọn
            </h2>
          </div>
          <Button
            onClick={onClose}
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </Button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-auto p-6 space-y-5">
          {/* Smart Recommendation Summary Box */}
          {smartComparisonSummary && (
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-display font-bold text-slate-900 flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-primary-600" />
                  <span>Đánh giá &amp; Đề xuất theo tiêu chí</span>
                </span>
                {latestEtaDeadline && latestEtaDeadline !== "Not provided" && (
                  <span className="text-slate-500 font-mono-tabular">
                    Hạn ETA khách hàng: {formatDayMonth(latestEtaDeadline)}
                  </span>
                )}
              </div>

              {comparedItems.some(item => !item.usesDefaultOffer) && (
                <p className="text-slate-600">
                  Xếp hạng dùng giá mặc định của Planner. Bảng bên dưới hiển thị sản phẩm giá đang chọn cho từng phương án.
                </p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                <div className="p-2.5 rounded-lg bg-white border border-slate-200/80">
                  <div className="text-[11px] text-slate-400">
                    Giá so sánh thấp nhất
                  </div>
                  <div className="font-semibold text-slate-900 mt-0.5">
                    {smartComparisonSummary.lowestPriceItem ? (
                      <>
                        {
                          smartComparisonSummary.lowestPriceItem.opt
                            .motherVessel
                        }{" "}
                        · {smartComparisonSummary.lowestPriceItem.rankingRate!.offer.productLabel} ·{" "}
                        <span className="font-mono-tabular text-primary-700">
                          {formatCurrency(
                            smartComparisonSummary.lowestPriceItem.rankingRate!
                              .unitPrice,
                            smartComparisonSummary.lowestPriceItem.rankingRate!
                              .currency,
                          )}
                          /
                          {
                            smartComparisonSummary.lowestPriceItem.rankingRate!
                              .equipmentType
                          }
                        </span>
                      </>
                    ) : (
                      "Chưa đủ dữ liệu cùng phạm vi"
                    )}
                  </div>
                </div>

                <div className="p-2.5 rounded-lg bg-white border border-slate-200/80">
                  <div className="text-[11px] text-slate-400">
                    Đến cảng sớm nhất (ETA)
                  </div>
                  <div className="font-semibold text-slate-900 mt-0.5">
                    {smartComparisonSummary.hasKnownEta
                      ? smartComparisonSummary.earliestEtaItem.opt.motherVessel
                      : "Chưa có ETA"}{" "}
                    ·{" "}
                    <span className="font-mono-tabular text-teal-700">
                      {formatShortViDate(
                        smartComparisonSummary.earliestEtaItem.opt.eta,
                      )}
                    </span>
                  </div>
                </div>

                <div className="p-2.5 rounded-lg bg-white border border-slate-200/80">
                  <div className="text-[11px] text-slate-400">
                    Transit ngắn nhất
                  </div>
                  <div className="font-semibold text-slate-900 mt-0.5">
                    {smartComparisonSummary.hasKnownTransit
                      ? smartComparisonSummary.shortestTransitItem.opt
                          .motherVessel
                      : "Chưa có transit"}{" "}
                    ·{" "}
                    <span className="font-mono-tabular text-slate-800">
                      {smartComparisonSummary.hasKnownTransit
                        ? `${smartComparisonSummary.shortestTransitItem.opt.transitDays} ngày`
                        : "—"}
                    </span>
                  </div>
                </div>
              </div>

              <p className="text-slate-700 leading-relaxed">
                <strong className="text-slate-900">
                  Phân tích đánh đổi (Giá vs. Tiến độ):
                </strong>{" "}
                {smartComparisonSummary.balanceExplanation}
              </p>

              {smartComparisonSummary.hasIncomparableOrUnpriced && (
                <div className="flex items-start gap-2 text-amber-800 pt-1">
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <span>
                    <strong>Lưu ý phạm vi so sánh giá:</strong> Phương án chưa
                    có giá hoặc có đơn vị tiền tệ / phạm vi phụ phí khác (ví dụ:
                    báo giá EUR chưa gồm MFR) được hiển thị nguyên trạng và
                    không đưa vào xếp hạng giá trực tiếp.
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Compact Comparison Matrix */}
          <div
            role="region"
            aria-label="Bảng so sánh phương án"
            tabIndex={0}
            className="gfl-table-region"
          >
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200">
                  <th className="w-44 p-3.5 text-xs font-medium text-slate-500">
                    Tiêu chí so sánh
                  </th>
                  {comparedItems.map(({ opt, usesDefaultOffer }) => {
                    const carrierMeta = getCarrierBadgeMeta(
                      opt.carrierCode,
                      opt.carrierName,
                    );
                    const isLowestPrice = usesDefaultOffer &&
                      smartComparisonSummary?.lowestPriceItem?.opt.id ===
                      opt.id;
                    const isEarliestEta =
                      smartComparisonSummary?.hasKnownEta &&
                      smartComparisonSummary.earliestEtaItem?.opt.id === opt.id;
                    const isShortestTransit =
                      smartComparisonSummary?.hasKnownTransit &&
                      smartComparisonSummary.shortestTransitItem?.opt.id ===
                        opt.id;

                    let singleBadge = "";
                    if (isLowestPrice) singleBadge = "Giá tốt nhất";
                    else if (isEarliestEta) singleBadge = "ETA sớm nhất";
                    else if (isShortestTransit)
                      singleBadge = "Transit ngắn nhất";

                    return (
                      <th
                        key={opt.id}
                        className="p-3.5 border-l border-slate-200 align-top"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="space-y-1">
                            <span
                              className={`inline-block px-2 py-0.5 rounded border text-[11px] font-semibold ${carrierMeta.badgeClass}`}
                            >
                              {carrierMeta.label}
                            </span>
                            <div className="font-display font-bold text-sm text-slate-900">
                              {opt.vesselName || opt.motherVessel}
                            </div>
                            <div className="text-xs text-slate-500">
                              {opt.pol.name} → {opt.pod.name}
                            </div>
                          </div>
                          {schedules.length > 1 && (
                            <Button
                              onClick={() => onRemoveFromCompare(opt.id)}
                              className="text-[11px] text-slate-400 hover:text-red-600 cursor-pointer"
                            >
                              Bỏ
                            </Button>
                          )}
                        </div>
                        {singleBadge && (
                          <div className="mt-1.5 text-[11px] font-semibold text-primary-700">
                            {singleBadge}
                          </div>
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>

              <tbody className="divide-y divide-slate-200 text-xs">
                {/* 1. Comparable Freight Rate */}
                <tr>
                  <td className="p-3.5 text-slate-500 bg-slate-50/40 font-medium">
                    Đơn giá ({equipmentType})
                  </td>
                  {comparedItems.map(({ opt, rate, expired, usesDefaultOffer }) => {
                    const isLowest = usesDefaultOffer &&
                      smartComparisonSummary?.lowestPriceItem?.opt.id ===
                      opt.id;
                    return (
                      <td
                        key={opt.id}
                        className="p-3.5 border-l border-slate-200 align-top"
                      >
                        {rate ? (
                          <div className="space-y-1">
                            <div
                              className={`font-mono-tabular font-bold text-sm ${
                                !commercialPriceBasis(rate).comparable
                                  ? "text-amber-800"
                                  : isLowest
                                    ? "text-primary-700"
                                    : "text-slate-900"
                              }`}
                            >
                              {formatCurrency(rate.unitPrice, rate.currency)} /{" "}
                              {equipmentType}
                            </div>
                            {expired && (
                              <div
                                className="text-[11px] font-semibold text-rose-700"
                                data-testid="compare-price-expired"
                              >
                                Hết hiệu lực · chỉ tham khảo, không dùng để so
                                giá
                              </div>
                            )}
                            <div className="text-[11px] text-slate-500">
                              {rate.offer.carrierCode === "HLCU"
                                ? "Phần theo tiền tệ/container; chưa phải all-in"
                                : commercialPriceBasis(rate).comparable
                                  ? `Tổng ${formatCurrency(rate.totalEstimatedPrice, rate.currency)} (${containerQuantity} cont)`
                                  : "Khác phạm vi phí / tiền tệ"}
                            </div>
                            {onInspectPriceDetail && (
                              <Button
                                type="button"
                                onClick={() => {
                                  onClose();
                                  onInspectPriceDetail(opt, {
                                    offerId: rate.offer.id, productType: rate.offer.productType,
                                  });
                                }}
                                className="text-[11px] text-primary-600 hover:underline font-medium cursor-pointer"
                              >
                                Xem bóc tách phí →
                              </Button>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400 font-medium">
                            Chưa có giá
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>

                {/* 2. Offer Product */}
                <tr>
                  <td className="p-3.5 text-slate-500 bg-slate-50/40">
                    Sản phẩm báo giá
                  </td>
                  {comparedItems.map(({ opt, rate }) => (
                    <td
                      key={opt.id}
                      className="p-3.5 border-l border-slate-200"
                    >
                      {rate ? (
                        <span>
                          <strong className="text-slate-800">
                            {rate.offer.productLabel}
                          </strong>{" "}
                          <span className="text-slate-500 text-[11px]">
                            ·{" "}
                            {rate.offer.sourceMode === "LIVE"
                              ? "Giá LIVE"
                              : "Giá demo"}
                          </span>
                        </span>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                  ))}
                </tr>

                {/* 3. Included / Excluded Charges Scope */}
                <tr>
                  <td className="p-3.5 text-slate-500 bg-slate-50/40">
                    Phạm vi phí
                  </td>
                  {comparedItems.map(({ opt, rate }) => {
                    if (!rate) {
                      return (
                        <td
                          key={opt.id}
                          className="p-3.5 border-l border-slate-200 text-slate-400"
                        >
                          —
                        </td>
                      );
                    }
                    const price = summarizeOfferPrice(rate.breakdown);
                    return (
                      <td
                        key={opt.id}
                        className="p-3.5 border-l border-slate-200 leading-relaxed"
                      >
                        <div className="space-y-1.5">
                          {price.oceanFreightAmount !== undefined && (
                            <div>
                              SEA:{" "}
                              {formatCurrency(
                                price.oceanFreightAmount,
                                price.currency,
                              )}
                              /cont
                            </div>
                          )}
                          <div className="text-slate-600">
                            Phần {price.currency}/cont:{" "}
                            {formatCurrency(
                              price.subtotalPerContainer,
                              price.currency,
                            )}
                          </div>
                          {price.additionalGroups.map((g, index) => (
                            <div key={index} className="text-amber-800">
                              {labelChargeLocation(g.locationProposal)}:{" "}
                              {formatCurrency(g.amount, g.currency)}/
                              {labelChargeBasis(g.basis, g.unitOfMeasure)}
                            </div>
                          ))}
                          {price.includedInLumpSum.length > 0 && (
                            <div className="text-slate-500">
                              {price.includedInLumpSum
                                .map((c) => c.code)
                                .join(", ")}{" "}
                              đã gồm (không cộng lại)
                            </div>
                          )}
                          {price.nonQuantifiedCharges.length > 0 && (
                            <div className="text-amber-800">
                              Có phí chưa định lượng
                            </div>
                          )}
                          <div className="text-slate-500">
                            Chưa phải giá all-in
                          </div>
                        </div>
                      </td>
                    );
                  })}
                </tr>

                {/* 4. ETD */}
                <tr>
                  <td className="p-3.5 text-slate-500 bg-slate-50/40">
                    Ngày đi (ETD)
                  </td>
                  {comparedItems.map(({ opt }) => (
                    <td
                      key={opt.id}
                      className="p-3.5 border-l border-slate-200 font-mono-tabular font-semibold text-slate-900"
                    >
                      {formatDayMonth(opt.etd)}
                    </td>
                  ))}
                </tr>

                {/* 5. ETA */}
                <tr>
                  <td className="p-3.5 text-slate-500 bg-slate-50/40">
                    Ngày đến (ETA)
                  </td>
                  {comparedItems.map(({ opt, isLate, etaState }) => {
                    const isEarliest =
                      smartComparisonSummary?.hasKnownEta &&
                      smartComparisonSummary.earliestEtaItem?.opt.id === opt.id;
                    return (
                      <td
                        key={opt.id}
                        className="p-3.5 border-l border-slate-200 font-mono-tabular"
                      >
                        <span
                          className={`font-semibold ${
                            isLate
                              ? "text-red-600"
                              : isEarliest
                                ? "text-teal-700"
                                : "text-slate-900"
                          }`}
                        >
                          {formatDayMonth(opt.eta)}
                        </span>
                        {smartComparisonSummary?.hasEtaDeadline && (
                          <div className="mt-0.5 text-[11px]">
                            {etaState === 'UNKNOWN' ? (
                              <span className="text-slate-500">
                                Chưa có ETA để đối chiếu
                              </span>
                            ) : isLate ? (
                              <span className="text-red-600 font-medium">
                                Trễ hạn yêu cầu
                              </span>
                            ) : (
                              <span className="text-teal-700">
                                Đúng hạn yêu cầu
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>

                {/* 6. Transit Time */}
                <tr>
                  <td className="p-3.5 text-slate-500 bg-slate-50/40">
                    Thời gian vận chuyển
                  </td>
                  {comparedItems.map(({ opt }) => {
                    const isShortest =
                      smartComparisonSummary?.hasKnownTransit &&
                      smartComparisonSummary.shortestTransitItem?.opt.id ===
                        opt.id;
                    return (
                      <td
                        key={opt.id}
                        className={`p-3.5 border-l border-slate-200 font-mono-tabular font-bold ${
                          isShortest ? "text-primary-700" : "text-slate-900"
                        }`}
                      >
                        {formatTransitDays(opt.transitDays)}
                      </td>
                    );
                  })}
                </tr>

                {/* 7. Transshipments */}
                <tr>
                  <td className="p-3.5 text-slate-500 bg-slate-50/40">
                    Chuyển tải
                  </td>
                  {comparedItems.map(({ opt }) => (
                    <td
                      key={opt.id}
                      className="p-3.5 border-l border-slate-200"
                    >
                      {formatTransshipment(opt)}
                    </td>
                  ))}
                </tr>

                {/* 8. Save to Monitoring */}
                <tr>
                  <td className="p-3.5 text-slate-500 bg-slate-50/40">
                    Theo dõi phương án
                  </td>
                  {comparedItems.map(({ opt }) => {
                    const isSaved = watchlistIds.includes(opt.id);
                    return (
                      <td
                        key={opt.id}
                        className="p-3.5 border-l border-slate-200"
                      >
                        <Button
                          onClick={() => onToggleWatchlist(opt)}
                          className={`w-full py-2 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                            isSaved
                              ? "bg-primary-600 text-white"
                              : "bg-primary-600 text-white hover:bg-primary-700"
                          }`}
                        >
                          {isSaved ? (
                            <>
                              <BookmarkCheck className="w-3.5 h-3.5" />
                              <span>Đã lưu theo dõi</span>
                            </>
                          ) : (
                            <>
                              <Bookmark className="w-3.5 h-3.5" />
                              <span>Lưu để theo dõi</span>
                            </>
                          )}
                        </Button>
                      </td>
                    );
                  })}
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};