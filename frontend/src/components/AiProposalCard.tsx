import { ROUTE_WATCH_LIVE_NOTICE_VI, routeWatchRuleFromBaseline } from "@shared/routeWatch";
import { RouteWatchFields, type RouteWatchDraft } from "./RouteWatchEditor";
import type { RouteWatchProposalParams, RouteWatchResult } from "@shared/aiProposals";
import React, { useEffect, useState } from "react";
import {
  AlertTriangle, Building2, BellOff, BellRing, CheckCircle2, ClipboardCheck, EyeOff, PackagePlus, PencilLine, Receipt, RefreshCw, Search, Ship, UserPlus,
} from "lucide-react";
import type {
  AiProposal,
  AiProposalKind,
  AiVisibilityEntityType,
  AlertResolveParams,
  AlertResolveResultSummary,
  ContactCreateParams,
  ContactResultSummary,
  CustomerCreateParams,
  CustomerEditParams,
  CustomerResultSummary,
  EvidenceMap,
  OptionSummary,
  QuoteCustomerParams,
  QuoteResultSummary,
  RecordVisibilityParams,
  RecordVisibilityResultSummary,
  RfqAssignCustomerParams,
  RfqEditField,
  RfqEditParams,
  RfqReviewResultSummary,
  RfqWriteResultSummary,
  SearchField,
  SearchParams,
  SearchResultSummary,
  ShipmentCreateParams,
  ShipmentResultSummary,
  ShipmentUpdateParams,
  ShipmentUpdateResultSummary,
  TrackingRefreshParams,
  TrackingRefreshResultSummary,
  WatchEditParams,
  WatchEditResultSummary,
  WatchParams,
  WatchResultSummary,
} from "@shared/aiProposals";
import { EQUIPMENT_TYPES, RFQ_EDIT_FIELDS, RFQ_EDIT_FIELD_LABEL_VI, SEARCH_FIELD_LABEL_VI, SHIPMENT_UPDATE_STATUSES, uncheckedMaterialFields, VISIBILITY_ENTITY_LABEL_VI } from "@shared/aiProposals";
import { PRICES_ALLOWED_DG_IMO_CLASSES } from "@shared/carrierCore";
import { DEFAULT_WATCH_SETTINGS, INTERVAL_MINUTES, formatWatchDuration } from "@shared/watchSettings";
import { getLifecycleStatusMeta } from "@shared/oceanDomain";
import type { PlannerSearchFilters } from "@shared/types";
import { Button, Field, FieldRow, Input, Notice, Pill, Select, Textarea } from "./ui";
import { PortPicker } from "./PortPicker";
import { api } from "../api/operationsApi";

