/**
 * Pure evaluators for option watches: price movements, deadlines and itinerary identity.
 * They never call a carrier and never infer anything from a failed or incomplete answer.
 * The worker (backend/watchEngine.ts) feeds them observations and stores the state they return.
 */
import type { DemoFreightRateOffer, ScheduleOption } from "./types.ts";
import { summarizeOfferPrice } from "./offerPricePresentation.ts";
import { buildDeadlineTimeline } from "./shipmentInsights.ts";
import { parseUtcOffsetMinutes, wallClockMs } from "./scheduleMonitoring.ts";
import type { WatchConstraints, PriceAlertMode } from "./watchSettings.ts";

export type WatchFacet = "schedule" | "price" | "deadlines";
export type WatchEventType =
  | "PRICE_AVAILABLE"
  | "PRICE_INCREASED"
  | "PRICE_DECREASED"
  | "PRICE_UNAVAILABLE"
  | "PRICE_STRUCTURE_CHANGED"
  | "PRICE_COMPONENTS_CHANGED"
  | "PRICE_BETTER_ALTERNATIVE"
  | "PRICE_OFFER_EXPIRED"
  | "CUTOFF_CHANGED"
  | "CUTOFF_APPROACHING"
  | "VESSEL_VOYAGE_CHANGED";

export interface WatchEvent {
  type: WatchEventType;
  facet: WatchFacet;
  severity: "info" | "warning" | "critical";
  titleVi: string;
  bodyVi: string;
  /** Stable text for this exact occurrence; the monitor id is added where it is stored. */
  dedupeKey: string;
  data: Record<string, unknown>;
}

const money = (n: number, currency: string) =>
  new Intl.NumberFormat('vi-VN',{maximumFractionDigits:6}).format(n).concat(` ${currency}`);

// ---------------------------------------------------------------------------------------------
// Price
// ---------------------------------------------------------------------------------------------

export interface PriceSnapshot {
  currency: string;
  /** Itemized ocean freight per container, same currency. */
  sea?: number;
  /** The adapter's quantified single-currency per-container subtotal. Never described as all-in. */
  subtotal: number;
  /** Quantified charge lines `code|basis|currency` → amount: the structure that makes two prices comparable. */
  charges: Record<string, number>;
  /** The offer's own short usability window (hours), not a quotation validity. */
  offerValidTo?: string;
  sourceMode: "MOCK" | "LIVE";
  routingKey?: string;
  /** The actual offer this snapshot came from (an expiry belongs to this offer, not just a timestamp). */
  offerId?: string;
  observedAt: string;
}

export function snapshotOffer(
  offer: DemoFreightRateOffer,
  equipmentType: string,
  observedAt: string,
  routingKey?: string,
): PriceSnapshot | null {
  const breakdown = (offer.equipmentRates as Record<string, any> | undefined)?.[equipmentType];
  if (!breakdown) return null;
  const summary = summarizeOfferPrice(breakdown);
  const usable = summary.oceanFreightAmount !== undefined || summary.subtotalPerContainer > 0;
  if (!usable || summary.currency === "UNKNOWN") return null;
  const charges: Record<string, number> = {};
  for (const c of breakdown.charges || [])
    if (typeof c.amount === "number" && Number.isFinite(c.amount) && c.chargeable !== false && !c.alreadyIncludedInLumpSum)
      charges[`${c.code}|${c.basis}|${c.currency}`] = c.amount;
  return {
    currency: summary.currency,
    ...(summary.oceanFreightAmount !== undefined ? { sea: summary.oceanFreightAmount } : {}),
    subtotal: summary.subtotalPerContainer,
    charges,
    ...(offer.offerValidTo ? { offerValidTo: offer.offerValidTo } : {}),
    sourceMode: offer.sourceMode === "LIVE" ? "LIVE" : "MOCK",
    ...(routingKey ? { routingKey } : {}),
    ...(offer.id ? { offerId: offer.id } : {}),
    observedAt,
  };
}

