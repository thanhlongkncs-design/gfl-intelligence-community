import { CopilotHistoryPanel } from "./CopilotHistoryPanel";
import { plannerDecisionSelection } from "@shared/intelligence";
import {
  operationalContextKey,
  operationalContextMatches,
  operationalContextTitle,
} from "@shared/operationalPresentation";
import type { OperationalCopilotRefs } from "@shared/operations";
import {
  isOptimizationPriority,
  type DemoFreightRateOffer,
  type OptimizationPriority,
  type PlannerSearchFilters,
  type ScheduleOption,
} from "@shared/types";
import React, { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  X,
  Settings2,
  History,
  Plus,
  Loader2,
  Maximize2,
  Minimize2,
  ChevronDown,
} from "lucide-react";
import { AiTile } from "./AiMark";
import { Button, Input, Select, Textarea } from "./ui";
import { useOverlay, useMobileOverlay } from "./useOverlay";
import { AIComposer } from "./AIComposer";
import { AiProposalCard } from "./AiProposalCard";
import { useCopilotConversations } from "../useCopilotConversations";
export interface CopilotPendingQuery {
  contextKey: string;
  text: string;
}
interface AICopilotSidebarProps {
  isOpen: boolean;
  recordOpenIntent?: number;
  operationalContext: OperationalCopilotRefs;
  onClose: () => void;
  onNavigate?: (href: string) => boolean;
  scope?: string;
  filters: PlannerSearchFilters;
  plannerPriority?: OptimizationPriority;
  schedules: ScheduleOption[];
  rateOffers?: DemoFreightRateOffer[];
  provenanceId?: string;
  pendingQuery?: CopilotPendingQuery | null;
  onPendingQueryHandled?: () => void;
  onActionSortSchedules: (p: OptimizationPriority) => void;
  onActionHighlightSchedule: (id: string) => void;
  onActionCompareSchedules: (ids: string[]) => void;
  onActionApplyBudgetFilter?: (n: number) => void;
  /** "Mở Planner" on a confirmed AI search card: show the same conditions in the Planner. */
  onOpenPlannerSearch?: (filters: PlannerSearchFilters) => void;
}
export function AICopilotSidebar(props: AICopilotSidebarProps) {
  const { isOpen, onClose, operationalContext, scope = "staff" } = props;
  const chat = useCopilotConversations(scope),
    { state, view } = chat;
  const [handledRecordIntent, setHandledRecordIntent] = useState(0);
  const [history, setHistory] = useState(false),
    [settings, setSettings] = useState(false),
    [extra, setExtra] = useState(false);
  const [focused, setFocused] = useState(false),
    [contextOpen, setContextOpen] = useState(false);
  const [rename, setRename] = useState(""),
    [renaming, setRenaming] = useState(false),
    [copiedMessageId, setCopied] = useState(""),
    [copyErrorMessageId, setCopyError] = useState("");
  const [effort, setEffort] = useState<"low" | "medium" | "high">(() => {
    try {
      const v = localStorage.getItem("gfl-ai-effort");
      if (v === "low" || v === "high") return v;
    } catch {}
    return "medium";
  });
  useEffect(() => {
    try {
      localStorage.setItem("gfl-ai-effort", effort);
    } catch {}
  }, [effort]);
  const copyText = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      setCopyError("");
    } catch {
      setCopyError(id);
    }
  };
  const composer = useRef<HTMLTextAreaElement>(null),
    nearBottom = useRef(true);
  const scroll = useRef<HTMLDivElement>(null),
    restored = useRef("");
  const mobile = useMobileOverlay();
  const panel = useOverlay(
    isOpen,
    () => {
      if (history) setHistory(false);
      else if (settings) setSettings(false);
      else if (extra) setExtra(false);
      else if (contextOpen) setContextOpen(false);
      else if (focused) setFocused(false);
      else onClose();
    },
    mobile || focused,
    '[aria-label="Mở Trợ lý GFL"]',
  );
  const key = operationalContextKey(operationalContext),
    activeKey = operationalContextKey(view?.thread.context || {});
  const sameContext = !!view && operationalContextMatches(operationalContext, view.thread.context);
  const proposalMatches = sameContext && key !== "{}";
  const openContext = async () => {
    const existing = [
      ...state.items,
      ...Object.values(state.views).map((item) => item.thread),
    ].find(
      (thread) =>
        !thread.archived && operationalContextMatches(operationalContext, thread.context),
    );
    if (existing) {
      await chat.open(existing.id);
      return existing.id;
    }
    return chat.create(operationalContext);
  };
  const newConversation = () => {
    setHistory(false);
    setRenaming(false);
    const empty = Object.values(state.views).find(
      (item) =>
        item.loaded &&
        !item.thread.archived &&
        operationalContextKey(item.thread.context) === "{}" &&
        !item.messages.length &&
        !item.thread.draft.text &&
        !item.thread.draft.customInput &&
        !item.thread.draft.attachmentIds.length &&
        !item.thread.draft.recovery,
    );
    if (empty?.thread.id === state.active) composer.current?.focus();
    else if (empty) void chat.open(empty.thread.id);
    else void chat.create();
  };
  useEffect(() => {
    const intent = props.recordOpenIntent || 0;
    if (
      !isOpen ||
      state.loading ||
      state.changing ||
      !intent ||
      intent === handledRecordIntent
    )
      return;
    setHandledRecordIntent(intent);
    // The record's "Ask GFL AI" button is an explicit context selection.
    // Merely navigating or opening the global launcher never changes threads.
    if (!sameContext || view?.thread.archived) void openContext();
  }, [props.recordOpenIntent, state.loading, state.changing, isOpen, key]);
  const pending = view?.messages.some((m) => m.status === "pending") || false;
  useEffect(() => {
    if (isOpen && view && scroll.current && restored.current !== state.active) {
      scroll.current.scrollTop = chat.getScroll(state.active);
      restored.current = state.active;
      nearBottom.current =
        scroll.current.scrollHeight -
          scroll.current.scrollTop -
          scroll.current.clientHeight <
        80;
    }
  }, [state.active, isOpen, Boolean(view)]);
  useEffect(() => {
    if (isOpen && view && !state.changing) composer.current?.focus();
  }, [state.active, isOpen, state.changing]);
  useEffect(() => {
    if (isOpen && nearBottom.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [
    view?.messages.at(-1)?.id,
    view?.messages.at(-1)?.text,
    view?.messages.at(-1)?.status,
    isOpen,
  ]);
  useEffect(() => {
    if (!isOpen) restored.current = "";
  }, [isOpen]);
  useEffect(() => {
    const query = props.pendingQuery;
    if (
      !query ||
      !isOpen ||
      state.loading ||
      state.changing ||
      (props.recordOpenIntent || 0) !== handledRecordIntent
    )
      return;
    props.onPendingQueryHandled?.();
    if (query.contextKey !== key) return;
    // Reuse the active source context when input is empty; never overwrite an unsent draft.
    const reusable =
      sameContext &&
      view &&
      !view.thread.archived &&
      !view.thread.draft.text &&
      !view.thread.draft.attachmentIds.length &&
      !view.thread.draft.recovery;
    if (reusable) chat.edit(state.active, { text: query.text });
    else
      void chat.create(operationalContext).then((id) => {
        if (id) chat.edit(id, { text: query.text });
      });
  }, [
    props.pendingQuery,
    isOpen,
    state.loading,
    state.changing,
    handledRecordIntent,
  ]);
  const send = () => {
    nearBottom.current = true;
    if (view)
      void chat.send(state.active, {
        effort,
        plannerPriority: props.plannerPriority,
        plannerSelection: props.plannerPriority
          ? plannerDecisionSelection(props.filters)
          : undefined,
      });
  };
  const action = (data: any) => {
    if (!view || !proposalMatches) return;
    if (
      data.uiActionType === "SORT_SCHEDULES" &&
      isOptimizationPriority(data.sortPriority)
    )
      props.onActionSortSchedules(data.sortPriority);
    if (
      data.uiActionType === "FILTER_BUDGET" &&
      typeof data.budgetLimitUsd === "number"
    )
      props.onActionApplyBudgetFilter?.(data.budgetLimitUsd);
    if (
      data.uiActionType === "HIGHLIGHT_SCHEDULE" &&
      props.schedules.some((s) => s.id === data.targetId)
    )
      props.onActionHighlightSchedule(data.targetId);
    if (
      data.uiActionType === "COMPARE_SCHEDULES" &&
      props.schedules.length >= 2
    )
      props.onActionCompareSchedules(
        props.schedules.slice(0, 3).map((s) => s.id),
      );
  };
  return (
    <>
      {isOpen && (mobile || focused) && (
        <div
          onClick={() => (focused && !mobile ? setFocused(false) : onClose())}
          className="fixed inset-0 bg-slate-900/25 z-30"
          aria-hidden="true"
        />
      )}
      <aside
        hidden={!isOpen}
        ref={panel as React.RefObject<HTMLElement>}
        tabIndex={-1}
        role={mobile || focused ? "dialog" : undefined}
        aria-modal={(mobile || focused) && isOpen ? true : undefined}
        aria-label="Trợ lý GFL"
        aria-busy={
          state.loading ||
          state.changing ||
          Boolean((props.recordOpenIntent || 0) !== handledRecordIntent)
        }
        data-focus-mode={focused || undefined}
        className={`${isOpen ? "flex" : "!hidden"} ${focused ? "fixed inset-0 sm:inset-4 lg:inset-6 z-40 sm:rounded-2xl sm:border max-w-6xl mx-auto shadow-2xl" : "fixed inset-y-0 right-0 z-40 w-full sm:w-[420px] lg:relative lg:w-[420px] xl:w-[460px] lg:z-10 border-l shadow-xl lg:shadow-none"} bg-white border-slate-200 min-h-0 flex-col shrink-0`}
      >
        <div className="flex min-h-12 shrink-0 items-center gap-2 border-b bg-ink-900 px-3 py-1.5 text-white sm:rounded-t-[inherit]">
          <AiTile size={40} />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">GFL AI</p>
          </div>
          <Button
            aria-label="Lịch sử hội thoại"
            aria-expanded={history}
            onClick={() => setHistory((v) => !v)}
            className="!p-2 text-white"
          >
            <History size={18} />
          </Button>
          <Button
            aria-label={focused ? "Thu gọn GFL AI" : "Mở rộng GFL AI"}
            aria-pressed={focused}
            onClick={() => {
              setFocused(!focused);
              setHistory(false);
            }}
            className="!p-2 !text-white aria-pressed:!bg-white/20 aria-pressed:!border-white/40"
          >
            {focused ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
          </Button>
          <Button
            aria-label="Cài đặt GFL AI"
            aria-expanded={settings}
            onClick={() => setSettings((v) => !v)}
            className="!p-2 text-white"
          >
            <Settings2 size={18} />
          </Button>
          <Button
            aria-label="Đóng Trợ lý GFL"
            onClick={onClose}
            className="!p-2 text-white"
          >
            <X size={18} />
          </Button>
        </div>
        {settings && (
          <div className="border-b p-3 text-xs space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">Cài đặt GFL AI</h2>
              <Button
                variant="secondary"
                aria-label="Đóng cài đặt GFL AI"
                onClick={() => setSettings(false)}
              >
                <X size={16} />
              </Button>
            </div>
            <label className="flex items-center justify-between gap-2">
              Chế độ suy luận
              <Select
                aria-label="Chế độ suy luận"
                value={effort}
                onChange={(e) => setEffort(e.target.value as typeof effort)}
              >
                <option value="low">Fast · Nhanh</option>
                <option value="medium">Balanced · Cân bằng</option>
                <option value="high">Deep · Chuyên sâu</option>
              </Select>
            </label>
            <p className="text-slate-500">
              Dịch vụ AI bên ngoài xử lý nội dung và tệp được cung cấp. GFL AI
              không tự gửi email hay thay đổi hồ sơ.
            </p>
          </div>
        )}
        {isOpen && history && (
          <CopilotHistoryPanel
            chat={chat}
            onClose={() => setHistory(false)}
            onNew={newConversation}
          />
        )}
        <div className="shrink-0 border-b px-3 py-2 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <Button
              variant="secondary"
              aria-label="Ngữ cảnh hội thoại"
              aria-expanded={contextOpen}
              onClick={() => setContextOpen(!contextOpen)}
              className="min-w-0 flex-1 !text-left !text-xs text-slate-600"
            >
              {view && activeKey !== "{}"
                ? `Đang hỏi về: ${operationalContextTitle(view.thread.context).replace(" đang xem", "")}`
                : "Hỏi chung · chưa chọn hồ sơ"}
              <ChevronDown size={12} className="inline ml-1" />
            </Button>
            <Button
              variant="secondary"
              aria-label="Hội thoại mới"
              onClick={newConversation}
            >
              <Plus size={16} />
            </Button>
          </div>
          {key !== "{}" && (!view || !proposalMatches) && (
            <Button
              variant="secondary"
              onClick={() => void openContext()}
              className="w-full !text-left"
            >
              Trao đổi hồ sơ này · {operationalContextTitle(operationalContext)}
            </Button>
          )}
          {contextOpen && view && (
            <div className="flex flex-wrap gap-2 text-slate-500">
              <Button
                variant="secondary"
                onClick={() => {
                  setRenaming((v) => !v);
                  setRename(view.thread.title);
                }}
              >
                Đổi tên
              </Button>
              <Button
                variant="secondary"
                onClick={() =>
                  void chat.manage(state.active, {
                    archived: !view.thread.archived,
                  })
                }
              >
                {view.thread.archived ? "Mở lại" : "Lưu trữ"}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  if (window.confirm("Xóa hội thoại và lịch sử tin nhắn này?"))
                    void chat.manage(state.active, null);
                }}
              >
                Xóa
              </Button>
            </div>
          )}
          {contextOpen && renaming && view && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void chat.manage(state.active, { title: rename });
                setRenaming(false);
              }}
              className="flex gap-2"
            >
              <Input
                aria-label="Tên hội thoại"
                value={rename}
                maxLength={200}
                onChange={(e) => setRename(e.target.value)}
              />
              <Button type="submit" disabled={!rename.trim()}>
                Lưu tên
              </Button>
            </form>
          )}
        </div>
        {state.error && (
          <div role="alert" className="px-3 py-2 text-xs text-red-700">
            {state.error}
            <Button
              onClick={() => {
                void chat.list();
                if (state.active) void chat.open(state.active);
              }}
            >
              Tải lại
            </Button>
          </div>
        )}
        <div
          ref={scroll}
          data-testid="copilot-messages"
          onScroll={(e) => {
            if (!isOpen) return;
            nearBottom.current =
              e.currentTarget.scrollHeight -
                e.currentTarget.scrollTop -
                e.currentTarget.clientHeight <
              80;
            if (view) chat.setScroll(state.active, e.currentTarget.scrollTop);
          }}
          className={`min-h-0 flex-1 overflow-y-auto bg-slate-50 p-3 space-y-3 ${focused ? "sm:px-8" : ""}`}
        >
          {!view && (
            <div className="py-8 text-sm text-slate-500">
              <p className="mb-3 font-semibold text-slate-800">
                Chào bạn, tôi là Trợ lý GFL.
              </p>
              <p>
                Trao đổi logistics, phân tích tệp hoặc soạn email tiếng Việt /
                English.
              </p>
              <Button
                variant="primary"
                className="mt-4"
                disabled={state.loading}
                onClick={newConversation}
              >
                Bắt đầu hội thoại
              </Button>
            </div>
          )}
          {view?.next && (
            <Button
              className="w-full"
              onClick={() => void chat.older(state.active)}
            >
              Tin nhắn trước
            </Button>
          )}
          {view?.messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex flex-col ${msg.sender === "user" ? "items-end" : "items-start"}`}
            >
              <div
                className={`min-w-0 max-w-[97%] rounded-xl px-3 py-3 text-sm leading-relaxed ${msg.sender === "user" ? "bg-primary-600 text-white" : "bg-white border border-slate-200 text-slate-800"}`}
              >
                {msg.status === "pending" ? (
                  <p role="status" className="flex items-center gap-2 text-xs">
                    <Loader2 size={14} className="animate-spin" />
                    GFL AI đang soạn trả lời…
                  </p>
                ) : msg.sender === "assistant" ? (
                  <>
                    <div className="break-words [overflow-wrap:anywhere] [&_p]:whitespace-pre-wrap [&_p]:mb-3 [&_p:last-child]:mb-0 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-1 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_a]:underline [&_a]:text-primary-700">
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          a: ({ children, href, title }) => (
                            <a
                              href={href}
                              title={title}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {children}
                            </a>
                          ),
                          img: ({ alt }) => (
                            <span>{alt || "Ảnh đính kèm"}</span>
                          ),
                          table: ({ children }) => (
                            <div className="my-3 max-w-full overflow-x-auto">
                              <table className="text-xs [&_td]:border [&_td]:p-2 [&_th]:border [&_th]:bg-slate-50 [&_th]:p-2">
                                {children}
                              </table>
                            </div>
                          ),
                          pre: ({ children }) => (
                            <div className="my-3 min-w-0 rounded-lg bg-slate-50 p-2">
                              <pre className="overflow-x-auto whitespace-pre-wrap text-xs">
                                {children}
                              </pre>
                              <button
                                type="button"
                                className="mt-2 text-xs text-primary-700"
                                onClick={(e) =>
                                  void copyText(
                                    e.currentTarget.parentElement?.querySelector(
                                      "code",
                                    )?.textContent || "",
                                    msg.id,
                                  )
                                }
                              >
                                Sao chép đoạn
                              </button>
                            </div>
                          ),
                        }}
                      >
                        {msg.text}
                      </ReactMarkdown>
                    </div>
                    {msg.proposal && (
                      <AiProposalCard
                        proposal={msg.proposal}
                        onChange={(p) => chat.setProposal(state.active, p)}
                        onOpenPlanner={
                          props.onOpenPlannerSearch &&
                          ((filters) => {
                            props.onOpenPlannerSearch!(filters);
                            if (mobile) onClose();
                            else setFocused(false);
                          })
                        }
                        onOpenWatch={
                          props.onNavigate &&
                          ((monitorId) => {
                            if (props.onNavigate!(`#monitor=${monitorId}`)) {
                              if (mobile) onClose();
                              else setFocused(false);
                            }
                          })
                        }
                        onOpenRequest={
                          props.onNavigate &&
                          ((requestId) => {
                            if (props.onNavigate!(`#request=${requestId}`)) {
                              if (mobile) onClose();
                              else setFocused(false);
                            }
                          })
                        }
                      />
                    )}
                    {typeof msg.response?.proposalNotice === "string" && (
                      <p className="mt-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
                        {msg.response.proposalNotice}
                      </p>
                    )}
                    {msg.status === "complete" && (
                      <Button
                        variant="secondary"
                        className="mt-2 !text-xs"
                        onClick={() => void copyText(msg.text, msg.id)}
                      >
                        {copiedMessageId === msg.id
                          ? "Đã sao chép"
                          : "Sao chép"}
                      </Button>
                    )}
                    {copyErrorMessageId === msg.id && (
                      <p role="status" className="text-xs">
                        Chưa sao chép được. Bạn có thể chọn văn bản để sao chép.
                      </p>
                    )}
                    {msg.response?.grounding?.replyOrigin === "records" && (
                      <p className="mt-2 text-xs text-slate-500">
                        GFL AI chưa khả dụng. Đây là thông tin từ hồ sơ đã lưu.
                      </p>
                    )}
                    {(msg.status === "failed" ||
                      msg.response?.grounding?.replyOrigin === "records") &&
                      msg.attempt < 2 && (
                        <Button
                          disabled={pending}
                          onClick={() => void chat.send(state.active, {}, msg)}
                        >
                          Thử lại GFL AI
                        </Button>
                      )}
                    {Array.isArray(msg.response?.grounding?.toolEvidence) && (
                      <details className="mt-2 text-xs text-slate-600">
                        <summary className="cursor-pointer py-1">Nguồn tra cứu</summary>
                        {msg.response.grounding.toolEvidence.map((result: {
                          tool: string; query: string; source: string; items: string[]; hasMore: boolean; unavailable?: boolean; stale?: boolean; rejected?: boolean; totalMatches?: number;
                        }, index: number) => (
                          <div key={`${result.tool}:${result.query}:${index}`} className="mt-1 break-words">
                            <p className="font-semibold">
                              {result.tool === "FIND_LOCATION" ? "Danh mục địa điểm hải quan" : result.tool === "FIND_SHIPMENT" ? "Hồ sơ lô hàng đã lưu" : "Hồ sơ nội bộ đã lưu"}
                              {result.source.endsWith(" · LIVE") ? " (LIVE)" : result.source.endsWith(" · TEST") ? " (TEST)" : ""}
                              {" · "}{result.query}
                            </p>
                            {result.items.length > 0 ? (
                              <ul className="ml-4 list-disc">
                                {result.items.map((item, index) => <li key={index}>{item}</li>)}
                              </ul>
                            ) : <p>{result.rejected ? "Không dùng được bằng chứng này." : result.unavailable ? "Chưa tra cứu được." : "Không có kết quả phù hợp."}</p>}
                            {result.stale && <p>Bằng chứng lưu sẵn đã quá hạn.</p>}
                            {result.hasMore && <p>{typeof result.totalMatches === "number"
                              ? `Hiển thị ${result.items.length} trong ${result.totalMatches} kết quả phù hợp.`
                              : "Còn kết quả khác. Thử dùng mã cụ thể hơn."}</p>}
                          </div>
                        ))}
                      </details>
                    )}
                    {Array.isArray(msg.response?.grounding?.navigation) &&
                      msg.response.grounding.navigation.length > 0 && (
                        <details className="mt-2 text-xs text-slate-500">
                          <summary className="cursor-pointer py-1">
                            Tham chiếu hồ sơ
                          </summary>
                          <nav
                            aria-label="Hồ sơ nguồn của câu trả lời"
                            className="mt-1 flex flex-wrap gap-2"
                          >
                            {msg.response.grounding.navigation
                              .slice(0, 5)
                              .filter(
                                (link: any) =>
                                  link &&
                                  typeof link.label === "string" &&
                                  typeof link.href === "string" &&
                                  /^#(?:(?:request|quote|shipment|monitor)=[a-f0-9-]{36}(?:&revision=[a-f0-9-]{36})?|carrierQuotations=1&carrierQuotation=[a-f0-9-]{36})$/i.test(
                                    link.href,
                                  ),
                              )
                              .map((link: any) => (
                                <a
                                  key={link.href}
                                  href={link.href}
                                  className="underline text-primary-700"
                                  onClick={(event) => {
                                    if (props.onNavigate) {
                                      event.preventDefault();
                                      if (props.onNavigate(link.href)) {
                                        if (mobile) onClose();
                                        else setFocused(false);
                                      }
                                    }
                                  }}
                                >
                                  {link.label}
                                </a>
                              ))}
                          </nav>
                        </details>
                      )}
                    {msg.status === "complete" &&
                      msg.response?.uiActionType &&
                      msg.response.uiActionType !== "NONE" &&
                      proposalMatches &&
                      activeKey !== "{}" && (
                        <Button
                          variant="secondary"
                          disabled={pending}
                          onClick={() => action(msg.response)}
                          className="mt-2 !text-xs"
                        >
                          Áp dụng hiển thị Planner
                        </Button>
                      )}
                  </>
                ) : (
                  <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                    {msg.text}
                  </div>
                )}
                {msg.attachmentIds.length > 0 && (
                  <ul className="mt-2 text-xs underline">
                    {msg.attachmentIds.map((id) => (
                      <li key={id}>
                        <a
                          href={`/api/ai/attachments/${id}${view.thread.context.rfqId ? "?rfqId=" + view.thread.context.rfqId : ""}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {msg.response?.sources?.find(
                            (source: any) => source.id === id,
                          )?.name || "Xem tệp nguồn"}
                        </a>
                        <Button
                          variant="secondary"
                          className="ml-2 !text-xs"
                          aria-label={`Dùng lại tệp ${msg.response?.sources?.find((source: any) => source.id === id)?.name || id}`}
                          disabled={
                            view.thread.archived ||
                            view.uploading ||
                            state.changing ||
                            view.thread.draft.attachmentIds.includes(id) ||
                            view.thread.draft.attachmentIds.length >= 4 ||
                            (pending && Boolean(view.thread.draft.recovery))
                          }
                          onClick={() => chat.reuseFile(state.active, id)}
                        >
                          Dùng lại tệp
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <time className="mt-1 px-1 text-[10px] text-slate-400">
                {new Date(msg.createdAt).toLocaleTimeString("vi-VN", {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
            </div>
          ))}
        </div>
        {view && (
          <div className="shrink-0 max-h-[45vh] overflow-y-auto border-t bg-white p-3 space-y-2">
            {view.error && (
              <div role="alert" className="text-xs text-red-700">
                {view.error}
                {view.conflict ? (
                  <Button
                    onClick={() => {
                      if (
                        window.confirm(
                          "Lưu bản nháp của bạn thay cho bản ở cửa sổ khác?",
                        )
                      )
                        void chat.resolveDraft(state.active);
                    }}
                  >
                    Lưu bản nháp của tôi
                  </Button>
                ) : (
                  <Button onClick={() => void chat.open(state.active)}>
                    Kiểm tra trạng thái / lưu lại
                  </Button>
                )}
              </div>
            )}
            {view.thread.draft.recovery && (
              <details
                className="rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs"
                open
              >
                <summary className="font-medium">
                  Tin trước chưa xác nhận đã lưu · nội dung được giữ
                </summary>
                <p className="my-2 whitespace-pre-wrap break-words">
                  {view.thread.draft.recovery.text ||
                    view.thread.draft.recovery.customInput ||
                    "Tin nhắn có tệp đính kèm"}
                </p>
                {view.thread.draft.recovery.attachmentIds.length > 0 && (
                  <p>
                    {view.thread.draft.recovery.attachmentIds.length} tệp đi
                    cùng tin trước.
                  </p>
                )}
                <p className="mb-2 text-slate-600">
                  Khôi phục để đổi chỗ với bản đang soạn. Không tin nào được tự
                  gửi lại.
                </p>
                <Button
                  disabled={pending}
                  onClick={() => chat.recoverDraft(state.active)}
                >
                  Khôi phục tin trước
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    if (window.confirm("Bỏ nội dung tin trước chưa gửi?"))
                      chat.edit(state.active, { recovery: undefined });
                  }}
                >
                  Bỏ tin trước
                </Button>
              </details>
            )}
            {view.thread.archived ? (
              <p className="text-xs text-slate-500">
                Hội thoại đã lưu trữ. Mở lại để tiếp tục.
              </p>
            ) : (
              <>
                {extra && (
                  <div className="flex justify-end">
                    <Button
                      variant="secondary"
                      aria-label="Đóng ngữ cảnh bổ sung"
                      onClick={() => setExtra(false)}
                    >
                      <X size={14} />
                    </Button>
                  </div>
                )}
                {extra && (
                  <Textarea
                    aria-label="Ngữ cảnh bổ sung"
                    disabled={
                      state.changing ||
                      (pending && Boolean(view.thread.draft.recovery))
                    }
                    rows={3}
                    maxLength={8000}
                    value={view.thread.draft.customInput}
                    onChange={(e) =>
                      chat.edit(state.active, { customInput: e.target.value })
                    }
                  />
                )}
                <AIComposer
                  inputRef={composer}
                  value={view.thread.draft.text}
                  onChange={(text) => chat.edit(state.active, { text })}
                  attachmentIds={view.thread.draft.attachmentIds}
                  onRemove={(id) =>
                    chat.edit(state.active, {
                      attachmentIds: view.thread.draft.attachmentIds.filter(
                        (i) => i !== id,
                      ),
                    })
                  }
                  onFiles={(files) => void chat.upload(state.active, files)}
                  uploading={view.uploading}
                  disabled={
                    state.changing ||
                    (pending && Boolean(view.thread.draft.recovery))
                  }
                  onSubmit={send}
                  submitDisabled={pending || view.conflict}
                  rfqId={view.thread.context.rfqId}
                  placeholder="Hỏi về lô hàng, hoặc hỏi bất kỳ vấn đề XNK, Incoterms, soạn email..."
                  rows={1}
                  actions={
                    <Button
                      type="button"
                      variant="secondary"
                      aria-expanded={extra}
                      onClick={() => setExtra((v) => !v)}
                      className="!text-xs min-h-10"
                    >
                      Thêm ngữ cảnh
                    </Button>
                  }
                />
                {pending && (
                  <p className="text-[11px] text-slate-500">
                    Bạn có thể tiếp tục soạn hoặc mở hội thoại khác; phản hồi sẽ
                    được lưu tại đây.
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