const STATUS: Record<AiProposal["status"], { label: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }> = {
  PROPOSED: { label: "Chờ xác nhận", tone: "info" },
  EXECUTING: { label: "Đang chạy", tone: "info" },
  CONFIRMED: { label: "Đã xong", tone: "success" },
  FAILED: { label: "Không thực hiện được", tone: "danger" },
  UNCERTAIN: { label: "Chưa rõ kết quả", tone: "warning" },
  EXPIRED: { label: "Hết hạn", tone: "neutral" },
  DISMISSED: { label: "Đã bỏ qua", tone: "neutral" },
};
const KIND_META: Record<AiProposalKind, { icon: React.ReactNode; title: string; confirmedLabel: string; ariaLabel: string }> = {
  SEARCH_OPTIONS: { icon: <Search size={15} aria-hidden />, title: "Tra cứu phương án", confirmedLabel: "Đã tra", ariaLabel: "Đề xuất tra cứu phương án" },
  WATCH_OPTION: { icon: <BellRing size={15} aria-hidden />, title: "Theo dõi phương án", confirmedLabel: "Đã theo dõi", ariaLabel: "Đề xuất theo dõi phương án" },
  WATCH_ROUTE: { icon: <BellRing size={15} aria-hidden />, title: "Theo dõi tuyến", confirmedLabel: "Đã cập nhật", ariaLabel: "Đề xuất theo dõi tuyến" },
  WATCH_EDIT: { icon: <BellOff size={15} aria-hidden />, title: "Sửa mục theo dõi", confirmedLabel: "Đã lưu", ariaLabel: "Đề xuất sửa mục theo dõi" },
  RFQ_ASSIGN_CUSTOMER: { icon: <UserPlus size={15} aria-hidden />, title: "Gán khách hàng", confirmedLabel: "Đã gán khách", ariaLabel: "Đề xuất gán khách hàng" },
  RFQ_EDIT: { icon: <PencilLine size={15} aria-hidden />, title: "Sửa yêu cầu khách hàng", confirmedLabel: "Đã lưu", ariaLabel: "Đề xuất sửa yêu cầu khách hàng" },
  ALERT_RESOLVE: { icon: <AlertTriangle size={15} aria-hidden />, title: "Xử lý cảnh báo", confirmedLabel: "Đã xử lý", ariaLabel: "Đề xuất xử lý cảnh báo" },
  CUSTOMER_CREATE: { icon: <Building2 size={15} aria-hidden />, title: "Tạo khách hàng mới", confirmedLabel: "Đã tạo", ariaLabel: "Đề xuất tạo khách hàng mới" },
  CUSTOMER_EDIT: { icon: <PencilLine size={15} aria-hidden />, title: "Sửa khách hàng", confirmedLabel: "Đã lưu", ariaLabel: "Đề xuất sửa khách hàng" },
  CONTACT_CREATE: { icon: <UserPlus size={15} aria-hidden />, title: "Thêm người liên hệ", confirmedLabel: "Đã thêm", ariaLabel: "Đề xuất thêm người liên hệ" },
  RECORD_VISIBILITY: { icon: <EyeOff size={15} aria-hidden />, title: "Ẩn/khôi phục bản ghi", confirmedLabel: "Đã lưu", ariaLabel: "Đề xuất ẩn hoặc khôi phục bản ghi" },
  TRACKING_REFRESH: { icon: <RefreshCw size={15} aria-hidden />, title: "Làm mới T&T", confirmedLabel: "Đã làm mới", ariaLabel: "Đề xuất làm mới T&T" },
  RFQ_REVIEW_CONFIRM: { icon: <ClipboardCheck size={15} aria-hidden />, title: "Rà soát yêu cầu", confirmedLabel: "Đã rà soát", ariaLabel: "Đề xuất đánh dấu đã rà soát yêu cầu" },
  QUOTE_CUSTOMER: { icon: <Receipt size={15} aria-hidden />, title: "Lập báo giá khách hàng", confirmedLabel: "Đã phát hành", ariaLabel: "Đề xuất lập và phát hành báo giá khách hàng" },
  SHIPMENT_CREATE: { icon: <PackagePlus size={15} aria-hidden />, title: "Ghi nhận lô hàng mới", confirmedLabel: "Đã ghi nhận", ariaLabel: "Đề xuất ghi nhận lô hàng mới" },
  SHIPMENT_UPDATE: { icon: <Ship size={15} aria-hidden />, title: "Sửa lô hàng", confirmedLabel: "Đã lưu", ariaLabel: "Đề xuất sửa lô hàng" },
};
const pickRfqEditFields = (draft: Record<string, unknown>): Partial<Record<RfqEditField, string>> => {
  const out: Partial<Record<RfqEditField, string>> = {};
  for (const f of RFQ_EDIT_FIELDS) if (f in draft) out[f] = draft[f] === "" ? undefined : String(draft[f]);
  return out;
};
const CONFIRM_LABEL: Record<AiProposalKind, string> = {
  SEARCH_OPTIONS: "tra cứu", WATCH_OPTION: "theo dõi", WATCH_EDIT: "lưu", WATCH_ROUTE: "áp dụng", RFQ_ASSIGN_CUSTOMER: "gán khách",
  RFQ_EDIT: "lưu", ALERT_RESOLVE: "xử lý", CUSTOMER_CREATE: "tạo", CUSTOMER_EDIT: "lưu", CONTACT_CREATE: "thêm",
  RECORD_VISIBILITY: "lưu", TRACKING_REFRESH: "làm mới", RFQ_REVIEW_CONFIRM: "rà soát",
  QUOTE_CUSTOMER: "phát hành báo giá", SHIPMENT_CREATE: "ghi nhận lô hàng", SHIPMENT_UPDATE: "lưu",
};
const EDITED_LABEL_VI: Record<string, string> = {
  searchMode: "Phạm vi tra cứu", fieldsChecked: "Kiểm tra gợi ý sửa yêu cầu",
  position: "Phương án", watchPrice: "Theo dõi giá", saveAsRfq: "Lưu thành yêu cầu", cargoChecked: "Đã kiểm tra hàng",
  pause: "Tạm dừng/tiếp tục", intervalMinutes: "Chu kỳ kiểm tra", customerId: "Khách hàng", state: "Trạng thái", note: "Ghi chú",
  name: "Tên", notes: "Ghi chú", email: "Email", hidden: "Ẩn/hiện",
  markup: "Phụ thu", reference: "Mã tham chiếu", polCode: "Cảng đi", podCode: "Cảng đến", cargo: "Hàng hoá",
  expectedEquipmentCount: "Số lượng cont dự kiến", status: "Trạng thái",
  priceThresholdPct: "Ngưỡng báo giá", priceAlertMode: "Chế độ cảnh báo giá",
};
const day = (iso: string) => (iso ? iso.slice(0, 10).split("-").reverse().join("/") : "—");
const product = (p: string) => (p === "QUICK_QUOTES_SPOT" ? "Spot" : "QQ");

/** One option line — the same wording on search cards and watch cards. */
export function OptionLine({ option }: { option: OptionSummary }) {
  return (
    <div className="min-w-0 text-xs leading-relaxed">
      <div className="font-semibold text-slate-800">
        {option.position}. {option.carrierName || "Phương án"} {option.vessel && `· ${option.vessel}`} {option.voyage}
      </div>
      <div className="text-slate-600">
        ETD {day(option.etd)} → ETA {day(option.eta)} · {option.transitDays} ngày ·{" "}
        {option.transshipments ? `${option.transshipments} chuyển tải` : "đi thẳng"}
      </div>
      <div className={option.price ? "font-semibold text-slate-800" : "text-slate-500"}>
        {option.price
          ? `${option.price.amount.toLocaleString("en-US")} ${option.price.currency}/${option.price.equipment} (${product(option.price.product)})`
          : option.source === "SCHEDULES_ONLY"
            ? "Chưa có giá cho chuyến này"
            : "Chưa có giá"}
      </div>
    </div>
  );
}

function SourceMark({ field, evidence }: { field: string; evidence: EvidenceMap }) {
  const e = evidence[field];
  if (!e) return null;
  if (e.source === "STAFF") return <span className="text-[10px] font-semibold text-sky-700">Đã sửa</span>;
  if (e.source === "VERIFIED_TEXT")
    return <span className="text-[10px] text-emerald-700" title={e.quote ? `“${e.quote}”` : undefined}>✓ có trong nội dung</span>;
  return <span className="text-[10px] font-semibold text-amber-700" title={e.quote ? `AI đọc: “${e.quote}”` : undefined}>AI trích, chưa xác minh</span>;
}

/**
 * A GFL AI proposal in the chat. Edits are saved as a new revision (PATCH) before the
 * confirm, so the server always runs exactly the values on screen.
 */