const sameStructure = (a: PriceSnapshot, b: PriceSnapshot) => {
  const ka = Object.keys(a.charges).sort().join(",");
  const kb = Object.keys(b.charges).sort().join(",");
  return ka === kb;
};
/** Two prices are comparable only in the same currency, source mode and charge structure. */
export function comparablePrices(a: PriceSnapshot, b: PriceSnapshot): boolean {
  return a.currency === b.currency && a.sourceMode === b.sourceMode && sameStructure(a, b);
}
const metric = (s: PriceSnapshot) => (s.subtotal > 0 ? s.subtotal : s.sea ?? 0);
/** Ignore arithmetic noise without rounding genuine carrier amounts to whole cents. */
const amountChanged = (a: number, b: number) => Math.abs(a - b) > Math.max(1e-6, Number.EPSILON * Math.max(Math.abs(a), Math.abs(b)) * 8);

export interface PriceState {
  status: "UNKNOWN" | "AVAILABLE" | "NO_PRICE" | "UNAVAILABLE";
  /** The price last reported (or the baseline price): thresholds are measured against it. */
  reference?: PriceSnapshot;
  /** Consecutive complete answers in which the watched routing was absent/not offered. */
  misses: number;
  reason?: string;
  lastObservedAt?: string;
  /**
   * The LIVE offer the carrier most recently priced for the watched routing (id + validity window). It
   * moves with every complete answer, also inside the price threshold, so it is what expires: not the
   * (older) reference price. null = known to be none (the routing is no longer priced).
   */
  offer?: PriceOffer | null;
  /** The offer (id + window) already reported as expired-unrefreshed: once per offer. */
  expiredNoticeFor?: string;
  /** The alternative last suggested; cleared when none qualifies so a later one is news again. */
  alternativeKey?: string;
}
export interface PriceOffer {
  offerId?: string;
  routingKey?: string;
  offerValidTo: string;
}
/** The usability window of a LIVE price (MOCK windows are historical and never reported). */
export function offerOfSnapshot(snap?: PriceSnapshot | null): PriceOffer | null {
  if (!snap || snap.sourceMode !== "LIVE" || !snap.offerValidTo || !Number.isFinite(Date.parse(snap.offerValidTo))) return null;
  return {
    ...(snap.offerId ? { offerId: snap.offerId } : {}),
    ...(snap.routingKey ? { routingKey: snap.routingKey } : {}),
    offerValidTo: snap.offerValidTo,
  };
}
export const INITIAL_PRICE_STATE: PriceState = { status: "UNKNOWN", misses: 0 };

export interface PriceBaseline {
  state: "AVAILABLE" | "NO_PRICE";
  snapshot?: PriceSnapshot;
  reason?: string;
}
export function priceStateFromBaseline(b?: PriceBaseline | null): PriceState {
  if (!b) return { ...INITIAL_PRICE_STATE };
  return b.state === "AVAILABLE" && b.snapshot
    ? { status: "AVAILABLE", reference: b.snapshot, misses: 0, offer: offerOfSnapshot(b.snapshot) }
    : { status: "NO_PRICE", misses: 0, ...(b.reason ? { reason: b.reason } : {}) };
}

export interface PriceObservation {
  /** False for any failed, throttled or partial answer: nothing may be concluded from it. */
  complete: boolean;
  /** The watched routing's price in this answer; null when the (complete) answer does not price it. */
  snapshot: PriceSnapshot | null;
  /** Carrier reason when the routing is present but not priced (capacity, restrictions, not offered). */
  reason?: string;
}

/** Consecutive complete misses before an available price is reported as gone. */
export const MISSES_BEFORE_UNAVAILABLE = 2;

