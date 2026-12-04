import React, { useEffect, useRef, useState } from "react";
import { Plus, Sparkles, ArrowRight, FileText } from "lucide-react";
import { Button, Field, Input, Select, Textarea, Notice, Pill } from "./ui";
import { PortPicker } from "./PortPicker";
import type { ExtractedEmailFields, SmartEmailRequest } from "@shared/types";
import { describeRouteProblem, isUsablePortCode, normalizeUnlocode } from "@shared/ports";
import { emptyEmailFields, formatViDate, suggestRfqSubject } from "@shared/intelligence";
import {
  resetChangedConfirmations,
  rfqReviewErrors,
  reviewedRfqConfirmations,
  type Confirmations,
  type OperationalRequest,
} from "@shared/operations";
import { beforeNavigation } from "./navigation";
import { AIComposer } from "./AIComposer";
import { uploadAiFile } from "../api/operationsApi";
import { analyzeEmailRequirements } from "../api/operationsApi";
export type RequestDerivedStatus = "MOI" | "CAN_KIEM_TRA" | "SAN_SANG";

export function getRequestDerivedStatus(
  req: SmartEmailRequest,
): RequestDerivedStatus {
  if (req.status === "UNANALYZED") {
    return "MOI";
  }
  const ext = req.extracted;
  // Directory or syntax-valid unverified codes both count; route identity must differ.
  const hasOrigin = isUsablePortCode(ext.originLocode);
  const hasDest = isUsablePortCode(ext.destinationLocode);
  const hasDate =
    (Boolean(ext.cargoReadyDate) &&
      ext.cargoReadyDate !== "Not provided" &&
      ext.cargoReadyDate !== "Chưa cung cấp") ||
    (Boolean(ext.etdFrom) &&
      ext.etdFrom !== "Not provided" &&
      ext.etdFrom !== "Chưa cung cấp");

  if (
    !hasOrigin ||
    !hasDest ||
    !hasDate ||
    describeRouteProblem(ext.originLocode, ext.destinationLocode)
  ) {
    return "CAN_KIEM_TRA";
  }
  return "SAN_SANG";
}

export function getMissingEssentialFields(req: SmartEmailRequest): {
  missingOrigin: boolean;
  missingDest: boolean;
  missingDates: boolean;
  sameRoute: boolean;
  messages: string[];
} {
  const ext = req.extracted;
  const missingOrigin = !isUsablePortCode(ext.originLocode);
  const missingDest = !isUsablePortCode(ext.destinationLocode);
  const sameRoute = Boolean(
    describeRouteProblem(ext.originLocode, ext.destinationLocode),
  );
  const missingDates =
    (!ext.cargoReadyDate ||
      ext.cargoReadyDate === "Not provided" ||
      ext.cargoReadyDate === "Chưa cung cấp") &&
    (!ext.etdFrom ||
      ext.etdFrom === "Not provided" ||
      ext.etdFrom === "Chưa cung cấp");

  const messages: string[] = [];
  if (missingOrigin) {
    messages.push("Thiếu cảng xuất hàng. Vui lòng bổ sung.");
  }
  if (missingDest) {
    messages.push("Thiếu cảng đích. Vui lòng bổ sung.");
  }
  if (missingDates) {
    messages.push(
      "Thiếu ngày hàng sẵn sàng hoặc ngày dự kiến đi. Vui lòng bổ sung.",
    );
  }
  if (sameRoute) {
    messages.push("Cảng đi và cảng đến đang trùng nhau. Vui lòng kiểm tra.");
  }

  return { missingOrigin, missingDest, missingDates, sameRoute, messages };
}

