import React, { useId, useState } from "react";
import { AlertTriangle, Check, Info } from "lucide-react";
import {
  compactMilestoneKeys,
  formatTrackingTime,
  trackingSourceLabel,
  type ContainerRowView,
  type CutoffView,
  type DestinationEventView,
  type NextMilestoneView,
  type ShipmentSituationView,
  type ShipmentTimelineView,
  type TimelineLegView,
  type TimelineMilestoneView,
  type TrackingAttentionView,
  type TrackingEtaView,
  type TrackingTone,
} from "@shared/trackingPresentation";
import { Button, Disclosure, Pill } from "./ui";

type Classifier = "ACT" | "EST" | "PLN";
const DOT: Record<Classifier, string> = {
  ACT: "bg-emerald-500 border-emerald-500",
  EST: "bg-white border-amber-500",
  PLN: "bg-white border-slate-400",
};
const CLASSIFIER_TEXT: Record<Classifier, string> = {
  ACT: "text-emerald-700",
  EST: "text-amber-800",
  PLN: "text-slate-600",
};
const TONE_TEXT: Record<TrackingTone, string> = {
  neutral: "text-slate-600",
  info: "text-sky-800",
  success: "text-emerald-700",
  warning: "text-amber-800",
  danger: "text-red-700",
};

/** ACT/EST/PLN as dot + words (never colour alone); lighter than a pill. */
export function ClassifierTag({ classifier, label, suffix }: { classifier: Classifier; label: string; suffix?: string }) {
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-semibold ${CLASSIFIER_TEXT[classifier]}`}>
      <span aria-hidden className={`h-2 w-2 rounded-full border-2 ${DOT[classifier]}`} />
      {label}
      {suffix ? ` · ${suffix}` : ""}
    </span>
  );
}

/**
 * ETA with its exact source and delta; a plan-only ETA is never styled as carrier data.
 * `compact` keeps the provenance as a short tag ("PLN · T&T") with the full label as tooltip.
 */
export function TrackingEtaText({
  eta,
  showDelta = true,
  hideLeg = false,
  compact = false,
}: {
  eta: TrackingEtaView | null;
  showDelta?: boolean;
  hideLeg?: boolean;
  compact?: boolean;
}) {
  if (!eta) return <span className="text-slate-500">Chưa có ETA</span>;
  const deltaTone: TrackingTone =
    eta.deltaHours === undefined || Math.round(eta.deltaHours) === 0
      ? "neutral"
      : eta.deltaHours > 0
        ? "danger"
        : "info";
  const sourceClass = eta.fromCarrier ? "text-slate-500" : "text-amber-800";
  if (compact)
    return (
      <span title={eta.sourceLabel}>
        <span className="font-mono-tabular text-slate-800">{formatTrackingTime(eta.at)}</span>{" "}
        <span className={`text-[11px] ${sourceClass}`}>{eta.sourceShort}</span>
      </span>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="font-mono-tabular text-sm font-semibold text-slate-900">{formatTrackingTime(eta.at)}</span>
      {!hideLeg && eta.legLabel && <span className="text-slate-500">({eta.legLabel})</span>}
      {showDelta && eta.delta && <Pill tone={deltaTone}>{eta.delta}</Pill>}
      <span className={`basis-full text-[11px] ${sourceClass}`}>{eta.sourceLabel}</span>
    </span>
  );
}

/** Next milestone with its own source (ACT/EST/PLN) and scope (vessel/container). */
export function NextMilestoneText({ next }: { next: NextMilestoneView | null }) {
  if (!next) return <span className="text-slate-500">Chưa có mốc sắp tới từ hãng</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="text-sm font-medium text-slate-900">
        {next.label}
        {next.location ? ` · ${next.location}` : ""}
      </span>
      <span className="basis-full font-mono-tabular text-slate-700">{formatTrackingTime(next.at)}</span>
      <span className="inline-flex flex-wrap items-center gap-x-2 text-[11px]">
        <ClassifierTag classifier={next.classifier} label={next.classifierLabel} />
        <span className={next.attached ? "text-slate-500" : "font-semibold text-amber-800"}>{next.scopeLabel}</span>
      </span>
    </span>
  );
}

/**
 * Exceptions, evidence limits and unattached containers in one always-visible
 * list. `onAttach` only pre-fills the reference form; saving stays explicit.
 */
export function TrackingAttentionList({
  items,
  onAttach,
}: {
  items: TrackingAttentionView[];
  onAttach?: (equipment: string) => void;
}) {
  if (!items.length) return null;
  return (
    <ul className="space-y-1 rounded-lg bg-amber-50/60 px-3 py-2 text-xs" aria-label="Cần chú ý" data-testid="tracking-attention">
      {items.map((a) => {
        const Icon = a.tone === "danger" || a.tone === "warning" ? AlertTriangle : Info;
        return (
          <li
            key={a.key}
            data-exception={a.exception}
            data-testid={a.equipment ? "unattached-containers" : undefined}
            className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${TONE_TEXT[a.tone]} ${a.tone === "danger" ? "font-semibold" : ""}`}
          >
            <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 basis-48">{a.label}</span>
            {a.equipment?.map((eq) =>
              onAttach ? (
                <Button
                  key={eq}
                  type="button"
                  variant="secondary"
                  className="!min-h-0 !px-2 !py-0.5 font-mono-tabular underline"
                  onClick={() => onAttach(eq)}
                  aria-label={`Điền mã container ${eq} vào biểu mẫu gắn mã`}
                >
                  {eq}
                </Button>
              ) : (
                <span key={eq} className="font-mono-tabular">
                  {eq}
                </span>
              ),
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-1">{children}</dd>
    </div>
  );
}

