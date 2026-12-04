import React from "react";
import { ArrowRight, Sparkles } from "lucide-react";
import type { MatchedScheduleRate, QuoteOfferSelection, ScheduleOption } from "@shared/types";
import type { PreviousOfferComparison, RoutingProductPrices } from "@shared/offerPricePresentation";
import { vesselDisplayName } from "@shared/sourceMatching";
import type { OPTION_SOURCE_VI } from "@shared/shipmentOptions";
import { formatOptionTime } from "@shared/intelligence";
import {
  formatTransitDays,
  formatTransshipment,
  getOfferRiskFlags,
  transshipmentCountOf,
} from "@shared/shipmentInsights";
import { OfferPriceOverview } from "./OfferPriceOverview";
import { Button, FlagList, Pill, ProductPricePair } from "./ui";

type OptionSource = (typeof OPTION_SOURCE_VI)[keyof typeof OPTION_SOURCE_VI];

export interface ShipmentOptionCardProps {
  schedule: ScheduleOption;
  /** The price a customer quotation would use (valid product first); null when the option has no price. */
  matchedRate: MatchedScheduleRate | null;
  productPrices: RoutingProductPrices;
  now: number;
  carrierMeta: { label: string; badgeClass: string };
  optionSource: OptionSource;
  /** One meaningful label at most: late, best price, earliest ETA, shortest transit. */
  recommendation: { text: string; tone: "danger" | "price" | "info" } | null;
  isOverdue: boolean;
  isCompared: boolean;
  isHighlightedByAI: boolean;
  /** An expired price is shown as history and loses its quotation action. */
  rateExpired: boolean;
  onSelectOffer?: (selection: QuoteOfferSelection) => void;
  hideSpotChips: boolean;
  /** The carrier refused to price this option (reasons per product appear below). */
  carrierRefused: boolean;
  comparison?: PreviousOfferComparison;
  /** Compare / save / watch controls, supplied by the screen that owns that state. */
  utilityActions: React.ReactNode;
  /** The customer-quotation action (primary CTA). */
  quoteAction: React.ReactNode;
  onOpenDetail: (tab: "SCHEDULE" | "PRICE") => void;
  cardRef?: (el: HTMLDivElement | null) => void;
}

const RECOMMENDATION_TONE = { danger: "text-red-600", price: "text-primary-700", info: "text-teal-700" } as const;

/** "05/12/2026 · 22:30" → date (headline) and time (secondary). */
const splitDateTime = (text: string) => {
  const [date, time] = text.split(" · ");
  return { date: date || text, time: time || "" };
};

function Endpoint({
  label,
  port,
  text,
  zone,
  align,
  late = false,
  title,
}: {
  label: string;
  port: string;
  text: string;
  zone: string;
  align: "start" | "end";
  late?: boolean;
  title?: string;
}) {
  const { date, time } = splitDateTime(text);
  return (
    <div className={`min-w-0 ${align === "end" ? "text-right" : "text-left"}`}>
      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">{label}</div>
      <div title={port} className="mb-1 line-clamp-2 break-words text-sm font-bold leading-tight text-ink-900">{port}</div>
      <div className={`font-mono-tabular text-[13px] font-bold leading-tight @min-[420px]:text-base ${late ? "text-red-700" : "text-ink-900"}`} title={title}>
        {date}
      </div>
      <div className="text-xs text-slate-500">
        {time && <span className="font-mono-tabular">{time}</span>}
        {zone && <span className="ml-1 text-[10px] text-slate-600">{zone}</span>}
      </div>
    </div>
  );
}

/**
 * The shipment option / result card, shared by every Planner list: header, schedule (left ~55%) next to the buying
 * price (right ~45%), and one action row. It reflows by its own width, so the open AI sidebar is handled too.
 * Presentation only: prices, eligibility and handlers all come from the caller.
 */