interface SmartRequestsWorkspaceProps {
  requests: SmartEmailRequest[];
  selectedRequestId: string;
  onSelectRequest: (id: string) => void;
  onUpdateRequest: (updated: SmartEmailRequest) => void;
  onCreateCustomRequest: (
    request: SmartEmailRequest,
    confirmations?: Confirmations,
  ) => Promise<SmartEmailRequest | void>;
  onSaveRequest?: (
    request: SmartEmailRequest,
    confirmations?: Confirmations,
  ) => Promise<SmartEmailRequest | void>;
  operational?: boolean;
  selectedCustomerName?: string;
  customerSelection?: React.ReactNode;
  /** Customers a saved request without one can be assigned to. */
  customers?: { id: string; name: string }[];
  busy?: boolean;
  onOpenPlanner: (request: SmartEmailRequest) => void;
  highlightMissingTrigger: number;
  externalAnalyzeTrigger: number;
  onDraftChange?: (dirty: boolean) => void;
}
const fieldLabels: Partial<Record<keyof ExtractedEmailFields, string>> = {
  originLocode: "Cảng đi",
  destinationLocode: "Cảng đến",
  equipment: "Loại cont",
  quantity: "Số lượng",
  cargoWeightKg: "Trọng lượng",
  cargoReadyDate: "Ngày hàng sẵn sàng",
  etdFrom: "Xác nhận ETD từ",
  etdTo: "Xác nhận ETD đến",
  latestEta: "Xác nhận hạn ETA",
  commodity: "Hàng hóa",
  serviceMode: "Xác nhận điều kiện",
  maxTransshipments: "Chuyển tải",
  priority: "Ưu tiên",
  isHazardous: "Đã kiểm tra DG",
  imoClass: "Xác nhận IMO",
  unNumber: "Xác nhận UN",
};
const shown = (value?: string) =>
  !value || value === "Not provided" || value === "Chưa cung cấp" ? "" : value;
const priorities = [
  ["SHORTEST_TRANSIT", "Thời gian vận chuyển ngắn nhất"],
  ["EARLIEST_ETD", "Khởi hành sớm nhất"],
  ["EARLIEST_ETA", "Đến sớm nhất"],
  ["FEWEST_TRANSSHIPMENTS", "Ít chuyển tải nhất"],
  ["LOWEST_PRICE", "Giá tốt nhất"],
  ["BEST_BALANCE", "Cân bằng giá & ETA"],
];