export function AiProposalCard({
  proposal,
  onChange,
  onOpenPlanner,
  onOpenWatch,
  onOpenRequest,
}: {
  proposal: AiProposal;
  onChange: (next: AiProposal) => void;
  onOpenPlanner?: (filters: PlannerSearchFilters) => void;
  onOpenWatch?: (monitorId: string) => void;
  onOpenRequest?: (requestId: string) => void;
}) {
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => setDraft({}), [proposal.id, proposal.revision]);
  const open = proposal.status === "PROPOSED";
  const meta = KIND_META[proposal.kind];
  const isSearch = proposal.kind === "SEARCH_OPTIONS";
  const status =
    proposal.status === "CONFIRMED" ? { ...STATUS.CONFIRMED, label: meta.confirmedLabel } : STATUS[proposal.status];
  const params = { ...(proposal.params as Record<string, unknown>), ...draft };
  const dirty = Object.keys(draft).length > 0;
  const routeProposal = proposal.kind === "WATCH_ROUTE" ? proposal.params as RouteWatchProposalParams : undefined;

  const call = async (path: string, body: unknown, method = "POST") => {
    setBusy(true);
    setError("");
    try {
      const next = await api<AiProposal>(`copilot/proposals/${proposal.id}${path}`, method, body);
      onChange(next);
      return next;
    } catch (e: any) {
      setError(e?.message || "Chưa thực hiện được.");
      if (e?.status === 409) onChange(await api<AiProposal>(`copilot/proposals/${proposal.id}`).catch(() => proposal));
      return null;
    } finally {
      setBusy(false);
    }
  };
  const confirm = async () => {
    let current: AiProposal | null = proposal;
    if (dirty) current = await call("", { revision: proposal.revision, patch: draft }, "PATCH");
    if (!current || current.blockers.length || current.status !== "PROPOSED") return;
    await call("/confirm", { revision: current.revision });
  };
  // A cleared field is sent as "" (JSON drops undefined), so clearing is a real edit, never lost.
  // RFQ_EDIT's fields live nested under params.fields; every other kind's fields are top-level.
  const set = (field: string, raw: unknown) =>
    setDraft((d) => {
      const value = raw === undefined ? "" : raw;
      const paramsRaw = proposal.params as Record<string, unknown>;
      const before =
        proposal.kind === "RFQ_EDIT" ? (paramsRaw.fields as Record<string, unknown> | undefined)?.[field] : paramsRaw[field];
      const next = { ...d, [field]: value };
      const normalizedBefore = before === undefined ? (field === "searchMode" ? "WITH_PRICES" : typeof value === "boolean" ? false : "") : before;
      const checkField = proposal.kind === "RFQ_EDIT" ? "fieldsChecked" : isSearch ? "cargoChecked" : undefined;
      if (JSON.stringify(field === "isHazardous" ? before ?? "" : normalizedBefore) === JSON.stringify(value) &&
          !(field === checkField && value === true && d[field] === false)) delete next[field];
      if (checkField && field !== checkField && field in next && (field !== "saveAsRfq" || value === true))
        next[checkField] = false;
      return next;
    });

  const search = params as SearchParams;
  const schedulesOnly = search.searchMode === "SCHEDULES_ONLY";
  const showCargo = !schedulesOnly || search.saveAsRfq;
  const needsCheck = isSearch && (
    uncheckedMaterialFields({ ...search, cargoChecked: false }, proposal.evidence).length > 0 ||
    proposal.dataKind === "LIVE"
  );
  const needsRfqCheck = proposal.kind === "RFQ_EDIT" && Object.entries(proposal.evidence).some(([field, evidence]) =>
    evidence?.source === "AI_UNVERIFIED" && Boolean(pickRfqEditFields(draft)[field as RfqEditField] ?? (proposal.params as RfqEditParams).fields[field as RfqEditField]),
  );
  return (
    <section
      aria-label={meta.ariaLabel}
      className="mt-3 rounded-xl border border-slate-200 bg-white p-3 text-slate-800 shadow-sm"
    >
      <header className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-primary-700">{meta.icon}</span>
        <h3 className="text-sm font-semibold">{isSearch && schedulesOnly ? "Tra lịch tàu" : meta.title}</h3>
        <Pill tone={status.tone}>{status.label}</Pill>
        {proposal.dataKind === "LIVE" && <Pill tone="warning">LIVE</Pill>}
      </header>

      {isSearch && open && (
        <div className="space-y-2">
          <Field label="Phạm vi tra cứu">
            <Select value={search.searchMode ?? "WITH_PRICES"} disabled={busy} onChange={(e) => set("searchMode", e.target.value)}>
              <option value="SCHEDULES_ONLY">Chỉ lịch tàu</option>
              <option value="WITH_PRICES">Lịch tàu và giá</option>
            </Select>
          </Field>
          <FieldRow min="9rem">
            {(["polCode", "podCode"] as const).map((f) => (
              <Field key={f} label={SEARCH_FIELD_LABEL_VI[f]} hint={<SourceMark field={f} evidence={proposal.evidence} />}>
                <PortPicker value={String(search[f] || "")} onCommit={(code) => set(f, code)} hideStatus disabled={busy} />
              </Field>
            ))}
          </FieldRow>
          {showCargo && <FieldRow min="7rem">
            <Field label={SEARCH_FIELD_LABEL_VI.equipmentType} hint={<SourceMark field="equipmentType" evidence={proposal.evidence} />}>
              <Select value={search.equipmentType || ""} disabled={busy} onChange={(e) => set("equipmentType", e.target.value || undefined)}>
                <option value="">—</option>
                {EQUIPMENT_TYPES.map((t) => <option key={t}>{t}</option>)}
              </Select>
            </Field>
            <Field label={SEARCH_FIELD_LABEL_VI.containerQuantity} hint={<SourceMark field="containerQuantity" evidence={proposal.evidence} />}>
              <Input type="number" min={1} max={20} value={search.containerQuantity ?? ""} disabled={busy}
                onChange={(e) => set("containerQuantity", e.target.value ? Number(e.target.value) : undefined)} />
            </Field>
            <Field label={SEARCH_FIELD_LABEL_VI.cargoGrossWeightKg} hint={<SourceMark field="cargoGrossWeightKg" evidence={proposal.evidence} />}>
              <Input type="number" min={1} value={search.cargoGrossWeightKg ?? ""} disabled={busy}
                onChange={(e) => set("cargoGrossWeightKg", e.target.value ? Number(e.target.value) : undefined)} />
            </Field>
          </FieldRow>}
          <FieldRow min="7rem">
            <Field label={SEARCH_FIELD_LABEL_VI.etdFrom} hint={<SourceMark field="etdFrom" evidence={proposal.evidence} />}>
              <Input type="date" value={search.etdFrom || ""} disabled={busy} onChange={(e) => set("etdFrom", e.target.value || undefined)} />
            </Field>
            <Field label={SEARCH_FIELD_LABEL_VI.latestEta} hint={<SourceMark field="latestEta" evidence={proposal.evidence} />}>
              <Input type="date" value={search.latestEta || ""} disabled={busy} onChange={(e) => set("latestEta", e.target.value || undefined)} />
            </Field>
          </FieldRow>
          {showCargo && (
            <Field label="Hàng nguy hiểm (DG)" hint={<SourceMark field="isHazardous" evidence={proposal.evidence} />}>
              <Select value={search.isHazardous === undefined ? "" : String(search.isHazardous)} disabled={busy}
                onChange={(e) => set("isHazardous", e.target.value === "" ? undefined : e.target.value === "true")}>
                <option value="">Chưa rõ</option>
                <option value="false">Không</option>
                <option value="true">Có</option>
              </Select>
            </Field>
          )}
          {showCargo && search.isHazardous !== false && (
            <FieldRow min="7rem">
              <Field label="Nhóm IMO" hint={<SourceMark field="imoClass" evidence={proposal.evidence} />}>
                <Select value={search.imoClass || ""} disabled={busy} onChange={(e) => set("imoClass", e.target.value || undefined)}>
                  <option value="">—</option>
                  {PRICES_ALLOWED_DG_IMO_CLASSES.map((c) => <option key={c}>{c}</option>)}
                </Select>
              </Field>
              <Field label="Số UN" hint={<SourceMark field="unNumber" evidence={proposal.evidence} />}>
                <Input inputMode="numeric" maxLength={4} value={search.unNumber || ""} disabled={busy} onChange={(e) => set("unNumber", e.target.value || undefined)} />
              </Field>
            </FieldRow>
          )}
          {needsCheck && (
            <label className="flex items-start gap-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
              <input type="checkbox" className="mt-0.5" checked={Boolean(search.cargoChecked)} disabled={busy} onChange={(e) => set("cargoChecked", e.target.checked)} />
              {schedulesOnly && !search.saveAsRfq ? "Tôi đã kiểm tra tuyến và ngày." : "Tôi đã kiểm tra thông tin hàng với tài liệu gốc."}
            </label>
          )}
          <label className="flex items-start gap-2 text-xs text-slate-700">
            <input type="checkbox" className="mt-0.5" checked={Boolean(search.saveAsRfq)} disabled={busy} onChange={(e) => set("saveAsRfq", e.target.checked)} />
            Lưu nội dung này thành yêu cầu khách hàng (gán khách sau).
          </label>
        </div>
      )}

      {proposal.target && <p className="mb-2 break-words text-xs font-medium text-slate-700">Hồ sơ đích · {proposal.target.label}</p>}
      {proposal.kind === "WATCH_OPTION" && (
        <WatchBody params={params as unknown as WatchParams} result={proposal.result as WatchResultSummary | undefined}
          open={open} busy={busy} watchPrice={Boolean(params.watchPrice)} onWatchPrice={(v) => set("watchPrice", v)} onOpenWatch={onOpenWatch} set={set} />
      )}
      {routeProposal && <div className="space-y-2 text-xs">
        <p>{{ CREATE: "Tạo theo dõi tuyến", EDIT: "Sửa điều kiện tuyến", PAUSE: "Tạm dừng theo dõi tuyến", RESUME: "Tiếp tục theo dõi tuyến", STOP: "Bỏ theo dõi tuyến" }[routeProposal.action]}</p>
        {routeProposal.targetRoute && <p className="font-medium">Tuyến {routeProposal.targetRoute.polCode} → {routeProposal.targetRoute.podCode}</p>}
        {open && proposal.dataKind === "LIVE" && <Notice tone="warning">{ROUTE_WATCH_LIVE_NOTICE_VI}</Notice>}
        {open && Boolean(params.criteria) && <RouteWatchFields key={proposal.revision}
          value={draft.criteria ? params.criteria as RouteWatchDraft : {
            ...(params.criteria as RouteWatchDraft), rule: routeWatchRuleFromBaseline(params.criteria as RouteWatchDraft),
          }}
          onChange={(criteria) => set("criteria", criteria)}
          interval={params.intervalMinutes === "" ? undefined : (params.intervalMinutes as number | undefined) ?? (params.currentIntervalMinutes as number | undefined) ?? DEFAULT_WATCH_SETTINGS.intervalMinutes}
          onIntervalChange={(interval) => set("intervalMinutes", interval)} disabled={busy} />}
        {proposal.result && onOpenWatch && <Button type="button" onClick={() => onOpenWatch((proposal.result as RouteWatchResult).monitorId)}>Mở theo dõi</Button>}
      </div>}
      {proposal.kind === "WATCH_EDIT" && (
        <WatchEditBody params={params as unknown as WatchEditParams} result={proposal.result as WatchEditResultSummary | undefined} open={open} busy={busy} set={set} />
      )}
      {proposal.kind === "RFQ_ASSIGN_CUSTOMER" && (
        <RfqAssignBody params={params as unknown as RfqAssignCustomerParams} result={proposal.result as RfqWriteResultSummary | undefined} open={open} busy={busy} set={set} />
      )}
      {proposal.kind === "RFQ_EDIT" && (
        <RfqEditBody
          fields={{ ...(proposal.params as RfqEditParams).fields, ...pickRfqEditFields(draft) }}
          evidence={proposal.evidence}
          result={proposal.result as RfqWriteResultSummary | undefined}
          open={open}
          busy={busy}
          onField={set}
        />
      )}
      {open && needsRfqCheck && (
        <label className="mt-2 flex items-start gap-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
          <input type="checkbox" checked={params.fieldsChecked === true} disabled={busy}
            onChange={(e) => set("fieldsChecked", e.target.checked)} />
          Tôi đã kiểm tra các gợi ý sửa yêu cầu.
        </label>
      )}
      {proposal.kind === "ALERT_RESOLVE" && (
        <AlertResolveBody params={params as unknown as AlertResolveParams} result={proposal.result as AlertResolveResultSummary | undefined} open={open} busy={busy} set={set} />
      )}
      {(proposal.kind === "CUSTOMER_CREATE" || proposal.kind === "CUSTOMER_EDIT") && (
        <CustomerBody params={params as unknown as CustomerCreateParams & CustomerEditParams} result={proposal.result as CustomerResultSummary | undefined} open={open} busy={busy} set={set} />
      )}
      {proposal.kind === "CONTACT_CREATE" && (
        <ContactCreateBody params={params as unknown as ContactCreateParams} result={proposal.result as ContactResultSummary | undefined} open={open} busy={busy} set={set} />
      )}
      {proposal.kind === "RECORD_VISIBILITY" && (
        <RecordVisibilityBody params={params as unknown as RecordVisibilityParams} result={proposal.result as RecordVisibilityResultSummary | undefined} open={open} busy={busy} set={set} />
      )}
      {proposal.kind === "TRACKING_REFRESH" && (
        <TrackingRefreshBody result={proposal.result as TrackingRefreshResultSummary | undefined} />
      )}
      {proposal.kind === "RFQ_REVIEW_CONFIRM" && (
        <RfqReviewBody result={proposal.result as RfqReviewResultSummary | undefined} />
      )}
      {proposal.kind === "QUOTE_CUSTOMER" && (
        <QuoteCustomerBody params={params as unknown as QuoteCustomerParams} result={proposal.result as QuoteResultSummary | undefined} open={open} busy={busy} set={set} />
      )}
      {proposal.kind === "SHIPMENT_CREATE" && (
        <ShipmentCreateBody params={params as unknown as Partial<ShipmentCreateParams>} result={proposal.result as ShipmentResultSummary | undefined} open={open} busy={busy} set={set} />
      )}
      {proposal.kind === "SHIPMENT_UPDATE" && (
        <ShipmentUpdateBody params={params as unknown as Partial<ShipmentUpdateParams>} result={proposal.result as ShipmentUpdateResultSummary | undefined} open={open} busy={busy} set={set} />
      )}

      {isSearch && proposal.status === "CONFIRMED" && proposal.result && (
        <SearchResult result={proposal.result as SearchResultSummary} onOpenPlanner={schedulesOnly ? undefined : onOpenPlanner} onOpenRequest={onOpenRequest} />
      )}

      {open && proposal.blockers.length > 0 && !dirty && (
        <ul className="mt-2 space-y-0.5 text-xs text-amber-800">
          {proposal.blockers.map((b) => <li key={b}>• {b}</li>)}
        </ul>
      )}
      {proposal.edited.length > 0 && open && (
        <p className="mt-2 text-[11px] text-slate-500">
          Bạn đã sửa: {proposal.edited.map((f) => SEARCH_FIELD_LABEL_VI[f as SearchField] || RFQ_EDIT_FIELD_LABEL_VI[f as RfqEditField] || EDITED_LABEL_VI[f] || f).join(", ")}.
        </p>
      )}
      {(proposal.error || error) && <p role="alert" className="mt-2 text-xs text-red-700">{error || proposal.error}</p>}
      {open && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" disabled={busy || (!dirty && proposal.blockers.length > 0)} onClick={() => void confirm()}>
            {busy ? "Đang chạy…" : dirty ? `Lưu & ${CONFIRM_LABEL[proposal.kind]}` : `Xác nhận ${CONFIRM_LABEL[proposal.kind]}`}
          </Button>
          {dirty && <Button disabled={busy} onClick={() => setDraft({})}>Hoàn tác sửa</Button>}
          <Button variant="ghost" disabled={busy} onClick={() => void call("/dismiss", { revision: proposal.revision })}>Bỏ qua</Button>
        </div>
      )}
    </section>
  );
}