export function evaluatePrice(
  state: PriceState,
  observation: PriceObservation,
  options: { thresholdPct: number; observedAt: string; mode?: PriceAlertMode },
): { state: PriceState; events: WatchEvent[] } {
  if (!observation.complete) return { state, events: [] };
  const next: PriceState = { ...state, lastObservedAt: options.observedAt };
  const events: WatchEvent[] = [];
  const snap = observation.snapshot;

  if (snap) {
    next.misses = 0;
    delete next.reason;
    // The offer the carrier prices NOW, whether or not the price moved enough to be reported.
    next.offer = offerOfSnapshot(snap);
    if (state.status === "NO_PRICE" || state.status === "UNAVAILABLE" || state.status === "UNKNOWN") {
      const again = state.status === "UNAVAILABLE";
      next.status = "AVAILABLE";
      next.reference = snap;
      // First sight with no baseline is not news; a price appearing after "no price"/"unavailable" is.
      if (state.status !== "UNKNOWN")
        events.push({
          type: "PRICE_AVAILABLE",
          facet: "price",
          severity: "info",
          titleVi: again ? "Giá có lại" : "Đã có giá",
          bodyVi: `${again ? "Hãng chào giá lại" : "Hãng đã chào giá"}: ${money(metric(snap), snap.currency)}/container (chỉ mang tính tham khảo, chưa phải báo giá).`,
          dedupeKey: `PRICE_AVAILABLE:${snap.currency}:${metric(snap)}@${options.observedAt}`,
          data: { to: snap },
        });
      return { state: next, events };
    }
    // AVAILABLE → AVAILABLE: move against the last reported price, like for like only.
    const ref = state.reference;
    next.status = "AVAILABLE";
    if (!ref) {
      next.reference = snap;
      return { state: next, events };
    }
    if (!comparablePrices(ref, snap)) {
      next.reference = snap;
      if (options.mode !== 'STATUS_ONLY') events.push({
        type: "PRICE_STRUCTURE_CHANGED",
        facet: "price",
        severity: "info",
        titleVi: "Cấu trúc giá thay đổi",
        bodyVi:
          ref.currency !== snap.currency
            ? `Hãng đổi tiền tệ báo giá (${ref.currency} → ${snap.currency}); không so sánh mức tăng/giảm.`
            : "Các khoản phí hãng báo đã thay đổi nên không so sánh trực tiếp với giá trước.",
        dedupeKey: `PRICE_STRUCTURE_CHANGED:${snap.currency}:${metric(snap)}@${options.observedAt}`,
        data: { from: ref, to: snap },
      });
      return { state: next, events };
    }
    const before = metric(ref);
    const now = metric(snap);
    if (options.mode === 'STATUS_ONLY') return { state: next, events };
    if ((before > 0 || options.mode === 'ALL_CHANGES') && amountChanged(now, before)) {
      const pct = before > 0 ? ((now - before) / before) * 100 : null;
      if (options.mode === 'ALL_CHANGES' || (pct !== null && Math.abs(pct) + 1e-9 >= options.thresholdPct)) {
        const up = now > before;
        next.reference = snap;
        events.push({
          type: up ? "PRICE_INCREASED" : "PRICE_DECREASED",
          facet: "price",
          severity: up ? "warning" : "info",
          titleVi: up ? "Giá tăng" : "Giá giảm",
          bodyVi: `${money(before, ref.currency)} → ${money(now, snap.currency)}/container (${pct === null ? 'mức trước bằng 0' : Math.abs(pct)<0.1 ? `${up ? 'tăng' : 'giảm'} dưới 0,1%` : `${up ? '+' : ''}${Math.round(pct * 10) / 10}%`}), so với lần báo trước. Chỉ mang tính tham khảo.`,
          dedupeKey: `${up ? "PRICE_INCREASED" : "PRICE_DECREASED"}:${snap.currency}:${before}→${now}@${options.observedAt}`,
          data: { from: ref, to: snap, pct },
        });
      }
    } else if (options.mode === 'ALL_CHANGES' && (amountChanged(ref.sea ?? 0, snap.sea ?? 0)
      || Object.keys(ref.charges).some(key => amountChanged(ref.charges[key], snap.charges[key])))) {
      next.reference = snap;
      events.push({ type: 'PRICE_COMPONENTS_CHANGED', facet: 'price', severity: 'info', titleVi: 'Chi tiết giá thay đổi',
        bodyVi: `Số tiền từng khoản phí thay đổi; tổng định lượng vẫn là ${money(now, snap.currency)}/container. Chỉ mang tính tham khảo.`,
        dedupeKey: `PRICE_COMPONENTS_CHANGED:${snap.currency}@${options.observedAt}`, data: { from: ref, to: snap } });
    }
    return { state: next, events };
  }

  // The complete answer does not price the watched routing: there is no offer left to expire.
  next.misses = state.misses + 1;
  next.offer = null;
  if (observation.reason) next.reason = observation.reason;
  if (state.status === "AVAILABLE" && next.misses >= MISSES_BEFORE_UNAVAILABLE) {
    next.status = "UNAVAILABLE";
    events.push({
      type: "PRICE_UNAVAILABLE",
      facet: "price",
      severity: "warning",
      titleVi: "Không còn giá",
      bodyVi: `Hãng không còn chào giá cho phương án này${observation.reason ? ` (${observation.reason})` : ""} sau ${next.misses} lần kiểm tra liên tiếp.`,
      dedupeKey: `PRICE_UNAVAILABLE:${state.reference?.currency ?? ""}:${state.reference ? metric(state.reference) : 0}@${options.observedAt}`,
      data: { from: state.reference ?? null, reason: observation.reason ?? null },
    });
  } else if (state.status === "UNKNOWN") next.status = "NO_PRICE";
  return { state: next, events };
}