/** One editor for new email drafts and persisted RFQs; analysis never commits or searches. */
export const SmartRequestsWorkspace: React.FC<SmartRequestsWorkspaceProps> = (
  props,
) => {
  const [draft, setDraft] = useState<SmartEmailRequest | null>(null);
  const [query, setQuery] = useState("");
  const [method, setMethod] = useState<"auto" | "deterministic">("auto");
  const [sourceOpen, setSourceOpen] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [uploading,setUploading]=useState(false);
  const uploadGeneration=useRef(0);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [analysisFailed, setAnalysisFailed] = useState(false);
  const [reviewAttempted, setReviewAttempted] = useState(false);
  const editor = useRef<HTMLDivElement>(null);
  const emailInput = useRef<HTMLTextAreaElement>(null);
  const subjectEdited = useRef(false);
  const savingNow = useRef(false);
  const savedForNavigation = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const revision = useRef(0);
  const request =
    draft ||
    props.requests.find((r) => r.id === props.selectedRequestId) ||
    (!props.selectedRequestId ? props.requests[0] : undefined);
  const routeProblem = request
    ? describeRouteProblem(
        request.extracted.originLocode,
        request.extracted.destinationLocode,
      )
    : undefined;
  const selectedId = request?.id;
  const latestRequest = useRef(request);
  latestRequest.current = request;
  const cancelled = () => {
    revision.current++;
    controller.current?.abort();
    setAnalyzing(false);
  };
  useEffect(() => {
    cancelled();
    uploadGeneration.current++;setUploading(false);
    setMessage("");
    setError("");
    setReviewAttempted(false);
    setAnalysisFailed(false);
    subjectEdited.current = !draft && Boolean(request?.subject);
    setSourceOpen(true);
    if (draft) emailInput.current?.focus();
    return () => {
      revision.current++;uploadGeneration.current++;
      controller.current?.abort();
    };
  }, [selectedId]);
  useEffect(() => {
    props.onDraftChange?.(Boolean(draft));
    return () => props.onDraftChange?.(false);
  }, [Boolean(draft)]);
  useEffect(() => {
    const guard = (e: Event) => {
      if (savedForNavigation.current) return;
      if (savingNow.current) { e.preventDefault(); return; }
      if (!draft) return;
      if (!window.confirm("Bỏ bản nháp chưa lưu?")) e.preventDefault();
    };
    const unload = (e: BeforeUnloadEvent) => {
      if (!draft && !savingNow.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener(beforeNavigation, guard);
    window.addEventListener("beforeunload", unload);
    return () => {
      window.removeEventListener(beforeNavigation, guard);
      window.removeEventListener("beforeunload", unload);
    };
  }, [Boolean(draft)]);
  const confirmations =
    (request as OperationalRequest | undefined)?.confirmations || {};
  const commitLocal = (next: SmartEmailRequest) => {
    savedForNavigation.current = false;
    latestRequest.current = next;
    if (draft) setDraft(next);
    else props.onUpdateRequest(next);
  };
  const change = (next: SmartEmailRequest) => {
    if (!request) return;
    cancelled();
    setMessage("");
    setError("");
    savedForNavigation.current = false;
    setAnalysisFailed(false);
    const sourceChanged = request.emailBody !== next.emailBody || JSON.stringify(request.attachmentIds||[])!==JSON.stringify(next.attachmentIds||[]);
    if (sourceChanged) {
      next = {
        ...next,
        subject: subjectEdited.current ? next.subject : suggestRfqSubject(next.emailBody),
        status: "UNANALYZED",
        extracted: { ...next.extracted, analysis: undefined },
        highlights: [],
      };
    }
    commitLocal({
      ...next,
      confirmations: resetChangedConfirmations(
        confirmations,
        request.extracted,
        next.extracted,
        sourceChanged,
      ),
    } as OperationalRequest);
  };
  const field = (key: keyof ExtractedEmailFields, value: string) => {
    if (request)
      change({ ...request, extracted: { ...request.extracted, [key]: value } });
  };
  const uploadFiles=async(files:File[])=>{
    const target=latestRequest.current,gen=++uploadGeneration.current;
    if(!target||uploading||(target.attachmentIds?.length||0)+files.length>4)return;
    setUploading(true);setError('');
    try {for(const file of files){const uploaded=await uploadAiFile(file),active=latestRequest.current;
      if(gen!==uploadGeneration.current||active?.id!==target.id)return;
      change({...active,attachmentIds:[...(active.attachmentIds||[]),uploaded.id]});
    }}catch(e){if(gen===uploadGeneration.current)setError(e instanceof Error?e.message:'Chưa tải được tệp.');}
    finally{if(gen===uploadGeneration.current)setUploading(false);}
  };
  const analyze = async () => {
    if (!request || (!request.emailBody.trim()&&!request.attachmentIds?.length) || analyzing || uploading) return;
    if (
      request.extracted.analysis &&
      !window.confirm(
        "Phân tích lại sẽ thay thế các thông tin đang rà soát. Tiếp tục?",
      )
    )
      return;
    cancelled();
    const current = ++revision.current;
    const abort = new AbortController();
    controller.current = abort;
    setAnalyzing(true);
    setAnalysisFailed(false);
    setError("");
    setMessage("");
    try {
      const result = await analyzeEmailRequirements(
        request.emailBody,
        method,
        abort.signal,
        {attachmentIds:request.attachmentIds||[],rfqId:draft?undefined:request.id},
      );
      const active = latestRequest.current;
      if (current !== revision.current || active?.id !== request.id || active.emailBody !== request.emailBody)
        return;
      commitLocal({
        ...active,
        ...result,
        subject: subjectEdited.current ? active.subject : suggestRfqSubject(request.emailBody, result.extracted),
        status: "ANALYZED",
        confirmations: {},
      } as OperationalRequest);
      setMessage(
        "Đã phân tích. Rà soát thông tin trước khi xác nhận và mở Planner.",
      );
    } catch (e) {
      if (
        current === revision.current &&
        latestRequest.current?.id === request.id &&
        !abort.signal.aborted
      ) {
        setAnalysisFailed(true);
        setError(e instanceof Error ? e.message : "Chưa phân tích được email.");
      }
    } finally {
      if (current === revision.current) setAnalyzing(false);
    }
  };
  useEffect(() => {
    if (props.externalAnalyzeTrigger > 0) void analyze();
  }, [props.externalAnalyzeTrigger]);
  useEffect(() => {
    if (props.highlightMissingTrigger > 0 && request)
      setError(getMissingEssentialFields(request).messages.join(" "));
  }, [props.highlightMissingTrigger]);
  const save = async (reviewed: boolean) => {
    if (!request || savingNow.current || analyzing || uploading) return;
    setError('');
    // The customer is optional: a request can be saved now and assigned later (before quoting).
    // A PortPicker may reject a typed alias/code and retain its last committed value.
    // Never attest that old value while the control still reports an edit error.
    for (const key of ['originLocode','destinationLocode'] as const) {
      const input = editor.current?.querySelector<HTMLInputElement>(`#rfq-${key}`);
      if (input && (input.dataset.portEditInvalid === 'true' || normalizeUnlocode(input.value) !== request.extracted[key])) {
        setError('Kiểm tra mã cảng vừa nhập: chọn từ gợi ý hoặc nhập mã 5 ký tự rồi nhấn Enter trước khi lưu.');
        input.focus();
        return;
      }
    }
    if (reviewed) {
      setReviewAttempted(true);
      const errors = rfqReviewErrors(request.extracted);
      const first = Object.keys(errors)[0];
      if (first) {
        const target = editor.current?.querySelector<HTMLElement>(`[data-review-field="${first}"] input, [data-review-field="${first}"] select, [data-review-field="${first}"] textarea`);
        target?.closest('details')?.setAttribute('open', '');
        target?.focus();
        return;
      }
    }
    const savingRevision=revision.current;
    savingNow.current = true;
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const desired = reviewed ? reviewedRfqConfirmations(request.extracted, confirmations) : undefined;
      const next = {
        ...request,
        subject: request.subject.trim() || suggestRfqSubject(request.emailBody, request.extracted),
        status: reviewed ? ("SAVED" as const) : request.status,
      };
      let saved: SmartEmailRequest | void;
      if (draft) {
        saved = await props.onCreateCustomRequest(next, desired);
        if(savingRevision!==revision.current)return;
        setDraft(null);
      } else saved = await props.onSaveRequest?.(next, desired);
      if(savingRevision!==revision.current)return;
      if (reviewed) {
        if (!saved) throw new Error('Chưa nhận được yêu cầu đã lưu. Vui lòng thử lại.');
        savedForNavigation.current = true;
        props.onOpenPlanner(saved);
        return;
      }
      setMessage("Đã lưu bản nháp.");
      setReviewAttempted(false);
    } catch (e) {
      if(savingRevision===revision.current)setError(e instanceof Error ? e.message : "Không thể lưu yêu cầu.");
    } finally {
      savingNow.current = false;
      setSaving(false);
    }
  };
  const hasReview =
    request &&
    (request.status !== "UNANALYZED" ||
      !draft ||
      Object.entries(request.extracted).some(
        ([key, value]) =>
          ![
            "customerName",
            "originRaw",
            "destinationRaw",
            "cargoWeightBasis",
            "analysis",
          ].includes(key) &&
          typeof value === "string" &&
          shown(value),
      ));
  const blocked = Boolean(props.busy || saving || uploading);
  const newRequest = () => {
    if (savingNow.current) return;
    if (draft && !window.confirm("Bỏ bản nháp chưa lưu để tạo yêu cầu khác?"))
      return;
    cancelled();
    setError("");
    setMessage("");
    subjectEdited.current = false;
    savedForNavigation.current = false;
    setSourceOpen(true);
    setReviewAttempted(false);
    setDraft({
      id: crypto.randomUUID(),
      referenceCode: "Bản nháp mới",
      senderEmail: "",
      senderName: "",
      companyName: props.selectedCustomerName || "",
      receivedAt: new Date().toISOString(),
      subject: "",
      emailBody: "",
      status: "UNANALYZED",
      isCustom: true,
      extracted: emptyEmailFields(),
      highlights: [],
      confirmations: {},
    } as SmartEmailRequest & { confirmations: Confirmations });
  };
  const select = (id: string) => {
    if (savingNow.current) return;
    if (draft && !window.confirm("Bỏ bản nháp chưa lưu?")) return;
    cancelled();
    setDraft(null);
    props.onSelectRequest(id);
  };
  const evidence = (key: keyof ExtractedEmailFields) => {
    const item = request?.extracted.analysis?.evidence.find(
      (e) => e.field === key,
    );
    if (!item) return null;
    const corrected = request?.extracted[key] !== item.value;
    const fileSource = request?.extracted.analysis?.sources?.find(source=>source.text.includes(item.quote));
    return (
      <details className="mt-1 text-xs text-slate-500">
        <summary className="cursor-pointer">
          {item.certainty === "UNCERTAIN"
            ? "Chưa rõ · xem nguồn"
            : corrected
              ? "Đã chỉnh sửa · xem nguồn"
              : item.certainty === "INFERRED"
                ? "Đối chiếu tên trong email"
                : fileSource ? `Nguồn tệp · ${fileSource.name}` : "Bằng chứng từ email"}
        </summary>
        <blockquote className="mt-1 border-l-2 border-slate-200 pl-2 whitespace-pre-wrap break-words">
          {item.quote}
        </blockquote>
        {fileSource&&<a className="inline-block mt-1 underline text-primary-700" href={`/api/ai/attachments/${fileSource.id}${draft?'':'?rfqId='+request!.id}`} target="_blank" rel="noopener noreferrer">Đối chiếu tệp gốc · nhận dạng có thể chưa chính xác</a>}
      </details>
    );
  };
  const validation = request && reviewAttempted ? rfqReviewErrors(request.extracted) : {};
  const reviewField = (
    key: keyof Confirmations,
    label: string,
    control: React.ReactElement,
  ) => (
    <div key={key} data-review-field={key}>
      <Field label={label} error={validation[key]}>{control}</Field>
      {["cargoReadyDate", "etdFrom", "etdTo", "latestEta"].includes(key) &&
        shown(request?.extracted[key]) && (
          <span className="text-xs text-slate-500">
            {formatViDate(request?.extracted[key])}
          </span>
        )}
      {evidence(key)}
    </div>
  );
  const inputField = (key: keyof Confirmations, label: string, type = "text") =>
    reviewField(
      key,
      label,
      <Input
        aria-label={label}
        type={type}
        value={shown(request?.extracted[key] as string)}
        disabled={blocked}
        min={
          type === "number" ? (key === "maxTransshipments" ? 0 : 1) : undefined
        }
        max={key === "quantity" ? 20 : undefined}
        maxLength={key === "commodity" ? 2000 : 80}
        onChange={(e) => field(key, e.target.value)}
      />,
    );
  return (
    <section className="gfl-workspace pt-3" aria-label="Email Intelligence">
      <div className="flex flex-wrap justify-between gap-3 mb-4 items-center">
        <div>
          <h2 className="text-lg font-semibold">Email → Yêu cầu vận chuyển</h2>
          <p className="text-sm text-slate-500">
            Phân tích, rà soát và lưu trước khi mở Planner.
          </p>
        </div>
      </div>
      <div className="grid gap-4 xl:grid-cols-[260px_minmax(0,1fr)]">
        <aside
          className="gfl-card !p-3 min-w-0 space-y-2 self-start"
          aria-label="Danh sách yêu cầu"
        >
          <Input
            aria-label="Tìm yêu cầu"
            placeholder="Tìm yêu cầu…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="max-h-48 xl:max-h-[75vh] overflow-auto space-y-1">
            {props.requests
              .filter((r) =>
                `${r.subject} ${r.companyName}`
                  .toLowerCase()
                  .includes(query.toLowerCase()),
              )
              .map((r) => (
                <button
                  type="button"
                  key={r.id}
                  aria-pressed={!draft && selectedId === r.id}
                  onClick={() => select(r.id)}
                  disabled={blocked}
                  className={`w-full text-left p-3 rounded-lg break-words ${!draft && selectedId === r.id ? "bg-brand-50 text-brand-800" : "hover:bg-slate-50"}`}
                >
                  <span className="block font-semibold text-sm">
                    {r.subject}
                  </span>
                  <span className="text-xs text-slate-500">
                    {r.companyName || "Chưa gán khách hàng"} · {r.referenceCode}
                  </span>
                </button>
              ))}
            {!props.requests.length && (
              <p className="text-sm text-slate-500 p-2">
                Chưa có yêu cầu trong danh sách này. Chọn “Thêm yêu cầu” để nhập email hoặc thông tin thủ công.
              </p>
            )}
          </div>
        </aside>
        {request ? (
          <div ref={editor} className="gfl-card min-w-0 space-y-5" key={request.id} aria-busy={saving || analyzing}>
            <div className="flex flex-wrap justify-between gap-2 items-center">
              <span className="text-xs text-slate-500">
                {draft
                  ? "Bản nháp chưa lưu"
                  : `${request.referenceCode} · ${request.companyName || "Chưa gán khách hàng"}`}
              </span>
              <Button className="inline-flex items-center justify-center gap-2 whitespace-nowrap min-h-11" variant="secondary" onClick={newRequest} disabled={blocked}><Plus size={16} className="shrink-0" /> Thêm yêu cầu</Button>
            </div>
            {draft && props.customerSelection ? props.customerSelection : !draft && !(request as { customerId?: string | null }).customerId && props.customers ? (
              <Field label="Khách hàng" hint="Yêu cầu chưa gán khách. Có thể gán bây giờ hoặc khi lập báo giá.">
                <Select
                  value=""
                  disabled={blocked}
                  onChange={(e) => {
                    const customer = props.customers!.find((c) => c.id === e.target.value);
                    if (customer) change({ ...request, customerId: customer.id, companyName: customer.name } as SmartEmailRequest);
                  }}
                >
                  <option value="">Chưa gán khách hàng</option>
                  {props.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </Select>
              </Field>
            ) : <p className="text-sm">
              Khách hàng:{" "}
              <strong>
                {draft
                  ? props.selectedCustomerName ||
                    "Chưa gán khách hàng (gán sau)"
                  : request.companyName}
              </strong>
            </p>}
            <details
              open={sourceOpen}
              onToggle={(e) => setSourceOpen(e.currentTarget.open)}
            >
              <summary className="cursor-pointer text-sm font-semibold mb-2">
                Email nguồn · chỉnh sửa
              </summary>
              <Field label="Nội dung email">
                <AIComposer inputRef={emailInput} label="Nội dung email"
                  placeholder="Ví dụ: Nhờ kiểm tra lịch tàu từ Hải Phòng đi Hamburg…" rows={6} maxLength={30000}
                  value={request.emailBody} onChange={text=>change({...request,emailBody:text})}
                  attachmentIds={request.attachmentIds||[]} uploading={uploading} disabled={Boolean(props.busy||saving)}
                  rfqId={draft?undefined:request.id}
                  onRemove={id=>change({...request,attachmentIds:(request.attachmentIds||[]).filter(file=>file!==id)})}
                  onFiles={files=>void uploadFiles(files)}/>

              </Field>
            </details>
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] items-end">
              <Select
                aria-label="Cách phân tích"
                value={method}
                onChange={(e) => setMethod(e.target.value as typeof method)}
                disabled={analyzing || blocked}
                className="min-h-11 w-full"
              >
                <option value="auto">GFL AI</option>
                <option value="deterministic">
                  Chỉ dùng quy tắc (không gọi AI)
                </option>
              </Select>
              <Button
                variant="primary"
                className="inline-flex items-center justify-center gap-2 min-h-11 whitespace-nowrap"
                disabled={blocked || analyzing || (!request.emailBody.trim()&&!request.attachmentIds?.length)}
                onClick={() => void analyze()}
              >
                <Sparkles size={16} className="shrink-0" />
                {analyzing ? "Đang phân tích…" : "Phân tích yêu cầu"}
              </Button>
            </div>
            {request.extracted.analysis && !analysisFailed && <div role="status"><Pill tone={request.extracted.analysis.provider === 'deterministic' ? 'neutral' : 'brand'}>
              {request.extracted.analysis.provider !== 'deterministic' ? 'Đã phân tích bằng GFL AI' :
                request.extracted.analysis.fallback || request.extracted.analysis.warnings.some(w => w.startsWith('AI chưa khả dụng')) ? 'GFL AI chưa khả dụng · đã dùng quy tắc' : 'Đã phân tích theo quy tắc'}
            </Pill></div>}
            {error && (
              <div role="alert">
                <Notice tone="danger" action={analysisFailed ? <Button disabled={analyzing || blocked} onClick={() => void analyze()}>Thử phân tích lại</Button> : undefined}>{error}</Notice>
              </div>
            )}
            {message && (
              <p role="status" className="text-sm text-emerald-700">
                {message}
              </p>
            )}
            <Field label="Tiêu đề yêu cầu" hint="Tự gợi ý từ email; bạn có thể chỉnh sửa.">
              <Input aria-label="Tiêu đề yêu cầu" placeholder="VD: Xin lịch tàu 2x40HC Hải Phòng đi Hamburg" maxLength={500} value={request.subject} disabled={blocked}
                onChange={e => {subjectEdited.current = true; setError(''); commitLocal({...request,subject:e.target.value});}} />
            </Field>
            {!hasReview && <Button variant="secondary" disabled={blocked || analyzing} onClick={() => change({...request,status:'ANALYZED'})}>Nhập thông tin thủ công</Button>}
            {hasReview && request.status === "UNANALYZED" && (
              <p className="text-xs text-amber-800">
                Email đã thay đổi. Phân tích lại hoặc rà soát các thông tin
                trước khi xác nhận.
              </p>
            )}
            {request.extracted.analysis?.warnings.map((w) => (
              <p key={w} className="text-xs text-amber-800">
                {w}
              </p>
            ))}
            {request.extracted.analysis?.sources?.map(source=><details key={source.id} className="rounded-lg border border-slate-200 p-3 text-xs">
              <summary className="cursor-pointer font-medium">Nguồn tệp · {source.name}</summary>
              <a className="mt-2 inline-block text-primary-700 underline" href={`/api/ai/attachments/${source.id}${draft?'':'?rfqId='+request.id}`} target="_blank" rel="noopener noreferrer">Mở tệp gốc để đối chiếu</a>
              <p className="my-2 text-slate-500">Trích đoạn do GFL AI đọc; chưa phải xác nhận của nhân viên. Nội dung không rõ cần đối chiếu bản gốc.</p>
              <p className="whitespace-pre-wrap break-words">{source.text||'Chưa đọc được tệp. Nhập thủ công hoặc thử lại GFL AI.'}</p>
            </details>)}
            {hasReview && (
              <section
                aria-label="Rà soát thông tin"
                className="space-y-4 border-t border-slate-100 pt-4"
              >
                <div>
                  <h3 className="font-semibold">Rà soát thông tin</h3>
                  <p className="text-xs text-slate-500">
                    Kiểm tra và chỉnh sửa các giá trị bên dưới. Thông tin chưa rõ giữ trống; phân tích chưa phải xác nhận của nhân viên.
                  </p>
                </div>
                {(request as OperationalRequest).demoShiftDays !==
                  undefined && (
                  <p
                    data-testid="rfq-demo-timeline"
                    className="text-xs text-slate-500"
                  >
                    Dữ liệu TEST · dịch +
                    {(request as OperationalRequest).demoShiftDays} ngày cho
                    lịch mô phỏng; email nguồn giữ nguyên.
                  </p>
                )}
                <div className="grid gap-4 sm:grid-cols-2">
                  {reviewField(
                    "originLocode",
                    "Cảng đi (POL)",
                    <PortPicker
                      id="rfq-originLocode"
                      aria-label="Cảng đi (POL)"
                      value={request.extracted.originLocode}
                      disabled={blocked}
                      onCommit={(v) => field("originLocode", v)}
                    />,
                  )}
                  {reviewField(
                    "destinationLocode",
                    "Cảng đến (POD)",
                    <PortPicker
                      id="rfq-destinationLocode"
                      aria-label="Cảng đến (POD)"
                      value={request.extracted.destinationLocode}
                      disabled={blocked}
                      validationError={routeProblem}
                      onCommit={(v) => field("destinationLocode", v)}
                    />,
                  )}
                  {reviewField(
                    "equipment",
                    "Loại container",
                    <Select
                      aria-label="Loại container"
                      value={shown(request.extracted.equipment)}
                      disabled={blocked}
                      onChange={(e) => field("equipment", e.target.value)}
                    >
                      <option value="">Chưa xác định</option>
                      {["20GP", "40GP", "40HC"].map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </Select>,
                  )}
                  {inputField("quantity", "Số lượng container", "number")}
                  {inputField(
                    "cargoWeightKg",
                    "Trọng lượng cả bì (kg)",
                    "number",
                  )}
                  <Field label="Phạm vi trọng lượng" hint="Tổng lô hoặc chưa rõ phạm vi sẽ không được tự chia đều cho nhiều container.">
                    <Select
                      aria-label="Phạm vi trọng lượng"
                      value={
                        request.extracted.cargoWeightBasis ??
                        (request.extracted.cargoWeightKg ? "PER_CONTAINER" : "")
                      }
                      disabled={blocked}
                      onChange={(e) =>
                        field("cargoWeightBasis", e.target.value)
                      }
                    >
                      <option value="">Chưa xác định</option>
                      <option value="UNSPECIFIED">
                        Email chưa nêu phạm vi
                      </option>
                      <option value="PER_CONTAINER">Mỗi container</option>
                      <option value="TOTAL">Tổng lô hàng</option>
                    </Select>
                  </Field>
                </div>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  {inputField(
                    "cargoReadyDate",
                    "Ngày hàng sẵn sàng (CRD)",
                    "date",
                  )}
                  {inputField("etdFrom", "ETD dự kiến từ", "date")}
                  {inputField("etdTo", "ETD đến ngày", "date")}
                  {inputField("latestEta", "ETA muộn nhất", "date")}
                </div>
                {reviewField(
                  "commodity",
                  "Mô tả hàng hóa / Yêu cầu thêm",
                  <Textarea
                    aria-label="Mô tả hàng hóa / Yêu cầu thêm"
                    rows={2}
                    maxLength={2000}
                    value={shown(request.extracted.commodity)}
                    disabled={blocked}
                    onChange={(e) => field("commodity", e.target.value)}
                  />,
                )}
                <div className="grid gap-4 sm:grid-cols-3">
                  {reviewField(
                    "isHazardous",
                    "Trạng thái DG",
                    <Select
                      aria-label="Trạng thái DG"
                      value={request.extracted.isHazardous || ""}
                      disabled={blocked}
                      onChange={(e) => field("isHazardous", e.target.value)}
                    >
                      <option value="">Chưa xác định</option>
                      <option value="NO">Không phải hàng nguy hiểm</option>
                      <option value="YES">Hàng nguy hiểm</option>
                    </Select>,
                  )}
                  {(request.extracted.isHazardous === "YES" ||
                    request.extracted.imoClass ||
                    request.extracted.unNumber) && (
                    <>
                      {inputField("imoClass", "IMO Class")}
                      {inputField("unNumber", "UN Number")}
                    </>
                  )}
                </div>
                <details>
                  <summary className="cursor-pointer text-sm font-semibold">
                    Điều kiện bổ sung
                  </summary>
                  <div className="grid gap-4 sm:grid-cols-2 mt-3">
                    {reviewField(
                      "serviceMode",
                      "Điều kiện vận chuyển",
                      <Select
                        aria-label="Điều kiện vận chuyển"
                        value={shown(request.extracted.serviceMode)}
                        onChange={(e) => field("serviceMode", e.target.value)}
                        disabled={blocked}
                      >
                        <option value="">Chưa xác định</option>
                        {["CY/CY", "CY/SD", "SD/CY", "SD/SD"].map((v) => (
                          <option key={v}>{v}</option>
                        ))}
                      </Select>,
                    )}
                    {inputField(
                      "maxTransshipments",
                      "Chuyển tải tối đa",
                      "number",
                    )}
                    {reviewField(
                      "priority",
                      "Tiêu chí ưu tiên",
                      <Select
                        aria-label="Tiêu chí ưu tiên"
                        value={shown(request.extracted.priority)}
                        onChange={(e) => field("priority", e.target.value)}
                        disabled={blocked}
                      >
                        <option value="">Chưa xác định</option>
                        {priorities.map(([v, l]) => (
                          <option key={v} value={v}>
                            {l}
                          </option>
                        ))}
                      </Select>,
                    )}
                  </div>
                </details>
              </section>
            )}
            {Object.keys(validation).length > 0 && <div role="alert"><Notice tone="danger"><p>Bổ sung thông tin trước khi mở Planner:</p><ul className="list-disc pl-5">{Object.entries(validation).map(([key,value]) => <li key={key}>{fieldLabels[key as keyof Confirmations]}: {value}</li>)}</ul></Notice></div>}
            <div className="border-t border-slate-100 pt-4 space-y-3">
              {hasReview && <p className="text-xs text-slate-600">Bấm “Xác nhận & mở Planner” xác nhận tuyến, số lượng, hàng hóa và thời gian đã rà soát. Mục trống hoặc chưa rõ vẫn chưa xác nhận. Chỉ mở Planner; tìm kiếm tại đó mới yêu cầu dữ liệu từ hãng.</p>}
              <div className="flex flex-wrap gap-2">
              {hasReview && (
                <Button
                  variant="primary"
                  className="inline-flex items-center justify-center gap-2 whitespace-nowrap min-h-11 w-full sm:w-auto"
                  disabled={blocked || analyzing || Boolean(routeProblem)}
                  onClick={() => void save(true)}
                >
                  {saving ? 'Đang lưu…' : 'Xác nhận & mở Planner'} <ArrowRight size={16} className="shrink-0" />
                </Button>
              )}
              <Button variant="secondary" className="inline-flex items-center justify-center gap-2 whitespace-nowrap min-h-11"
                disabled={blocked || analyzing} onClick={() => void save(false)}>
                <FileText size={16} className="shrink-0" /> Lưu bản nháp
              </Button>
              {draft && (
                <Button
                  disabled={blocked}
                  onClick={() => {
                    if (window.confirm("Bỏ bản nháp chưa lưu?")) {
                      cancelled();
                      setDraft(null);
                    }
                  }}
                >
                  Hủy
                </Button>
              )}
              </div>
            </div>
          </div>
        ) : (
          <div className="gfl-card space-y-3">
            <h3 className="font-semibold">Bắt đầu từ email của khách hàng</h3>
            <p className="text-sm text-slate-500">Dán email, phân tích rồi rà soát trước khi mở Planner. Bạn có thể lưu bản nháp để tiếp tục sau.</p>
            <Button className="inline-flex items-center justify-center gap-2 whitespace-nowrap min-h-11" variant="primary" onClick={newRequest} disabled={blocked}><Plus size={16} className="shrink-0" /> Thêm yêu cầu</Button>
          </div>
        )}
      </div>
    </section>
  );
};
