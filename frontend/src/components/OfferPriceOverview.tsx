import React, { useState } from "react";
import type {
  ContainerEquipmentType,
  DemoFreightRateOffer,
  EquipmentRateBreakdown,
  OfferDepartureAvailability,
} from "@shared/types";
import {
  availabilityChipVi,
  describeOfferDgp,
  groupOfferAvailability,
  summarizeSpotAvailability,
  isPreviousOfferExpired,
  labelChargeBasis,
  labelChargeLocation,
  offerProductSemanticsVi,
  QQ_TERMS_VI,
  spotTermsVi,
  type PreviousOfferComparison,
  summarizeOfferPrice,
} from "@shared/offerPricePresentation";
import { formatOceanCurrency } from "@shared/intelligence";
import { formatDurationVi } from "@shared/shipmentInsights";
import { vesselDisplayName } from "@shared/sourceMatching";
import { Notice, PriceTile, useNow } from "./ui";

interface OfferPriceOverviewProps {
  offer: DemoFreightRateOffer;
  breakdown: EquipmentRateBreakdown;
  equipmentType: ContainerEquipmentType;
  /** Detailed version is used for independent offers; compact for schedule cards. */
  detailed?: boolean;
  showItinerary?: boolean;
  /** Δ vs the previous stored offer (server-computed; absent when none is comparable). */
  comparison?: PreviousOfferComparison;
  /** The card shows both products as tiles itself: skip the single-price headline. */
  hideHeadline?: boolean;
  /** Rendered right under the price headline (e.g. the QQ / Spot tiles). */
  children?: React.ReactNode;
  /** Heading content shown at the left of the validity row (e.g. "Giá mua / 40HC"). */
  lead?: React.ReactNode;
}

function formatOfferExpiry(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return `${date.toLocaleString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour12: false,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })} (giờ VN)`;
}

function formatLegTime(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return `${date.toLocaleString("vi-VN", {
    timeZone: "UTC",
    hour12: false,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })} UTC`;
}

/**
 * One consistent price vocabulary across matched schedules, independent offers,
 * comparison and details. Values come from normalized carrier lines; VAS remains
 * optional and no FX conversion or B/L-to-container allocation is performed.
 */
