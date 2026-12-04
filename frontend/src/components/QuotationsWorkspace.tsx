import type { QuoteOfferSelection } from "@shared/types";
import { CarrierQuotationHistory } from "./CarrierQuotationHistory";
import { describeSourceBasisVi } from "@shared/offerPricePresentation";
import { beforeNavigation } from "./navigation";
import { Button, Field, Input, Select, Tabs, Textarea, VisibilityFilter, ActionBar, DeleteRestoreButton } from "./ui";
import { getOfferValidity } from "@shared/shipmentInsights";
import React, { useEffect, useRef, useState } from "react";
import { api, setRecordVisibility } from "../api/operationsApi";
import type {
  Customer,
  Quotation,
  QuotationSummary,
  QuoteRevision,
  OperationalCopilotRefs,
} from "@shared/operations";
import { PageHeader, LoadingState, Notice, EmptyState } from "./ui";
/** Where a quote can be created: the recorded search and its customer context. */
export interface QuoteContext {
  searchId?: string;
  customers: Customer[];
  /** Customer of the linked RFQ: preselected and fixed. */
  customerId?: string;
  onOpen: () => void;
  onBeforeCreate?: () => boolean;
  onOpenCarrierQuotation?: (id: string) => void;
}

/**
 * "Tạo báo giá" on one priced option. The server re-derives the option and its
 * price from the recorded search (server-authoritative); the browser only names
 * the option and the customer. Without a linked RFQ a compact picker opens.
 */