/**
 * The shipment situation as one card, from the same server view everywhere:
 * `detail` (shipment panel) or `compact` (Monitoring, Booking Watch). Each fact
 * appears once with its source and scope; attention rows are never collapsed.
 * `action` is the screen's primary action (e.g. the explicit manual refresh).
 */
export function ShipmentSituationCard({
  view,
  variant = "detail",
  staffStatus,
  onAttach,
  action,
}: {
  view: ShipmentSituationView;
  variant?: "compact" | "detail";
  /** Staff-recorded lifecycle status (detail only; shown when T&T adds a note). */
  staffStatus?: string;
  onAttach?: (equipment: string) => void;
  action?: React.ReactNode;
}) {
  const detail = variant === "detail";
  return (
    <div className="@container space-y-3 text-xs" data-testid="shipment-situation">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <p>
            <span className="block text-[11px] font-medium uppercase tracking-wide text-slate-500">Vị trí hiện tại</span>
            <span className="text-base font-semibold text-slate-900">
              {view.location || "Chưa xác định cho toàn lô"}
              {view.legLabel ? ` · ${view.legLabel}` : ""}
            </span>
            {view.containerSummary && <span className="text-slate-600"> · {view.containerSummary}</span>}
          </p>
          <span className="flex flex-wrap gap-1">
            <Pill tone={view.sourceMode === "LIVE" ? "info" : "neutral"}>{trackingSourceLabel(view.sourceMode)}</Pill>
            <Pill tone={view.freshness.stale ? "warning" : "neutral"}>{view.freshness.label}</Pill>
          </span>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      <dl className="grid gap-x-6 gap-y-3 @md:grid-cols-2 @3xl:grid-cols-3">
        <Fact label="ETA cảng đích">
          <TrackingEtaText eta={view.destinationEta} hideLeg />
          {/* Final leg without an ETA: the known leg ETA stays labelled as such, never as destination. */}
          {!view.destinationEta && view.eta && (
            <span className="mt-0.5 block text-[11px] text-slate-600">
              ETA {view.eta.legLabel || "chặng"}: <TrackingEtaText eta={view.eta} compact />
            </span>
          )}
          {view.destinationNote && <span className="mt-0.5 block text-[11px] text-amber-800">{view.destinationNote}</span>}
        </Fact>
        <Fact label="Mốc tiếp theo">
          <NextMilestoneText next={view.next} />
        </Fact>
        {detail && (
          <Fact label="Container & booking">
            <span className="block text-slate-900">{view.containerCount}</span>
            <span className="block text-slate-600">{view.evidence}</span>
          </Fact>
        )}
        {/* The detail header already shows the staff status; repeat it only with a T&T note. */}
        {detail && staffStatus && view.statusNote && (
          <Fact label="Trạng thái nhân viên ghi nhận">
            <span className="text-slate-900">{staffStatus}</span>
            <span className="block text-amber-800">{view.statusNote}</span>
          </Fact>
        )}
      </dl>
      <TrackingAttentionList items={view.attention} onAttach={onAttach} />
    </div>
  );
}