/**
 * A LIVE offer whose short window has passed without a successful refresh is not a current price; say
 * so once per actual offer (id + window). Pure clock: it needs no carrier answer, so it also runs when
 * a refresh failed, was partial or was refused. It is not a price loss and changes no price status.
 */
export function evaluateOfferFreshness(state: PriceState, now: number): { state: PriceState; events: WatchEvent[] } {
  // States written before the offer was tracked fall back to the reference price's own window.
  const offer = state.offer !== undefined ? state.offer : state.status === "AVAILABLE" ? offerOfSnapshot(state.reference) : null;
  if (!offer) return { state, events: [] };
  const until = Date.parse(offer.offerValidTo);
  // The actual offer: its id when the carrier gave one, else its routing; the window alone is not an identity.
  const offerKey = `${offer.offerId ?? offer.routingKey ?? "?"}|${offer.offerValidTo}`;
  if (!Number.isFinite(until) || until > now || state.expiredNoticeFor === offerKey) return { state, events: [] };
  return {
    state: { ...state, expiredNoticeFor: offerKey },
    events: [
      {
        type: "PRICE_OFFER_EXPIRED",
        facet: "price",
        severity: "info",
        titleVi: "Giá đã hết hiệu lực",
        bodyVi: "Giá hãng chào đã quá thời hạn dùng của chính nó và chưa được làm mới. Hãy kiểm tra lại giá trước khi dùng.",
        dedupeKey: `PRICE_OFFER_EXPIRED:${offerKey}`,
        data: { offerValidTo: offer.offerValidTo, offerId: offer.offerId ?? null },
      },
    ],
  };
}

export interface Alternative {
  label: string;
  etd?: string;
  eta?: string;
  /** Vessel legs − 1, when the offer lists its legs. */
  transshipments?: number;
  snapshot: PriceSnapshot;
}

/** Whether another option satisfies the conditions the user chose: OK / VIOLATES / UNKNOWN (data missing) / NONE (no conditions known). */
export function checkConstraints(alt: Alternative, c?: WatchConstraints | null): "OK" | "VIOLATES" | "UNKNOWN" | "NONE" {
  if (!c || !Object.keys(c).length) return "NONE";
  const day = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : undefined);
  const etd = day(alt.etd);
  const eta = day(alt.eta);
  let unknown = false;
  if (c.etdFrom || c.etdTo) {
    if (!etd) unknown = true;
    else if ((c.etdFrom && etd < c.etdFrom) || (c.etdTo && etd > c.etdTo)) return "VIOLATES";
  }
  if (c.latestEta) {
    if (!eta) unknown = true;
    else if (eta > c.latestEta) return "VIOLATES";
  }
  if (c.maxTransshipments !== undefined) {
    if (alt.transshipments === undefined) unknown = true;
    else if (alt.transshipments > c.maxTransshipments) return "VIOLATES";
  }
  return unknown ? "UNKNOWN" : "OK";
}

/**
 * The cheapest comparable alternative from the SAME answer, cheaper by at least the threshold.
 * With the user's Planner conditions known, an option that breaks them is never offered, and one that
 * passes is "phù hợp điều kiện đã chọn". With no (or unverifiable) conditions it is only a SUGGESTION
 * that has not been checked against what the user needs. Never presented as an equivalent service.
 */