function SearchResult({ result, onOpenPlanner, onOpenRequest }: {
  result: SearchResultSummary; onOpenPlanner?: (f: PlannerSearchFilters) => void; onOpenRequest?: (id: string) => void;
}) {
  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-600">
        {result.filters.polCode} → {result.filters.podCode} · {result.filters.containerQuantity ?? 1}×{result.filters.equipmentType} ·{" "}
        {result.total} phương án{result.total > result.options.length ? `, hiển thị ${result.options.length} đầu tiên` : ""}
      </p>
      {result.options.length > 0 && (
        <ol className="divide-y divide-slate-100 rounded-lg border border-slate-100">
          {result.options.map((o) => <li key={o.scheduleId} className="p-2"><OptionLine option={o} /></li>)}
        </ol>
      )}
      {result.noticeVi && <Notice tone="warning">{result.noticeVi}</Notice>}
      {result.rfqId && <p className="text-[11px] text-emerald-700">Đã lưu thành yêu cầu, chưa gán khách hàng — gán khách khi lập báo giá.</p>}
      {result.rfqNoticeVi && <Notice tone="warning">{result.rfqNoticeVi}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        {onOpenPlanner && <Button onClick={() => onOpenPlanner(result.filters)}>Mở Planner</Button>}
        {result.rfqId && onOpenRequest && <Button onClick={() => onOpenRequest(result.rfqId!)}>Mở yêu cầu đã lưu</Button>}
        {result.options.length > 0 && <span className="text-[11px] text-slate-500">Nhắn “theo dõi phương án 2” để theo dõi một chuyến.</span>}
      </div>
    </div>
  );
}