/** Per-container evidence (attached containers only), reusable by Monitoring and Booking Watch. */
export function ContainerStatusList({ rows }: { rows: ContainerRowView[] }) {
  if (!rows.length) return <p className="text-xs text-slate-500">Chưa gắn container nào vào lô.</p>;
  return (
    <ul className="grid gap-x-4 gap-y-2 text-xs @2xl:grid-cols-2" aria-label="Trạng thái từng container" data-testid="container-status">
      {rows.map((c) => (
        <li key={c.equipment} data-testid="container-row" className="space-y-0.5 border-l-2 border-slate-200 pl-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-tabular font-semibold text-slate-900">{c.equipment}</span>
            <Pill tone={c.status.tone}>{c.status.label}</Pill>
          </div>
          <div className={c.ambiguous ? "text-amber-800" : "text-slate-600"}>{c.actText}</div>
          {(c.latest?.facility || c.latest?.load) && (
            <div className="text-slate-500">
              {[c.latest.facility, c.latest.load && `container ${c.latest.load}`].filter(Boolean).join(" · ")}
            </div>
          )}
          {c.cutoffs.map((k) => (
            <div key={k.label} className={TONE_TEXT[k.tone]}>
              {k.label}: {k.status}
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
}

export function CutoffList({ cutoffs }: { cutoffs: CutoffView[] }) {
  if (!cutoffs.length) return null;
  return (
    <ul className="space-y-1 text-xs" aria-label="Hạn hạ bãi" data-testid="cutoff-list">
      {cutoffs.map((c) => (
        <li key={c.label + c.at} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-medium text-slate-700">
            {c.label} · <span className="font-mono-tabular">{formatTrackingTime(c.at)}</span>
          </span>
          <span className={TONE_TEXT[c.tone]}>{c.status}</span>
          {c.late.length > 0 && <span className="text-red-700">Sau hạn: {c.late.join(", ")}</span>}
          {c.missing.length > 0 && c.tone !== "success" && (
            <span className="text-slate-500">Chưa có bằng chứng: {c.missing.join(", ")}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Carrier PLN/EST at the destination port — evidence rows, never a shipment ETA. */
export function DestinationEventList({ rows }: { rows: DestinationEventView[] }) {
  if (!rows.length) return null;
  return (
    <div className="space-y-1 text-xs" data-testid="destination-events">
      <p className="text-slate-500">Hãng dự kiến tại cảng đích, theo từng tàu/container (không phải ETA toàn lô).</p>
      <ul className="space-y-1">
        {rows.map((r) => (
          <li key={r.label + r.scopeLabel + r.at} className="flex flex-wrap items-center gap-x-2">
            <span className="text-slate-800">
              {r.label} · {r.location} · <span className="font-mono-tabular">{formatTrackingTime(r.at)}</span>
            </span>
            <span className="text-slate-500">
              {r.classifierLabel} · {r.scopeLabel}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function MilestoneDetails({ m }: { m: TimelineMilestoneView }) {
  const d = m.details;
  return (
    <details className="text-[11px] text-slate-600 open:basis-full">
      <summary className="cursor-pointer text-slate-500">Chi tiết</summary>
      <dl className="mt-1 grid gap-x-3 gap-y-0.5 sm:grid-cols-[auto_1fr]">
        {d.facility && (
          <>
            <dt className="text-slate-500">Cơ sở</dt>
            <dd>{d.facility}</dd>
          </>
        )}
        {d.load && (
          <>
            <dt className="text-slate-500">Container</dt>
            <dd>
              {d.load}
              {d.isoEquipmentCode ? ` · ${d.isoEquipmentCode}` : ""}
            </dd>
          </>
        )}
        <dt className="text-slate-500">Hãng tạo lúc</dt>
        <dd>{formatTrackingTime(d.createdAt)}</dd>
        {d.revisions.length > 0 && (
          <>
            <dt className="text-slate-500">Bản trước</dt>
            <dd>
              <ul>
                {d.revisions.map((r) => (
                  <li key={r.createdAt + r.at}>
                    {r.classifierLabel}: {formatTrackingTime(r.at)} (hãng tạo {formatTrackingTime(r.createdAt)})
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>
    </details>
  );
}

/** Whose event this is, stated on every row: one container's event is not the shipment's. */
function milestoneScope(m: TimelineMilestoneView): string {
  if (m.equipment) return `container ${m.equipment}`;
  if (m.vessel) return `tàu ${m.vessel}${m.voyage ? ` · ${m.voyage}` : ""}`;
  return "";
}

type LegState = "done" | "current" | "upcoming";
function legStates(legs: TimelineLegView[]): LegState[] {
  const current = legs.findIndex((l) => l.current);
  return legs.map((_, i) => (current < 0 ? "upcoming" : i < current ? "done" : i === current ? "current" : "upcoming"));
}
const LINE: Record<LegState, string> = { done: "bg-emerald-500", current: "bg-primary-500", upcoming: "bg-slate-200" };

/**
 * Port-to-port progress of the saved plan: passed legs, the current leg and the
 * rest. Each arrival shows its current ETA with a short source tag; full leg
 * facts stay in "Chi tiết từng chặng".
 */
export function RouteProgress({ legs }: { legs: TimelineLegView[] }) {
  if (!legs.length) return null;
  const states = legStates(legs);
  const ports = [legs[0].pol, ...legs.map((l) => l.pod)];
  return (
    <ol
      className="grid text-center"
      style={{ gridTemplateColumns: `repeat(${ports.length}, minmax(0, 1fr))` }}
      aria-label="Tuyến theo kế hoạch đã lưu"
      data-testid="route-progress"
    >
      {ports.map((port, i) => {
        const arriving = i > 0 ? legs[i - 1] : undefined;
        const leaving = legs[i];
        const reached = i === 0 ? states[0] !== "upcoming" : states[i - 1] === "done";
        const target = arriving && states[i - 1] === "current";
        const delayed = arriving && arriving.status.tone === "danger";
        return (
          <li key={`${port}-${i}`} className="min-w-0" aria-current={target ? "step" : undefined}>
            <div className="flex items-center" aria-hidden>
              <span className={`h-0.5 flex-1 ${arriving ? (delayed ? "bg-red-400" : LINE[states[i - 1]]) : "opacity-0"}`} />
              <span
                className={`h-3.5 w-3.5 shrink-0 rounded-full border-2 ${
                  reached ? "border-emerald-500 bg-emerald-500" : target ? "border-primary-500 bg-white ring-4 ring-brand-100" : "border-slate-300 bg-white"
                }`}
              />
              <span className={`h-0.5 flex-1 ${leaving ? LINE[states[i]] : "opacity-0"}`} />
            </div>
            <div className="mt-1 px-1">
              <div className="text-xs font-semibold text-slate-900">{port}</div>
              <div className="text-[11px] leading-snug text-slate-500">
                {arriving ? (
                  <>
                    <span className="sr-only">
                      {arriving.title}: {arriving.status.label}.{" "}
                    </span>
                    ETA{" "}
                    {arriving.eta ? (
                      <TrackingEtaText eta={arriving.eta} compact />
                    ) : (
                      <span className="font-mono-tabular">{formatTrackingTime(arriving.plannedEta)}</span>
                    )}
                    {delayed && <span className="block font-semibold text-red-700">{arriving.status.label}</span>}
                  </>
                ) : (
                  <>
                    ETD kế hoạch <span className="font-mono-tabular">{formatTrackingTime(leaving?.plannedEtd)}</span>
                  </>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

type Step = "done" | "next" | "upcoming" | "overdue";
const STEP_DOT: Record<Step, string> = {
  done: "bg-emerald-500 border-emerald-500 text-white",
  next: "bg-primary-500 border-primary-500 ring-4 ring-brand-100",
  upcoming: "bg-white border-slate-300",
  overdue: "bg-white border-amber-500",
};
const STEP_SR: Record<Step, string> = {
  done: "Đã có thực tế",
  next: "Tiếp theo",
  upcoming: "Sắp tới",
  overdue: "Đã qua giờ, chưa có thực tế",
};

/**
 * One shipment timeline for any screen with a saved plan and/or carrier events.
 * Route progress on top; milestones as done / next / upcoming steps. Compact by
 * default (latest relevant ACT, next milestone, destination arrival); every
 * milestone and the full leg facts stay one click away.
 */
export function ShipmentTimeline({
  timeline,
  sourceLabel,
  sourceMode,
  defaultExpanded = false,
}: {
  timeline: ShipmentTimelineView;
  /** Shown in the heading when the timeline stands alone (no situation card above). */
  sourceLabel?: string;
  /** Rows from another mode than this one are labelled (TEST/MOCK vs LIVE never blur). */
  sourceMode?: string;
  defaultExpanded?: boolean;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const ms = timeline.milestones;
  const nextKey = ms.find((m) => !m.past)?.key;
  const keys = new Set(compactMilestoneKeys(timeline));
  const collapsible = ms.length > keys.size + 1;
  const showAll = expanded || !collapsible;
  const rows: ({ gap: number } | { m: TimelineMilestoneView })[] = [];
  let hidden = 0;
  for (const m of ms) {
    if (showAll || keys.has(m.key)) {
      if (hidden) rows.push({ gap: hidden });
      hidden = 0;
      rows.push({ m });
    } else hidden++;
  }
  if (hidden) rows.push({ gap: hidden });
  return (
    <div className="space-y-3" data-testid="shipment-timeline">
      <section aria-labelledby={`${id}-legs`} className="space-y-2">
        <h4 id={`${id}-legs`} className="text-xs font-semibold text-slate-700">
          Hành trình{" "}
          {timeline.planLabel && <span className="font-normal text-slate-500">· {timeline.planLabel}</span>}
        </h4>
        {timeline.legs.length ? (
          <RouteProgress legs={timeline.legs} />
        ) : (
          <p className="text-xs text-slate-500">
            Chưa có kế hoạch hành trình đã lưu (báo giá phát hành hoặc lịch theo dõi); không tự tạo chặng.
          </p>
        )}
      </section>
      <section aria-labelledby={`${id}-events`} className="space-y-2">
        <h4 id={`${id}-events`} className="text-xs font-semibold text-slate-700">
          Mốc sự kiện từ hãng
          {sourceLabel && <span className="font-normal text-slate-500"> · {sourceLabel}</span>}
        </h4>
        {ms.length ? (
          <>
            <ol id={`${id}-list`} className="text-xs" aria-label="Mốc sự kiện">
              {rows.map((r, i) => {
                const last = i === rows.length - 1;
                if ("gap" in r)
                  return (
                    <li key={`gap-${i}`} className="relative flex gap-3 pb-2">
                      <span aria-hidden className="relative flex w-4 justify-center">
                        <span className="absolute inset-y-0 w-px border-l border-dashed border-slate-300" />
                      </span>
                      <button
                        type="button"
                        className="text-[11px] text-slate-500 underline-offset-2 hover:underline"
                        onClick={() => setExpanded(true)}
                      >
                        ⋯ {r.gap} mốc khác
                      </button>
                    </li>
                  );
                const m = r.m;
                const step: Step =
                  m.key === nextKey ? "next" : m.classifier === "ACT" ? "done" : m.past ? "overdue" : "upcoming";
                return (
                  <li key={m.key} className="relative flex gap-3 pb-3" data-testid="timeline-milestone" data-classifier={m.classifier}>
                    <span aria-hidden className="relative flex w-4 shrink-0 justify-center">
                      {!last && (
                        <span className={`absolute top-4 bottom-0 w-0.5 ${step === "done" ? "bg-emerald-400" : "bg-slate-200"}`} />
                      )}
                      <span className={`relative mt-0.5 flex h-4 w-4 items-center justify-center rounded-full border-2 ${STEP_DOT[step]}`}>
                        {step === "done" && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
                      </span>
                    </span>
                    <div className={`min-w-0 flex-1 ${step === "next" ? "-mt-1 rounded-lg bg-brand-50/70 px-2 py-1" : ""}`}>
                      <span className="sr-only">{STEP_SR[step]}: </span>
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                        <span
                          className={`text-[13px] ${step === "next" ? "font-semibold text-slate-900" : step === "upcoming" ? "font-medium text-slate-600" : "font-medium text-slate-800"}`}
                        >
                          {m.label}
                          {m.location ? ` · ${m.location}` : ""}
                          {step === "next" && (
                            <span className="ml-1.5 rounded bg-primary-600 px-1.5 py-px align-middle text-[10px] font-semibold text-white">
                              TIẾP THEO
                            </span>
                          )}
                        </span>
                        <span className="font-mono-tabular text-slate-700">{formatTrackingTime(m.at)}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-slate-500">
                        <ClassifierTag
                          classifier={m.classifier}
                          label={m.classifierLabel}
                          suffix={
                            !sourceMode || m.sourceMode !== sourceMode
                              ? m.sourceMode === "LIVE"
                                ? "LIVE"
                                : "TEST/MOCK"
                              : undefined
                          }
                        />
                        {milestoneScope(m) && <span>{milestoneScope(m)}</span>}
                        {m.unattachedEquipment && (
                          <span className="font-semibold text-amber-800">Container chưa gắn vào lô</span>
                        )}
                        {step === "overdue" && <span className="text-amber-800">đã qua giờ, chưa có thực tế (ACT)</span>}
                        {m.alternatives.map((a) => (
                          <span key={a.classifier}>
                            {a.classifierLabel}: {formatTrackingTime(a.at)}
                          </span>
                        ))}
                        <MilestoneDetails m={m} />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
            {collapsible && (
              <Button
                type="button"
                variant="secondary"
                className="gfl-button-sm text-primary-700"
                aria-expanded={expanded}
                aria-controls={`${id}-list`}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? "Thu gọn mốc sự kiện" : `Xem tất cả ${ms.length} mốc (thêm ${ms.length - keys.size})`}
              </Button>
            )}
          </>
        ) : (
          <p className="text-xs text-slate-500">Chưa có sự kiện T&T được chấp nhận cho lô này.</p>
        )}
      </section>
      {timeline.legs.length > 0 && (
        <Disclosure title="Chi tiết từng chặng" count={timeline.legs.length}>
          <ol className="space-y-2 text-xs">
            {timeline.legs.map((leg) => (
              <li
                key={leg.index}
                data-testid="timeline-leg"
                aria-current={leg.current ? "step" : undefined}
                className={`space-y-0.5 border-l-2 pl-2 ${leg.current ? "border-primary-500" : "border-slate-200"}`}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="font-semibold text-slate-900">
                    {leg.title} · {leg.pol} → {leg.pod}
                  </span>
                  <Pill tone={leg.status.tone}>{leg.status.label}</Pill>
                  {leg.current && <span className="text-[11px] font-semibold text-primary-700">Đang ở chặng này</span>}
                </div>
                <div className="text-slate-600">
                  {leg.vessel || "Chưa có tên tàu"}
                  {leg.voyage ? ` · chuyến ${leg.voyage}` : ""} · kế hoạch ETD{" "}
                  <span className="font-mono-tabular">{formatTrackingTime(leg.plannedEtd)}</span> → ETA{" "}
                  <span className="font-mono-tabular">{formatTrackingTime(leg.plannedEta)}</span>
                </div>
                {leg.eta && (
                  <div className="text-slate-600">
                    {/* The leg status pill already states the delta. */}
                    ETA hiện tại: <TrackingEtaText eta={leg.eta} showDelta={false} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        </Disclosure>
      )}
    </div>
  );
}