export function findBetterAlternative(
  watched: PriceSnapshot,
  alternatives: Alternative[],
  options: { thresholdPct: number; constraints?: WatchConstraints | null; observedAt: string },
): WatchEvent | null {
  const base = metric(watched);
  if (base <= 0) return null;
  let best: { alt: Alternative; pct: number; check: ReturnType<typeof checkConstraints> } | null = null;
  for (const alt of alternatives) {
    if (!comparablePrices(watched, alt.snapshot)) continue;
    const pct = ((base - metric(alt.snapshot)) / base) * 100;
    if (pct <= 0 || !amountChanged(base, metric(alt.snapshot)) || pct + 1e-9 < options.thresholdPct) continue;
    const check = checkConstraints(alt, options.constraints);
    if (check === "VIOLATES") continue;
    if (!best || pct > best.pct) best = { alt, pct, check };
  }
  if (!best) return null;
  const m = metric(best.alt.snapshot);
  const verified = best.check === "OK";
  return {
    type: "PRICE_BETTER_ALTERNATIVE",
    facet: "price",
    severity: "info",
    titleVi: verified ? "Có phương án rẻ hơn phù hợp điều kiện đã chọn" : "Gợi ý phương án rẻ hơn",
    bodyVi: `${best.alt.label}: ${money(m, best.alt.snapshot.currency)}/container, rẻ hơn ${Math.round(best.pct * 10) / 10}% (cùng yêu cầu giá và cấu trúc phí). ${
      verified
        ? "Đã đối chiếu với ngày đi, hạn đến và số lần chuyển tải bạn chọn trong Planner; vẫn cần so sánh dịch vụ và thời gian vận chuyển trước khi chọn."
        : "Chưa đối chiếu với điều kiện của bạn (ngày đi, hạn đến, chuyển tải) — chỉ là gợi ý, chưa phải phương án tương đương."
    }`,
    dedupeKey: `PRICE_BETTER_ALTERNATIVE:${best.alt.label}:${m}@${options.observedAt}`,
    data: { alternative: best.alt, pct: best.pct, verified, constraintCheck: best.check },
  };
}

/** Suggest an alternative only when it differs from the one last suggested; clearing re-arms it. */
export function trackAlternative(state: PriceState, event: WatchEvent | null): { state: PriceState; event: WatchEvent | null } {
  if (!event) return state.alternativeKey === undefined ? { state, event: null } : { state: { ...state, alternativeKey: undefined }, event: null };
  const key = `${(event.data as any).alternative?.label}|${(event.data as any).alternative?.snapshot?.subtotal}`;
  if (state.alternativeKey === key) return { state, event: null };
  return { state: { ...state, alternativeKey: key }, event };
}

// ---------------------------------------------------------------------------------------------
// Deadlines
// ---------------------------------------------------------------------------------------------

export interface DeadlineSnap {
  key: string;
  labelVi: string;
  at: string;
  timezone?: string;
  /** Epoch ms from the stated offset; null when the source gave no usable offset (never guessed). */
  instant: number | null;
}

export function snapshotDeadlines(schedule: ScheduleOption, offer?: DemoFreightRateOffer): DeadlineSnap[] {
  return buildDeadlineTimeline(schedule, offer, 0)
    .filter((d) => d.kind === "CUTOFF")
    .map((d) => {
      const offset = parseUtcOffsetMinutes(d.timezone);
      const explicit = /([zZ]|[+-]\d{2}:?\d{2})$/.test(d.at);
      const instant = explicit
        ? Date.parse(d.at.replace(" ", "T"))
        : offset !== undefined
          ? wallClockMs(d.at, offset)
          : NaN;
      return {
        key: d.key,
        labelVi: d.labelVi,
        at: d.at,
        ...(d.timezone ? { timezone: d.timezone } : {}),
        instant: Number.isFinite(instant) ? instant : null,
      };
    });
}