const PRICE_ALERT_MODE_LABEL_VI: Record<string, string> = {
  ALL_CHANGES: "Mọi thay đổi giá",
  PERCENT_THRESHOLD: "Theo ngưỡng phần trăm",
  STATUS_ONLY: "Chỉ thay đổi có giá / hết giá",
};

function PriceAlertSettingsFields({ params, busy, set }: { params: Record<string, unknown>; busy: boolean; set: (field: string, value: unknown) => void }) {
  return (
    <FieldRow min="9rem">
      <Field label="Chế độ cảnh báo giá">
        <Select value={(params.priceAlertMode as string) || ""} disabled={busy} onChange={(e) => set("priceAlertMode", e.target.value || undefined)}>
          <option value="">— giữ nguyên —</option>
          {Object.entries(PRICE_ALERT_MODE_LABEL_VI).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
        </Select>
      </Field>
      <Field label="Ngưỡng báo giá (%)">
        <Input
          type="number" min={0.1} max={50} step={0.1} value={(params.priceThresholdPct as number) ?? ""} disabled={busy}
          onChange={(e) => set("priceThresholdPct", e.target.value ? Number(e.target.value) : undefined)}
        />
      </Field>
    </FieldRow>
  );
}

function WatchBody({ params, result, open, busy, watchPrice, onWatchPrice, onOpenWatch, set }: {
  params: WatchParams; result?: WatchResultSummary; open: boolean; busy: boolean;
  watchPrice: boolean; onWatchPrice: (v: boolean) => void; onOpenWatch?: (id: string) => void;
  set: (field: string, value: unknown) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="rounded-lg border border-slate-100 p-2"><OptionLine option={params.option} /></div>
      {open && params.option.price && (
        <>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={watchPrice} disabled={busy} onChange={(e) => onWatchPrice(e.target.checked)} />
            Theo dõi cả giá (mốc giá của lần tra này)
          </label>
          {watchPrice && <PriceAlertSettingsFields params={params as unknown as Record<string, unknown>} busy={busy} set={set} />}
        </>
      )}
      {result && (
        <ul className="space-y-1 text-xs">
          <li className="flex items-start gap-1.5"><CheckCircle2 size={14} className="mt-0.5 text-emerald-600" aria-hidden />
            {result.delivery.saved}{result.created ? "" : " (đã có từ trước)"}{result.priceWatched ? " · có theo dõi giá" : ""}</li>
          <li className="flex items-start gap-1.5">
            <span aria-hidden className={`mt-1 h-2 w-2 shrink-0 rounded-full ${result.delivery.background.on ? "bg-emerald-500" : "bg-slate-300"}`} />
            {result.delivery.background.textVi}</li>
          <li className="flex items-start gap-1.5"><BellRing size={13} className="mt-0.5 text-slate-500" aria-hidden />{result.delivery.notification}</li>
          {result.priceWatched && result.priceThresholdPct !== undefined && (
            <li className="text-slate-600">Cảnh báo giá: {PRICE_ALERT_MODE_LABEL_VI[result.priceAlertMode || ""] || result.priceAlertMode}{result.priceAlertMode === "PERCENT_THRESHOLD" ? ` (${result.priceThresholdPct}%)` : ""}.</li>
          )}
          {result.priceNoticeVi && <li className="text-amber-800">{result.priceNoticeVi}</li>}
          {onOpenWatch && <li><Button className="mt-1" onClick={() => onOpenWatch(result.monitorId)}>Mở mục theo dõi</Button></li>}
        </ul>
      )}
    </div>
  );
}

function WatchEditBody({ params, result, open, busy, set }: {
  params: Pick<WatchEditParams, "pause" | "intervalMinutes" | "priceThresholdPct" | "priceAlertMode">;
  result?: WatchEditResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  return (
    <div className="space-y-2">
      {open && (
        <>
          <FieldRow min="9rem">
            <Field label="Trạng thái theo dõi">
              <Select
                value={params.pause === true ? "pause" : params.pause === false ? "resume" : ""}
                disabled={busy}
                onChange={(e) => set("pause", e.target.value === "pause" ? true : e.target.value === "resume" ? false : undefined)}
              >
                <option value="">— giữ nguyên —</option>
                <option value="pause">Tạm dừng</option>
                <option value="resume">Tiếp tục theo dõi</option>
              </Select>
            </Field>
            <Field label="Chu kỳ kiểm tra">
              <Select value={params.intervalMinutes ?? ""} disabled={busy} onChange={(e) => set("intervalMinutes", e.target.value ? Number(e.target.value) : undefined)}>
                <option value="">— giữ nguyên —</option>
                {INTERVAL_MINUTES.map((m) => <option key={m} value={m}>{formatWatchDuration(m)}</option>)}
              </Select>
            </Field>
          </FieldRow>
          <PriceAlertSettingsFields params={params as unknown as Record<string, unknown>} busy={busy} set={set} />
        </>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          {result.state === "PAUSED" ? "Đã tạm dừng theo dõi." : "Đang theo dõi."}
          {result.intervalMinutes ? ` Chu kỳ: ${formatWatchDuration(result.intervalMinutes)}.` : ""}
          {result.priceAlertMode ? ` Cảnh báo giá: ${PRICE_ALERT_MODE_LABEL_VI[result.priceAlertMode] || result.priceAlertMode}${result.priceAlertMode === "PERCENT_THRESHOLD" && result.priceThresholdPct !== undefined ? ` (${result.priceThresholdPct}%)` : ""}.` : ""}
        </p>
      )}
    </div>
  );
}

function RfqAssignBody({ params, result, open, busy, set }: {
  params: RfqAssignCustomerParams;
  result?: RfqWriteResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  const customers = useCustomerOptions(open);
  return (
    <div className="space-y-2">
      {params.customerNameHint && (
        <p className="text-xs text-slate-600">
          AI đọc được tên khách: <strong>{params.customerNameHint}</strong>
          {params.customerId ? " — đã khớp đúng một khách hàng." : " — chưa khớp khách hàng nào, chọn bên dưới."}
        </p>
      )}
      {open && (
        <Field label="Khách hàng">
          <Select value={params.customerId || ""} disabled={busy || !customers} onChange={(e) => set("customerId", e.target.value || null)}>
            <option value="">{customers ? "Chọn khách hàng" : "Đang tải…"}</option>
            {customers?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã gán khách hàng: {result.companyName}.
        </p>
      )}
    </div>
  );
}

function RfqEditBody({ fields, evidence, result, open, busy, onField }: {
  fields: Partial<Record<RfqEditField, string>>;
  evidence: EvidenceMap;
  result?: RfqWriteResultSummary;
  open: boolean;
  busy: boolean;
  onField: (field: RfqEditField, value: string | undefined) => void;
}) {
  return (
    <div className="space-y-2">
      {open && (
        <>
          <FieldRow min="9rem">
            {(["originLocode", "destinationLocode"] as const).map((f) => (
              <Field key={f} label={RFQ_EDIT_FIELD_LABEL_VI[f]} hint={<SourceMark field={f} evidence={evidence} />}>
                <PortPicker value={fields[f] || ""} onCommit={(code) => onField(f, code || undefined)} hideStatus disabled={busy} />
              </Field>
            ))}
          </FieldRow>
          <FieldRow min="7rem">
            <Field label={RFQ_EDIT_FIELD_LABEL_VI.equipment} hint={<SourceMark field="equipment" evidence={evidence} />}>
              <Select value={fields.equipment || ""} disabled={busy} onChange={(e) => onField("equipment", e.target.value || undefined)}>
                <option value="">—</option>
                {EQUIPMENT_TYPES.map((t) => <option key={t}>{t}</option>)}
              </Select>
            </Field>
            <Field label={RFQ_EDIT_FIELD_LABEL_VI.quantity} hint={<SourceMark field="quantity" evidence={evidence} />}>
              <Input type="number" min={1} max={20} value={fields.quantity || ""} disabled={busy} onChange={(e) => onField("quantity", e.target.value || undefined)} />
            </Field>
            <Field label={RFQ_EDIT_FIELD_LABEL_VI.cargoWeightKg} hint={<SourceMark field="cargoWeightKg" evidence={evidence} />}>
              <Input type="number" min={1} value={fields.cargoWeightKg || ""} disabled={busy} onChange={(e) => onField("cargoWeightKg", e.target.value || undefined)} />
            </Field>
            <Field label={RFQ_EDIT_FIELD_LABEL_VI.cargoReadyDate} hint={<SourceMark field="cargoReadyDate" evidence={evidence} />}>
              <Input type="date" value={fields.cargoReadyDate || ""} disabled={busy} onChange={(e) => onField("cargoReadyDate", e.target.value || undefined)} />
            </Field>
          </FieldRow>
        </>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã lưu thay đổi cho yêu cầu{result.companyName ? ` của ${result.companyName}` : ""}.
        </p>
      )}
    </div>
  );
}

function AlertResolveBody({ params, result, open, busy, set }: {
  params: Pick<AlertResolveParams, "state" | "note">;
  result?: AlertResolveResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  return (
    <div className="space-y-2">
      {open && (
        <>
          <Field label="Đánh dấu">
            <Select value={params.state || "REVIEWED"} disabled={busy} onChange={(e) => set("state", e.target.value)}>
              <option value="REVIEWED">Đã xem</option>
              <option value="RESOLVED">Đã xử lý xong</option>
            </Select>
          </Field>
          <Field label="Ghi chú">
            <Textarea rows={2} maxLength={2000} value={params.note || ""} disabled={busy} onChange={(e) => set("note", e.target.value)} placeholder="Mô tả ngắn đã làm gì…" />
          </Field>
        </>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã đánh dấu {result.state === "RESOLVED" ? "đã xử lý xong" : "đã xem"}.
        </p>
      )}
    </div>
  );
}

function CustomerBody({ params, result, open, busy, set }: {
  params: Partial<CustomerCreateParams & CustomerEditParams>;
  result?: CustomerResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  return (
    <div className="space-y-2">
      {open && (
        <FieldRow min="9rem">
          <Field label="Tên khách hàng">
            <Input value={params.name || ""} disabled={busy} maxLength={200} onChange={(e) => set("name", e.target.value)} />
          </Field>
          <Field label="Ghi chú">
            <Input value={params.notes || ""} disabled={busy} maxLength={4000} onChange={(e) => set("notes", e.target.value)} />
          </Field>
        </FieldRow>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã lưu khách hàng: {result.name}.
        </p>
      )}
    </div>
  );
}

function ContactCreateBody({ params, result, open, busy, set }: {
  params: Partial<ContactCreateParams>;
  result?: ContactResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  return (
    <div className="space-y-2">
      {open && (
        <FieldRow min="9rem">
          <Field label="Tên người liên hệ">
            <Input value={params.name || ""} disabled={busy} maxLength={200} onChange={(e) => set("name", e.target.value)} />
          </Field>
          <Field label="Email">
            <Input type="email" value={params.email || ""} disabled={busy} maxLength={254} onChange={(e) => set("email", e.target.value)} />
          </Field>
        </FieldRow>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã thêm người liên hệ: {result.name}.
        </p>
      )}
    </div>
  );
}

function RecordVisibilityBody({ params, result, open, busy, set }: {
  params: Partial<RecordVisibilityParams>;
  result?: RecordVisibilityResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  const entity = params.entityType ? VISIBILITY_ENTITY_LABEL_VI[params.entityType] : "bản ghi";
  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-600">Áp dụng cho {entity} đang mở trong cuộc trò chuyện này.</p>
      {open && (
        <Field label="Hành động">
          <Select value={params.hidden ? "hide" : "restore"} disabled={busy} onChange={(e) => set("hidden", e.target.value === "hide")}>
            <option value="hide">Ẩn khỏi danh sách</option>
            <option value="restore">Khôi phục</option>
          </Select>
        </Field>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          {result.hidden ? "Đã ẩn" : "Đã khôi phục"} {VISIBILITY_ENTITY_LABEL_VI[result.entityType]}.
        </p>
      )}
    </div>
  );
}

function TrackingRefreshBody({ result }: { result?: TrackingRefreshResultSummary }) {
  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-600">Đọc lại dữ liệu T&amp;T đã lưu từ hãng tàu cho lô hàng đang mở trong cuộc trò chuyện này.</p>
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          {result.outcome === "COMPLETE" ? "Đã làm mới." : `Kết quả: ${result.outcome}.`}
          {result.messageVi ? ` ${result.messageVi}` : ""}
        </p>
      )}
    </div>
  );
}

function RfqReviewBody({ result }: { result?: RfqReviewResultSummary }) {
  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-600">Đánh dấu yêu cầu đang mở trong cuộc trò chuyện này là đã rà soát đầy đủ.</p>
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã rà soát yêu cầu của {result.companyName}.
        </p>
      )}
    </div>
  );
}

/** Customer picker shared by QUOTE_CUSTOMER/SHIPMENT_CREATE: no existing record, staff always confirms the match. */
function useCustomerOptions(open: boolean) {
  const [customers, setCustomers] = useState<{ id: string; name: string }[] | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    api<{ id: string; name: string }[]>("operations/customers")
      .then((rows) => { if (active) setCustomers(rows); })
      .catch(() => { if (active) setCustomers([]); });
    return () => { active = false; };
  }, [open]);
  return customers;
}