export function CreateQuoteAction({
  context,
  scheduleId,
  priced,
  offerSelection,
  className = "",
}: {
  context?: QuoteContext;
  scheduleId: string;
  /** False for an option without a usable price: it cannot be quoted yet. */
  priced: boolean;
  offerSelection?: QuoteOfferSelection;
  className?: string;
}) {
  const [picking, setPicking] = useState(false),
    [customer, setCustomer] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    setPicking(false);
    setError("");
    setCustomer(context?.customerId || context?.customers[0]?.id || "");
  }, [context?.searchId, context?.customerId, scheduleId]);
  if (!context?.searchId || !priced) return null;
  const create = async (customerId: string) => {
    if (context?.onBeforeCreate && !context.onBeforeCreate()) return;
    setBusy(true);
    setError("");
    try {
      const q = await api<{ id: string }>("operations/quotes", "POST", {
        searchId: context.searchId,
        scheduleId,
        customerId,
        ...(offerSelection && { offerSelection }),
      });
      history.replaceState(null, "", `#quote=${q.id}`);
      context.onOpen();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`min-w-0 ${className}`} onClick={(e) => e.stopPropagation()}>
      {picking && !context.customerId ? (
        <div className="flex flex-wrap items-end gap-2" role="group" aria-label="Chọn khách hàng báo giá">
          <Field label="Khách hàng" className="min-w-[10rem] flex-1">
            <Select
              aria-label="Khách hàng báo giá"
              value={customer}
              onChange={(e) => setCustomer(e.target.value)}
            >
              {context.customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Button variant="secondary" type="button" className="h-10" disabled={busy} onClick={() => setPicking(false)}>
            Hủy
          </Button>
          <Button
            variant="primary"
            type="button"
            className="h-10"
            disabled={busy || !customer}
            onClick={() => void create(customer)}
          >
            Tạo bản nháp báo giá
          </Button>
        </div>
      ) : (
        <Button
          variant="primary"
          type="button"
          disabled={busy || (!context.customerId && !context.customers.length)}
          className="h-10 whitespace-nowrap"
          title={context.customerId ? "Khách hàng theo yêu cầu đang liên kết" : undefined}
          onClick={() => (context.customerId ? void create(context.customerId) : setPicking(true))}
        >
          Tạo báo giá gửi khách
        </Button>
      )}
      {error && (
        <div role="alert" className="mt-2">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
    </div>
  );
}
export function QuotationsWorkspace({
  onCopilot,
}: {
  onCopilot?: (refs: OperationalCopilotRefs, open?: boolean) => void;
} = {}) {
  const [rows, setRows] = useState<QuotationSummary[]>([]),
    [selected, setSelected] = useState<Quotation | null>(null),
    [revision, setRevision] = useState(0),
    [markup, setMarkup] = useState("0.00"),
    [notes, setNotes] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState("");
  const [hidden, setHidden] = useState(false);
  const [carrierHistory, setCarrierHistory] = useState(() => new URLSearchParams(location.hash.slice(1)).has("carrierQuotations"));
  const loadSeq = useRef(0);
  const load = async (id?: string, latestRevision = false) => {
    const seq=++loadSeq.current;
    const list = await api<QuotationSummary[]>(`operations/quotes?visibility=${hidden ? 'hidden' : 'visible'}`);
    if(seq!==loadSeq.current)return;
    setRows(list);
    const wanted =
      id ||
      new URLSearchParams(location.hash.slice(1)).get("quote") ||
      list[0]?.id;
    if (wanted) {
      const q = await api<Quotation>(`operations/quotes/${wanted}`);
      if(seq!==loadSeq.current)return;
      // A link to a record in the OTHER personal list (hidden vs visible) opens that list, so the label and
      // Restore/Hide action match where the record really is. The hash stays; the [hidden] effect reloads it.
      if(Boolean((q as any).hidden)!==hidden){setSelected(null);setHidden(Boolean((q as any).hidden));return;}
      const target = new URLSearchParams(location.hash.slice(1));
      const requestedRevision = !latestRevision && target.get('quote') === q.id ? target.get('revision') : null;
      const viewed = requestedRevision ? q.revisions.find(revision => revision.id === requestedRevision) : q.revisions[0];
      if (!viewed) { setSelected(null); throw new Error('Không tìm thấy phiên bản báo giá được liên kết. Chọn lại báo giá để đối chiếu.'); }
      setSelected(q);
      setRevision(viewed.revision);
      setMarkup(viewed.markup);
      setNotes(viewed.notes);
      if (!new URLSearchParams(location.hash.slice(1)).has('carrierQuotations')) history.replaceState(null, "", `#quote=${q.id}${requestedRevision ? "&revision=" + viewed.id : ""}`);
    } else setSelected(null);
  };
  useEffect(() => {
    void action(() => load(), false);
    const navigate=()=>{
      const params = new URLSearchParams(location.hash.slice(1));
      if (params.has('carrierQuotations')) { setCarrierHistory(true); return; }
      const id = params.get('quote');
      if (id) { setCarrierHistory(false); void action(()=>load(id),false); }
    };
    window.addEventListener('hashchange',navigate);
    return ()=>{++loadSeq.current;window.removeEventListener('hashchange',navigate);};
  }, [hidden]);
  const action = async (fn: () => Promise<unknown>, reload = true) => {
    setBusy(true);
    setError("");
    setFeedback("");
    try {
      await fn();
      if (reload) await load(selected?.id, true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const r = selected?.revisions.find(
      (v: QuoteRevision) => v.revision === revision,
    ),
    latest = r && selected && selected.revisions[0].id === r.id;
  useEffect(() => {
    onCopilot?.(!carrierHistory && r ? { quoteRevisionId: r.id } : {}, false);
  }, [selected?.id, r?.id, carrierHistory]);
  const dirty = Boolean(
    r && !r.issued_at && (markup !== r.markup || notes !== r.notes),
  );
  const discard = () => !dirty || confirm("Bỏ các thay đổi báo giá chưa lưu?");
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const navigate = (event: Event) => {
      if (dirty && !confirm("Bỏ các thay đổi báo giá chưa lưu?"))
        event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    window.addEventListener(beforeNavigation, navigate);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener(beforeNavigation, navigate);
    };
  }, [dirty]);
  const kindTabs = (
    <Tabs
      label="Loại báo giá"
      value={carrierHistory ? "carrier" : "customer"}
      items={[
        { id: "customer", label: "Báo giá khách hàng" },
        { id: "carrier", label: "Quotation hãng" },
      ]}
      onChange={(id) => {
        if (id === "carrier") {
          if (!discard()) return;
          setCarrierHistory(true);
          history.replaceState(null, "", "#carrierQuotations=1");
        } else {
          setCarrierHistory(false);
          history.replaceState(null, "", selected && r ? `#quote=${selected.id}&revision=${r.id}` : location.pathname);
        }
      }}
    />
  );
  if (carrierHistory) return <div className="gfl-workspace space-y-5">
    <PageHeader title="Quotation hãng" description="Xác nhận và trạng thái đã lưu. Xem lại không tạo yêu cầu mới." />
    {kindTabs}
    <CarrierQuotationHistory onCopilot={onCopilot} />
  </div>;
  return (
    <div className="gfl-workspace">
      <PageHeader
        title="Báo giá khách hàng"
        description="Bản nháp, phát hành thủ công và lịch sử phiên bản có nguồn."
        actions={
          <>
          <Button
            variant="secondary"
            onClick={() => {
              if (discard()) void action(() => load(selected?.id), false);
            }}
          >
            Tải lại báo giá
          </Button>
          </>
        }
      />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        {kindTabs}
        <VisibilityFilter hidden={hidden} disabled={busy} onChange={value=>{
            if (!discard()) return;
            history.replaceState(null,'',location.pathname+location.search);setSelected(null);setHidden(value);
          }} />
      </div>
      {error && (
        <div role="alert">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      {feedback && <p role="status">{feedback}</p>}
      {busy && <LoadingState />}
      {!rows.length && !busy && !error ? (
        <EmptyState
          title="Chưa có báo giá"
          description="Chọn một phương án trong Planner để lập báo giá."
        />
      ) : (
        <div className="gfl-list-detail">
          <nav className="space-y-2">
            {rows.map((q) => (
              <Button
                key={q.id}
                className="gfl-record"
                aria-current={selected?.id === q.id ? true : undefined}
                onClick={() => {
                  if (discard()) void action(() => load(q.id), false);
                }}
              >
                {q.customer_name}
                <span className="block text-xs">
                  {q.data_kind} · Phiên bản {q.revision} ·{" "}
                  {q.issued_at ? "Đã phát hành" : "Bản nháp"} ·{" "}
                  {q.calculation.total} {q.calculation.currency}
                </span>
              </Button>
            ))}
          </nav>
          {selected && r && (
            <section className="gfl-card space-y-4 min-w-0">
              <h2 className="font-semibold">
                {selected.evidence.customerName}
              </h2>
              <ActionBar
                end={
                  <DeleteRestoreButton hidden={hidden} disabled={busy} onClick={()=>{
                if (!discard()) return;
                void action(async()=>{
                  const at=location.hash,seq=loadSeq.current;
                  await setRecordVisibility('QUOTE',[selected.id],!hidden);
                  if(location.hash!==at || loadSeq.current!==seq)return;
                  history.replaceState(null,'',location.pathname+location.search);setSelected(null);await load();
                  setFeedback(hidden ? 'Đã khôi phục báo giá vào danh sách của bạn.' : 'Đã xóa báo giá khỏi danh sách của bạn; lịch sử và liên kết được giữ nguyên.');
                },false);
              }} />
                }
              >
              {onCopilot && (
                <Button
                  variant="ai"
                  type="button"
                  onClick={() => onCopilot({ quoteRevisionId: r.id })}
                >
                  Hỏi GFL AI về phiên bản này
                </Button>
              )}
              </ActionBar>
              <Notice tone="warning">
                {selected.data_kind} ·{" "}
                {selected.evidence.sourceMode === "LIVE"
                  ? "Nguồn LIVE — đối chiếu hạn giá"
                  : "Giá DEMO — không phải giá LIVE đã xác minh"}
                . {getOfferValidity(selected.evidence.offer).labelVi}. Hạn
                nguồn: {selected.evidence.validUntil || "Chưa xác định"}.{" "}
                {selected.evidence.warning}
                {describeSourceBasisVi(
                  selected.evidence.offer,
                  selected.evidence.equipmentType,
                ) && (
                  <span className="block mt-1" data-testid="quote-source-basis">
                    {describeSourceBasisVi(
                      selected.evidence.offer,
                      selected.evidence.equipmentType,
                    )}
                  </span>
                )}
              </Notice>
              <p className="text-sm break-words">
                {selected.evidence.schedule.pol.name} →{" "}
                {selected.evidence.schedule.pod.name} ·{" "}
                {selected.evidence.schedule.vesselName}
                {selected.evidence.rfqId && (
                  <>
                    {" "}
                    ·{" "}
                    <a
                      className="underline"
                      href={`/#request=${selected.evidence.rfqId}`}
                    >
                      Yêu cầu nguồn phiên bản {selected.evidence.rfqVersion}
                    </a>
                  </>
                )}
              </p>
              <details className="text-xs text-slate-500">
                <summary className="cursor-pointer py-2">
                  Hồ sơ nguồn · Chi tiết kỹ thuật
                </summary>
                <p className="break-all">Mã tra cứu: {selected.search_id}</p>
              </details>
              <details className="rounded-xl border border-slate-200 bg-white p-3">
                <summary className="cursor-pointer text-sm font-medium">Quotation hãng liên quan tới nguồn giá</summary>
                <div className="mt-3"><p className="mb-3 text-xs text-slate-500">Bằng chứng hãng được lưu riêng. VAS không tự cộng vào phép tính báo giá khách hàng.</p><CarrierQuotationHistory quoteId={selected.id} /></div>
              </details>
              <Field label="Phiên bản">
                <Select
                  aria-label="Phiên bản báo giá"
                  value={revision}
                  onChange={(e) => {
                    if (!discard()) return;
                    const v = selected.revisions.find(
                      (v: QuoteRevision) =>
                        v.revision === Number(e.target.value),
                    );
                    if (!v) return;
                    setRevision(v.revision);
                    history.replaceState(null, '', `#quote=${selected.id}&revision=${v.id}`);
                    setMarkup(v.markup);
                    setNotes(v.notes);
                  }}
                >
                  {selected.revisions.map((v: QuoteRevision) => (
                    <option key={v.id} value={v.revision}>
                      {v.revision} ·{" "}
                      {v.issued_at ? "Đã phát hành thủ công" : "Bản nháp"}
                    </option>
                  ))}
                </Select>
              </Field>
              <fieldset
                disabled={busy || Boolean(r.issued_at) || !latest}
                className="space-y-3"
              >
                <Field label={`Cộng thêm mỗi container (${r.calculation.currency})`}>
                  <Input
                    aria-label="Cộng thêm mỗi container"
                    className="block w-full"
                    inputMode="decimal"
                    value={markup}
                    onChange={(e) => setMarkup(e.target.value)}
                  />
                </Field>
                <Field label="Ghi chú / phạm vi">
                  <Textarea
                    aria-label="Ghi chú báo giá"
                    className="block w-full"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </Field>
                <Button
                  variant="secondary"
                  onClick={() =>
                    void action(() =>
                      api(`operations/quotes/${selected.id}/draft`, "PUT", {
                        version: r.version,
                        markup,
                        notes,
                      }),
                    )
                  }
                >
                  Lưu bản nháp
                </Button>
              </fieldset>
              <dl
                className="grid grid-cols-2 lg:grid-cols-5 gap-3 rounded-xl bg-slate-50 p-4 text-sm"
                data-testid="quote-total"
              >
                {[
                  [
                    "Giá nguồn / cont (chưa all-in)",
                    `${r.calculation.baseUnit} ${r.calculation.currency}`,
                  ],
                  ["Cộng thêm / cont", `${r.markup} ${r.calculation.currency}`],
                  [
                    "Giá bán / cont",
                    `${r.calculation.sellUnit} ${r.calculation.currency}`,
                  ],
                  ["Số lượng", `${r.calculation.quantity} cont`],
                  [
                    "Tổng báo giá",
                    `${r.calculation.total} ${r.calculation.currency}`,
                  ],
                ].map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-xs text-slate-500">{label}</dt>
                    <dd className="mt-1 font-semibold font-mono-tabular">
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>
              <div className="flex flex-wrap gap-2">
                {latest && !r.issued_at && (
                  <Button variant="primary" disabled={busy || markup !== r.markup || notes !== r.notes}
                    
                    onClick={() => {
                      if (
                        confirm(
                          "Ghi nhận phát hành thủ công phiên bản này? Nội dung sẽ được giữ nguyên trong lịch sử.",
                        )
                      )
                        void action(() =>
                          api(
                            `operations/quotes/${selected.id}/issue`,
                            "POST",
                            { version: r.version, revisionId: r.id },
                          ),
                        );
                    }}
                  >
                    Ghi nhận phát hành
                  </Button>
                )}
                {latest && r.issued_at && (
                  <Button
                    disabled={busy}
                    variant="secondary"
                    onClick={() =>
                      void action(() =>
                        api(`operations/quotes/${selected.id}/revise`, "POST", {
                          version: r.version,
                        }),
                      )
                    }
                  >
                    Tạo phiên bản mới
                  </Button>
                )}
                <Button
                  disabled={busy}
                  variant="secondary"
                  onClick={() =>
                    void action(async () => {
                      const result = await api<{ text: string }>(
                        `operations/quotes/${selected.id}/export/${r.revision}`,
                      );
                      await navigator.clipboard.writeText(result.text);
                      setFeedback("Đã sao chép báo giá.");
                    }, false)
                  }
                >
                  Sao chép báo giá
                </Button>
                <Button
                  disabled={busy}
                  variant="secondary"
                  onClick={() =>
                    void action(async () => {
                      const result = await api<{ text: string }>(
                        `operations/quotes/${selected.id}/export/${r.revision}`,
                      );
                      const url = URL.createObjectURL(
                        new Blob([result.text], {
                          type: "text/plain;charset=utf-8",
                        }),
                      );
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `GFL-${selected.id}-v${r.revision}.txt`;
                      a.click();
                      URL.revokeObjectURL(url);
                    }, false)
                  }
                >
                  Tải báo giá
                </Button>
              </div>
              <p className="text-xs text-slate-500">
                Ghi nhận thủ công; hệ thống chưa gửi email hoặc xác nhận với
                hãng tàu. Giá hiển thị được tính trên máy chủ sau khi lưu.
              </p>
              <details>
                <summary>Lịch sử thay đổi</summary>
                {selected.events.map((e: Quotation["events"][number]) => (
                  <p key={e.id} className="text-xs py-1">
                    {new Date(e.created_at).toLocaleString("vi-VN")} ·{" "}
                    {e.action} · {e.actor || "Dữ liệu TEST"} ·{" "}
                    {e.snapshot.calculation.total}{" "}
                    {e.snapshot.calculation.currency}
                  </p>
                ))}
              </details>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