const when = (s: DeadlineSnap) => `${s.at}${s.timezone ? ` (${s.timezone})` : ""}`;
/** A published cut-off that moved (both instants known). New/removed rows are not reported. */
export function diffDeadlines(previous: DeadlineSnap[], current: DeadlineSnap[], observedAt: string): WatchEvent[] {
  const events: WatchEvent[] = [];
  for (const cur of current) {
    const prev = previous.find((p) => p.key === cur.key);
    if (!prev || prev.instant === null || cur.instant === null || prev.instant === cur.instant) continue;
    const hours = Math.round(((cur.instant - prev.instant) / 3_600_000) * 10) / 10;
    events.push({
      type: "CUTOFF_CHANGED",
      facet: "deadlines",
      severity: "warning",
      titleVi: `${cur.labelVi}: đổi hạn`,
      bodyVi: `${cur.labelVi} đổi từ ${when(prev)} sang ${when(cur)} (${hours > 0 ? "+" : ""}${hours} giờ).`,
      dedupeKey: `CUTOFF_CHANGED:${cur.key}:${prev.instant}→${cur.instant}@${observedAt}`,
      data: { key: cur.key, from: prev.at, to: cur.at, shiftHours: hours },
    });
  }
  return events;
}

/**
 * Reminder for the nearest configured offset not yet passed: with offsets [24, 4] a cut-off 3 hours
 * away reports the 4-hour reminder. Deadlines without a stated offset are skipped, never guessed.
 */
export function approachingDeadlines(current: DeadlineSnap[], now: number, offsetsHours: number[]): WatchEvent[] {
  const offsets = [...offsetsHours].sort((a, b) => a - b);
  const events: WatchEvent[] = [];
  for (const d of current) {
    if (d.instant === null || d.instant <= now) continue;
    const hoursLeft = (d.instant - now) / 3_600_000;
    const offset = offsets.find((o) => hoursLeft <= o);
    if (offset === undefined) continue;
    const left = hoursLeft >= 1 ? `${Math.floor(hoursLeft)} giờ` : `${Math.max(1, Math.round(hoursLeft * 60))} phút`;
    events.push({
      type: "CUTOFF_APPROACHING",
      facet: "deadlines",
      severity: offset <= 4 ? "warning" : "info",
      titleVi: `${d.labelVi}: còn ${left}`,
      bodyVi: `${d.labelVi} vào ${when(d)} (nhắc trước ${offset} giờ theo hạn hãng công bố).`,
      dedupeKey: `CUTOFF_APPROACHING:${d.key}:${d.instant}:${offset}`,
      data: { key: d.key, at: d.at, offsetHours: offset },
    });
  }
  return events;
}

// ---------------------------------------------------------------------------------------------
// Itinerary identity
// ---------------------------------------------------------------------------------------------

const norm = (v?: string) => (v || "").trim().toLowerCase();
/**
 * The sailing now operated by another vessel/voyage than the one that was watched. Reported once per
 * change: `reported` remembers what was last reported (null = baseline); returning to the baseline
 * clears it so a later change is news again.
 */
export function evaluateItinerary(
  baseline: { vesselName?: string; voyage?: string },
  current: { vesselName?: string; voyageNumber?: string },
  reported: string | null | undefined,
  observedAt: string,
  /** What the carrier evidence established about the SAME sailing (see sailingIdentity); names alone are the MOCK catalog's fallback. */
  identity?: { vesselChanged: boolean; voyageChanged: boolean },
): { event: WatchEvent | null; reported: string | null } {
  const vesselChanged = identity
    ? identity.vesselChanged
    : norm(baseline.vesselName) && norm(current.vesselName) && norm(baseline.vesselName) !== norm(current.vesselName);
  const voyageChanged = identity
    ? identity.voyageChanged
    : norm(baseline.voyage) && norm(current.voyageNumber) && norm(baseline.voyage) !== norm(current.voyageNumber);
  if (!vesselChanged && !voyageChanged) return { event: null, reported: null };
  const from = `${baseline.vesselName || "?"} ${baseline.voyage || ""}`.trim();
  const to = `${current.vesselName || "?"} ${current.voyageNumber || ""}`.trim();
  if (reported && reported === norm(to)) return { event: null, reported };
  return {
    reported: norm(to),
    event: {
      type: "VESSEL_VOYAGE_CHANGED",
      facet: "schedule",
      severity: "warning",
      titleVi: "Đổi tàu/chuyến",
      bodyVi: `Phương án theo dõi nay do ${to} khai thác (trước đây ${from}).`,
      dedupeKey: `VESSEL_VOYAGE_CHANGED:${norm(to)}@${observedAt}`,
      data: { from, to },
    },
  };
}