export function ShipmentOptionCard({
  schedule,
  matchedRate,
  productPrices,
  now,
  carrierMeta,
  optionSource,
  recommendation,
  isOverdue,
  isCompared,
  isHighlightedByAI,
  rateExpired,
  onSelectOffer,
  hideSpotChips,
  carrierRefused,
  comparison,
  utilityActions,
  quoteAction,
  onOpenDetail,
  cardRef,
}: ShipmentOptionCardProps) {
  const pricesDerived = schedule.routeSource === "PRICES";
  const etd = formatOptionTime(schedule.etd, schedule.etdTimezone, pricesDerived);
  const eta = formatOptionTime(schedule.eta, schedule.etaTimezone, pricesDerived);
  const vesselLegs = schedule.legs.filter((l) => !l.modeOfTransport || l.modeOfTransport === "VESSEL");
  const transshipments = transshipmentCountOf(schedule);
  const stops = Math.min(transshipments ?? 0, 4);
  const bothPriced = Boolean(productPrices.qq.price && productPrices.qqs.price);

  return (
    <div
      ref={cardRef}
      data-option-id={schedule.id}
      data-testid="option-card"
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest("button,input,a,summary,label,select,textarea")) onOpenDetail("SCHEDULE");
      }}
      className={`gfl-shipment-option min-w-0 cursor-pointer rounded-2xl border bg-white transition-colors ${
        isHighlightedByAI
          ? "border-primary-600 bg-primary-50/20 ring-2 ring-primary-500/25"
          : isCompared
            ? "border-primary-400 bg-slate-50/40"
            : "border-slate-200 hover:border-slate-300"
      }`}
    >
      {/* Header: who sails it and how sure we are */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-4 pb-2 pt-3.5 text-xs">
        <span className={`whitespace-nowrap rounded border px-2 py-0.5 text-[11px] font-semibold ${carrierMeta.badgeClass}`}>
          {carrierMeta.label}
        </span>
        <Button
          type="button"
          variant="plain"
          onClick={() => onOpenDetail("SCHEDULE")}
          className="!min-h-8 !p-0 text-left font-display !text-sm !font-bold text-ink-900 [overflow-wrap:anywhere] hover:underline sm:!text-base"
        >
          {vesselDisplayName(schedule.vesselName || schedule.motherVessel) || "chưa chỉ định tàu"}
        </Button>
        <span className="font-mono-tabular text-slate-600">{schedule.voyageNumber || schedule.motherVoyage}</span>
        {recommendation && (
          <span className={`font-semibold ${RECOMMENDATION_TONE[recommendation.tone]}`}>· {recommendation.text}</span>
        )}
        {isHighlightedByAI && (
          <span className="inline-flex items-center gap-1 font-semibold text-primary-700">
            <Sparkles className="h-3 w-3" aria-hidden="true" />
            Gợi ý từ Trợ lý
          </span>
        )}
        <span className="ml-auto" data-testid="option-source" title={optionSource.meaning}>
          <Pill tone={optionSource.tone}>{optionSource.label}</Pill>
        </span>
      </div>

      {/* Body: schedule (55%) | buying price (45%) */}
      <div className="gfl-shipment-body">
        <div className="gfl-shipment-schedule">
          <div className="gfl-route-timeline">
            <Endpoint
              label={`ETD · ${schedule.pol.unlocode}`}
              port={schedule.pol.name}
              text={etd.text}
              zone={etd.zone}
              align="start"
              title={pricesDerived ? `UTC ${schedule.etd} (Prices)` : undefined}
            />
            <div className="space-y-1.5 self-center text-center" aria-label="Thời gian và chuyển tải">
              <div className="text-sm font-bold text-ink-900">{formatTransitDays(schedule.transitDays)}</div>
              <div className="flex items-center px-0.5" aria-hidden="true">
                <span className="gfl-route-node" data-node="origin" />
                {Array.from({ length: stops + 1 }).map((_, i) => (
                  <React.Fragment key={i}>
                    <span className="gfl-route-line" />
                    <span className="gfl-route-node" data-node={i < stops ? "transfer" : "destination"} />
                  </React.Fragment>
                ))}
              </div>
              <div className="text-[11px] font-medium leading-tight text-slate-600">{formatTransshipment(schedule)}</div>
            </div>
            <Endpoint
              label={`ETA · ${schedule.pod.unlocode}`}
              port={schedule.pod.name}
              text={eta.text}
              zone={eta.zone}
              align="end"
              late={isOverdue}
              title={pricesDerived ? `UTC ${schedule.eta} (Prices)` : undefined}
            />
          </div>

          {(vesselLegs.length > 1 || pricesDerived) && (
            <details className="pt-1" open={pricesDerived || undefined}>
              <summary className="w-fit cursor-pointer rounded py-1 text-xs font-semibold text-slate-700">Chi tiết các chặng</summary>
              <ol
                className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-slate-600"
                aria-label="Tàu và chuyến từng chặng"
                data-testid="option-legs"
              >
                {vesselLegs.map((leg, i) => (
                  <li key={leg.legSequence} className="inline-flex min-w-0 items-center gap-1.5">
                    {i > 0 && <span className="text-slate-400">→ {leg.polName || leg.polCode} →</span>}
                    <span className="break-words font-medium text-slate-800">{vesselDisplayName(leg.vesselName, leg.imoNumber)}</span>
                    <span className="font-mono-tabular">
                      {leg.voyageNumber || "—"}
                      {leg.carrierServiceCode || leg.carrierServiceName ? ` · ${leg.carrierServiceCode || leg.carrierServiceName}` : ""}
                    </span>
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>

        {/* Buying price */}
        <section aria-label="Giá mua" className="gfl-shipment-price">
          {matchedRate ? (
            <>
              <OfferPriceOverview
                comparison={comparison}
                offer={matchedRate.offer}
                breakdown={matchedRate.breakdown}
                equipmentType={matchedRate.equipmentType}
                hideHeadline={bothPriced}
                lead={
                  <>
                    <h4 className="text-xs font-semibold text-slate-700">Giá mua / {matchedRate.equipmentType}</h4>
                    {matchedRate.offer.sourceMode === "LIVE" ? (
                      <span className="text-[11px] font-medium text-emerald-700">● LIVE</span>
                    ) : (
                      <span className="text-[11px] font-medium text-amber-700">Giá demo</span>
                    )}
                  </>
                }
              >
                <div data-testid="schedule-product-availability" className="empty:hidden">
                  <ProductPricePair
                    now={now}
                    prices={productPrices}
                    compact
                    hideUniformSpotRefusal={hideSpotChips}
                    selected={matchedRate.offer.productType}
                    onSelectOffer={onSelectOffer}
                  />
                </div>
              </OfferPriceOverview>
              <FlagList
                // Validity already leads the price block as its own countdown.
                flags={getOfferRiskFlags(matchedRate.offer, matchedRate.breakdown, now).filter(
                  (flag) => flag.code !== "OFFER_EXPIRING" && flag.code !== "OFFER_EXPIRED",
                )}
              />
            </>
          ) : (
            <>
              <div className="text-xs font-semibold text-slate-500">{optionSource.label}</div>
              <div className="text-[11px] text-slate-400">
                {carrierRefused
                  ? "Lý do theo từng sản phẩm bên dưới"
                  : "Không có báo giá khớp điều kiện"}
              </div>
              <div data-testid="schedule-product-availability" className="empty:hidden">
                <ProductPricePair now={now} prices={productPrices} compact hideUniformSpotRefusal={hideSpotChips} />
              </div>
            </>
          )}
        </section>
      </div>

      {/* Actions: utilities left, decision right */}
      <div
        className="gfl-card-actions"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-1.5">{utilityActions}</div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="secondary" className="gfl-button-sm whitespace-nowrap" onClick={() => onOpenDetail(matchedRate ? "PRICE" : "SCHEDULE")}>
            {matchedRate ? (rateExpired ? "Chi tiết (giá hết hạn)" : "Chi tiết giá") : "Chi tiết"}
          </Button>
          {quoteAction}
        </div>
      </div>
    </div>
  );
}