export function OfferPriceOverview({
  offer,
  breakdown,
  equipmentType,
  detailed = false,
  showItinerary = false,
  comparison,
  hideHeadline = false,
  children,
  lead,
}: OfferPriceOverviewProps) {
  const now = useNow(30_000);
  const summary = summarizeOfferPrice(breakdown);
  const dgp = describeOfferDgp(offer, breakdown);
  const expiresAt = offer.offerValidTo ? Date.parse(offer.offerValidTo) : NaN;
  const remainingMs = Number.isFinite(expiresAt) ? expiresAt - now : NaN;
  const expired = Number.isFinite(remainingMs) && remainingMs <= 0;
  const [expanded,setExpanded] = useState(false);
  const showDetails = detailed || expanded;
  const reference = Object.entries(offer.referenceEquipmentRates || {}).filter(
    ([key, bd]) => key !== equipmentType && bd,
  );
  return (
    <div className="space-y-2 text-xs" data-testid="offer-price-overview">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {lead && <div className="mr-auto flex items-center gap-2">{lead}</div>}
      <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
      {offer.offerValidTo && (
        // LIVE offers live ~6 h: the countdown leads the price, not a footnote.
        <div
          data-testid="offer-expiry"
          data-expired={expired ? "true" : "false"}
          className={`flex flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md border px-2 py-1 text-[11px] ${
            expired
              ? "border-rose-200 bg-rose-50 text-rose-800"
              : remainingMs < 6 * 3_600_000
                ? "border-amber-200 bg-amber-50 text-amber-900"
                : "border-slate-200 bg-slate-50 text-slate-700"
          }`}
        >
          <strong className="font-semibold">
            {expired
              ? "Giá đã hết hạn — tra cứu lại trước khi dùng"
              : Number.isFinite(remainingMs)
                ? `Giá còn ${formatDurationVi(remainingMs)}`
                : "Hạn giá"}
          </strong>
          {showDetails && <span>· hiệu lực đến {formatOfferExpiry(offer.offerValidTo)}</span>}
        </div>
      )}
      {(showDetails || !hideHeadline) && (
      <div
        className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600"
        data-testid="offer-product-semantics"
        title={offer.productLabel}
      >
        {showDetails ? offerProductSemanticsVi(offer.productType) : offer.productType === "QUICK_QUOTES_SPOT" ? "Spot · giá khóa · đặt ngay trên portal" : "QQ · phụ phí cập nhật khi booking"}
      </div>
      )}
      </div>
      </div>
      {!hideHeadline && (
        <PriceTile
          now={now}
          testId="offer-price-headline"
          label={offer.productLabel}
          rate={{ offer, breakdown, equipmentType }}
          termsVi={offer.productType === "QUICK_QUOTES_SPOT" ? spotTermsVi(breakdown) : QQ_TERMS_VI}
          selected
        />
      )}
      {showDetails && (
        <p className="text-[11px] text-slate-600">
          {summary.hasItemizedOceanFreight && summary.oceanFreightAmount !== undefined ? (
            <>
              Giá tạm tính / {equipmentType}{" "}
              <strong className="font-mono-tabular text-slate-800">
                {formatOceanCurrency(summary.subtotalPerContainer, summary.currency)}
              </strong>
              {" "}· gồm cước biển SEA / container{" "}
              <strong className="font-mono-tabular text-slate-800">
                {formatOceanCurrency(summary.oceanFreightAmount, summary.currency)}
              </strong>
              {summary.subtotalPerContainer > summary.oceanFreightAmount && (
                <>
                  {" "}+ phụ phí {summary.currency}{" "}
                  <strong className="font-mono-tabular text-slate-800">
                    {formatOceanCurrency(summary.subtotalPerContainer - summary.oceanFreightAmount, summary.currency)}
                  </strong>
                </>
              )}
            </>
          ) : (
            "Cước biển SEA chưa được tách riêng"
          )}
        </p>
      )}
      {children}

      {showDetails && summary.includedInLumpSum.length > 0 && (
        <div className="text-[11px] text-slate-600">
          <strong>Đã gộp vào cước (không cộng lại):</strong>{" "}
          {summary.includedInLumpSum.map((c) => c.code).join(", ")}
        </div>
      )}

      {showDetails && summary.additionalGroups.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-slate-600">
            Các khoản ngoài phần {summary.currency}/container nêu trên:
          </div>
          <div className="flex flex-wrap gap-1.5">
            {summary.additionalGroups.map((group, idx) => (
              <span
                key={`${group.currency}-${group.basis}-${group.locationProposal || "other"}-${idx}`}
                className="px-2 py-1 rounded-md border border-slate-200 bg-white text-[11px] text-slate-700"
                title={group.charges.map((c) => `${c.code}: ${c.name}`).join("; ")}
              >
                {labelChargeLocation(group.locationProposal)} ·{" "}
                <strong>{formatOceanCurrency(group.amount, group.currency)}</strong>
                {" / "}{labelChargeBasis(group.basis, group.unitOfMeasure)}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
      <p className="text-[11px] text-amber-800">
        Không phải giá all-in{showDetails ? ': chưa gồm phí địa phương khác tiền tệ (VND, SAR…), phí theo B/L và phụ phí cập nhật khi booking.' : ' · chưa gồm phí địa phương (VND, SAR…).'}{showDetails && ' Không tự cộng phí khác tiền tệ, theo B/L, phí chưa định lượng hoặc VAS chưa chọn vào tổng trên.'}
      </p>
      {!detailed && <button type="button" className="text-[11px] text-primary-700 underline underline-offset-2" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}>{expanded?'Ẩn phí và điều kiện':'Phí và điều kiện'}</button>}
      </div>
      {showDetails && summary.nonQuantifiedCharges.length > 0 && (
        <p className="text-[11px] text-amber-800">
          {summary.nonQuantifiedCharges.length} khoản phí chưa đủ số liệu để tính.
        </p>
      )}

      {dgp && (
        <div className="text-[11px] text-slate-700" data-testid="offer-dgp">
          <strong>Phụ phí DG:</strong>{" "}
          {dgp.charge?.amount !== undefined
            ? `${formatOceanCurrency(dgp.charge.amount, dgp.charge.currency)} / ${labelChargeBasis(dgp.charge.basis, dgp.charge.unitOfMeasure)} · `
            : "Hãng chưa tách DGP · "}
          {showDetails ? dgp.labelVi : "mức cuối khi booking"}
        </div>
      )}

      {showDetails && comparison && (
        <div className="text-[11px] text-slate-700" data-testid="offer-previous-delta">
          <strong>So với lần tra trước:</strong>{" "}
          <span
            className={`font-mono-tabular font-semibold ${
              comparison.deltaOceanFreight > 0
                ? "text-rose-700"
                : comparison.deltaOceanFreight < 0
                  ? "text-emerald-700"
                  : "text-slate-700"
            }`}
          >
            {comparison.deltaOceanFreight === 0
              ? "không đổi"
              : `${comparison.deltaOceanFreight > 0 ? "+" : "−"}${formatOceanCurrency(Math.abs(comparison.deltaOceanFreight), comparison.currency)}`}
          </span>{" "}
          SEA (trước: {formatOceanCurrency(comparison.previousOceanFreight, comparison.currency)}
          {isPreviousOfferExpired(comparison, now) && (
            <span data-testid="offer-previous-expired" className="font-semibold text-slate-600">
              {" "}· giá lần trước đã hết hạn
            </span>
          )}
          , tra{" "}
          {formatOfferExpiry(comparison.previousSeenAt)}
          {comparison.previousDeparture
            ? ` · khởi hành ${formatLegTime(comparison.previousDeparture)}`
            : ""}
          )
        </div>
      )}

      {showDetails && reference.length > 0 && (
        <div className="text-[11px] text-slate-500" data-testid="offer-reference-equipment">
          Tham khảo (hãng chào thêm, không phải loại cont đã hỏi):{" "}
          {reference
            .map(([key, bd]) => {
              const sea = summarizeOfferPrice(bd!).oceanFreightAmount;
              return `${key} ${sea !== undefined ? `SEA ${formatOceanCurrency(sea, bd!.currency)}` : "chưa tách SEA"}`;
            })
            .join(" · ")}
        </div>
      )}
      {showDetails && offer.potentialQuotationValidTo && (
        <div className="text-[11px] text-slate-500">
          Thời hạn quotation tiềm năng: {offer.potentialQuotationValidTo}
          {" "}(không thay cho hạn offer).
        </div>
      )}

      {showDetails && breakdown.charges.length > 0 && (
        <details className="rounded-lg border border-slate-200 bg-white">
          <summary className="cursor-pointer px-3 py-2 font-medium text-slate-800">
            Bóc tách các khoản phí ({breakdown.charges.length})
          </summary>
          <div className="divide-y divide-slate-100 border-t border-slate-100">
            {breakdown.charges.map((charge, index) => (
              <div key={`${charge.code}-${index}`} className="flex justify-between gap-3 px-3 py-2">
                <div className="min-w-0">
                  <div className="font-medium text-slate-800">
                    {charge.code} · {charge.name}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {labelChargeLocation(charge.locationProposal)} ·{" "}
                    {labelChargeBasis(charge.basis, charge.unitOfMeasure)}
                    {" · "}{charge.alreadyIncludedInLumpSum
                      ? "Đã gộp (không cộng lại)"
                      : charge.includedInComparableTotal &&
                          charge.currency === summary.currency &&
                          charge.basis === "PER_CONTAINER" &&
                          charge.unitOfMeasure === "CONTAINER"
                        ? "Có trong subtotal theo container"
                        : "Ngoài subtotal"}
                  </div>
                </div>
                <strong className="font-mono-tabular text-right shrink-0 text-slate-800">
                  {charge.amount !== undefined
                    ? formatOceanCurrency(charge.amount, charge.currency)
                    : "Chưa xác định"}
                </strong>
              </div>
            ))}
          </div>
        </details>
      )}

      {showItinerary && Boolean(offer.legs?.length) && (
        <details className="rounded-lg border border-slate-200 bg-white">
          <summary className="cursor-pointer px-3 py-2 font-medium text-slate-800">
            Hành trình trong Prices Offer ({offer.legs?.length} chặng · không phải lịch Schedules đã xác minh)
          </summary>
          <div className="space-y-2 px-3 py-2 border-t border-slate-100">
            {offer.legs?.map((leg, index) => (
              <div key={index} className="text-[11px] text-slate-700">
                <strong>Chặng {index + 1}:</strong> {leg.departureLocationName || leg.departureLocode}
                {" → "}{leg.arrivalLocationName || leg.arrivalLocode}
                {" · "}{vesselDisplayName(leg.vesselName, leg.vesselImoNumber) || "Chưa có tên tàu"}
                {leg.scheduleVoyageNumber ? ` / ${leg.scheduleVoyageNumber}` : ""}
                <div className="text-slate-500">
                  {formatLegTime(leg.departureDateTime)} → {formatLegTime(leg.arrivalDateTime)}
                </div>
              </div>
            ))}
            {offer.cutOffDateTime && (
              <div className="text-[11px]">
                Cut-off: {formatLegTime(offer.cutOffDateTime)}
              </div>
            )}
            {offer.documentationClosureDateTime && (
              <div className="text-[11px]">
                Closing chứng từ: {formatLegTime(offer.documentationClosureDateTime)}
              </div>
            )}
          </div>
        </details>
      )}
    </div>
  );
}

/**
 * The carrier's per-routing answer for routings it did not price — muted, one
 * summary line, details collapsed. Never a failure: QQ prices are unaffected,
 * and a Spot-only search with zero prices is still an informative result.
 */
export function OfferAvailabilityNotice({
  availability,
  equipmentType,
  hasUsableOffers,
}: {
  availability?: OfferDepartureAvailability[];
  equipmentType: ContainerEquipmentType;
  hasUsableOffers: boolean;
}) {
  const { rows, hasUnavailable, offeredCount } = groupOfferAvailability(availability);
  if (!hasUnavailable) return null;
  const spot = summarizeSpotAvailability(availability);
  const qqRefused = (availability || []).filter((a) => a.productType === "QUICK_QUOTES" && !a.offered).length;
  return (
    <div data-testid="offer-availability-notice">
      <Notice
        tone="neutral"
        title={hasUsableOffers ? "Một số chuyến / loại cont không được chào giá" : `Hãng không chào giá ${equipmentType} cho yêu cầu này`}
      >
        {spot?.summaryVi && (
          <p className="font-semibold text-slate-700" data-testid="spot-summary">
            {spot.summaryVi}
          </p>
        )}
        <p>
          {hasUsableOffers
            ? `Giá vẫn dùng được: ${offeredCount} phương án${qqRefused ? `; ${qqRefused} chuyến Quick Quotes không có giá` : ""}. Thông tin tham khảo — không phải lỗi tra cứu.`
            : "Hãng đã trả lời từng chuyến nhưng không có giá dùng được. Thông tin tham khảo — không phải lỗi tra cứu."}
          {spot?.capacityHintVi ? ` ${spot.capacityHintVi}` : ""}
        </p>
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] font-medium text-slate-600">
            Chi tiết theo chuyến ({rows.length})
          </summary>
          <ul className="mt-1 space-y-1">
            {rows.map((row) => (
              <li key={row.routingKey} data-testid="offer-availability-row" className="leading-snug">
                <span className="font-mono-tabular font-semibold">
                  {row.departureDateTime ? formatLegTime(row.departureDateTime) : "Chưa rõ ngày"}
                </span>
                {row.routingVi ? ` · ${row.routingVi}` : ""}
                <span className="ml-1 inline-flex flex-wrap gap-1 align-middle">
                  {[row.quickQuotes, row.spot]
                    .filter((e): e is OfferDepartureAvailability => Boolean(e))
                    .map((e) => (
                      <span
                        key={e.productType}
                        data-testid={`availability-${e.productType}`}
                        title={[e.reasonCode && `mã hãng: ${e.reasonCode}`, e.reasonVi].filter(Boolean).join(" · ")}
                        className={`rounded-full border px-1.5 text-[11px] ${e.offered ? "border-emerald-200 text-emerald-800" : "border-slate-200 text-slate-600"}`}
                      >
                        {availabilityChipVi(e)}
                      </span>
                    ))}
                </span>
                {[row.quickQuotes, row.spot]
                  .filter((e) => e && !e.offered && e.reasonVi)
                  .map((e) => (
                    <div key={`${e!.productType}-why`} className="text-[11px] text-slate-500">
                      {e!.reasonVi}
                    </div>
                  ))}
              </li>
            ))}
          </ul>
        </details>
      </Notice>
    </div>
  );
}