function QuoteCustomerBody({ params, result, open, busy, set }: {
  params: Partial<QuoteCustomerParams>;
  result?: QuoteResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  const customers = useCustomerOptions(open);
  return (
    <div className="space-y-2">
      {params.option && <div className="rounded-lg border border-slate-100 p-2"><OptionLine option={params.option} /></div>}
      {params.customerNameHint && (
        <p className="text-xs text-slate-600">
          AI đọc được tên khách: <strong>{params.customerNameHint}</strong>
          {params.customerId ? " — đã khớp đúng một khách hàng." : " — chưa khớp khách hàng nào, chọn bên dưới."}
        </p>
      )}
      {open && (
        <FieldRow min="9rem">
          <Field label="Khách hàng">
            <Select value={params.customerId || ""} disabled={busy || !customers} onChange={(e) => set("customerId", e.target.value || null)}>
              <option value="">{customers ? "Chọn khách hàng" : "Đang tải…"}</option>
              {customers?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </Field>
          <Field label="Phụ thu (tuỳ chọn)">
            <Input inputMode="decimal" value={params.markup ?? ""} disabled={busy} placeholder="0" onChange={(e) => set("markup", e.target.value || undefined)} />
          </Field>
        </FieldRow>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã phát hành báo giá: {result.sellUnit} {result.currency}/đơn vị · tổng {result.total} {result.currency}.
        </p>
      )}
    </div>
  );
}

function ShipmentCreateBody({ params, result, open, busy, set }: {
  params: Partial<ShipmentCreateParams>;
  result?: ShipmentResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  const customers = useCustomerOptions(open);
  return (
    <div className="space-y-2">
      {params.customerNameHint && (
        <p className="text-xs text-slate-600">
          AI đọc được tên khách: <strong>{params.customerNameHint}</strong>
          {params.customerId ? " — đã khớp đúng một khách hàng." : " — chưa khớp khách hàng nào, chọn bên dưới."}
        </p>
      )}
      {open && (
        <>
          <FieldRow min="9rem">
            <Field label="Khách hàng">
              <Select value={params.customerId || ""} disabled={busy || !customers} onChange={(e) => set("customerId", e.target.value || null)}>
                <option value="">{customers ? "Chọn khách hàng" : "Đang tải…"}</option>
                {customers?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label="Mã tham chiếu">
              <Input value={params.reference || ""} disabled={busy} maxLength={200} onChange={(e) => set("reference", e.target.value)} />
            </Field>
          </FieldRow>
          <FieldRow min="9rem">
            <Field label="Cảng đi">
              <PortPicker value={params.polCode || ""} onCommit={(code) => set("polCode", code)} hideStatus disabled={busy} />
            </Field>
            <Field label="Cảng đến">
              <PortPicker value={params.podCode || ""} onCommit={(code) => set("podCode", code)} hideStatus disabled={busy} />
            </Field>
            <Field label="Số lượng cont dự kiến">
              <Input type="number" min={1} max={10000} value={params.expectedEquipmentCount ?? ""} disabled={busy}
                onChange={(e) => set("expectedEquipmentCount", e.target.value ? Number(e.target.value) : undefined)} />
            </Field>
          </FieldRow>
          <Field label="Hàng hoá">
            <Textarea rows={2} maxLength={4000} value={params.cargo || ""} disabled={busy} onChange={(e) => set("cargo", e.target.value)} />
          </Field>
        </>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã ghi nhận lô hàng: {result.reference}.
        </p>
      )}
    </div>
  );
}

function ShipmentUpdateBody({ params, result, open, busy, set }: {
  params: Partial<ShipmentUpdateParams>;
  result?: ShipmentUpdateResultSummary;
  open: boolean;
  busy: boolean;
  set: (field: string, value: unknown) => void;
}) {
  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-600">Áp dụng cho lô hàng đang mở trong cuộc trò chuyện này.</p>
      {open && (
        <>
          <FieldRow min="9rem">
            <Field label="Trạng thái">
              <Select value={params.status || ""} disabled={busy} onChange={(e) => set("status", e.target.value || undefined)}>
                <option value="">— giữ nguyên —</option>
                {SHIPMENT_UPDATE_STATUSES.map((s) => <option key={s} value={s}>{getLifecycleStatusMeta(s).labelVi}</option>)}
              </Select>
            </Field>
            <Field label="Số lượng cont dự kiến">
              <Input type="number" min={1} max={10000} value={params.expectedEquipmentCount ?? ""} disabled={busy}
                onChange={(e) => set("expectedEquipmentCount", e.target.value ? Number(e.target.value) : undefined)} />
            </Field>
          </FieldRow>
          <Field label="Hàng hoá">
            <Textarea rows={2} maxLength={4000} value={params.cargo || ""} disabled={busy} onChange={(e) => set("cargo", e.target.value)} />
          </Field>
          <Field label="Ghi chú">
            <Textarea rows={2} maxLength={2000} value={params.note || ""} disabled={busy} onChange={(e) => set("note", e.target.value)} placeholder="Mô tả ngắn đã sửa gì…" />
          </Field>
        </>
      )}
      {result && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden />
          Đã lưu lô hàng — trạng thái: {getLifecycleStatusMeta(result.status).labelVi}.
        </p>
      )}
    </div>
  );
}
