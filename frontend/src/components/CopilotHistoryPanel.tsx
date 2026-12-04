import { Plus, X } from "lucide-react";
import { operationalContextTitle } from "@shared/operationalPresentation";
import type { useCopilotConversations } from "../useCopilotConversations";
import { Button } from "./ui";
import { useOverlay } from "./useOverlay";

/** Overlay over the transcript, using the existing conversation controller without new storage/state layers. */
export function CopilotHistoryPanel({
  chat,
  onClose,
  onNew,
}: {
  chat: ReturnType<typeof useCopilotConversations>;
  onClose: () => void;
  onNew: () => void;
}) {
  const archived = chat.state.archived;
  const panel = useOverlay(true, onClose, true);
  return (
    <section
      ref={panel}
      role="dialog"
      aria-modal="true"
      aria-label="Lịch sử hội thoại GFL AI"
      className="absolute inset-x-0 top-12 bottom-0 z-20 flex min-h-0 flex-col bg-white p-3 shadow-lg"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <h2 className="font-semibold text-sm">Lịch sử hội thoại</h2>
        <Button
          aria-label="Đóng lịch sử hội thoại"
          variant="secondary"
          onClick={onClose}
        >
          <X size={18} />
        </Button>
      </header>
      <div className="flex shrink-0 items-center justify-between gap-2 py-3">
        <Button
          variant="secondary"
          disabled={chat.state.changing}
          onClick={onNew}
          className="inline-flex items-center gap-1"
        >
          <Plus size={15} />
          Hội thoại mới
        </Button>
        <Button
          variant="secondary"
          onClick={() => {
            void chat.list(!archived);
          }}
        >
          {archived ? "Đang hoạt động" : "Đã lưu trữ"}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto space-y-1">
        {chat.state.loading && (
          <p role="status" className="text-xs text-slate-500">
            Đang tải hội thoại…
          </p>
        )}
        {!chat.state.loading && !chat.state.items.length && (
          <p className="py-4 text-sm text-slate-500">
            Chưa có hội thoại{archived ? " đã lưu trữ" : ""}.
          </p>
        )}
        {chat.state.items.map((thread) => (
          <div
            data-thread-id={thread.id}
            key={thread.id}
            className={`flex items-center gap-1 rounded-lg ${thread.id === chat.state.active ? "bg-primary-50" : "hover:bg-slate-50"}`}
          >
            <Button
              variant="secondary"
              aria-label={thread.title}
              aria-current={
                thread.id === chat.state.active ? "true" : undefined
              }
              disabled={chat.state.changing}
              className="min-w-0 flex-1 !text-left"
              onClick={() => {
                void chat.open(thread.id);
                onClose();
              }}
            >
              <span className="block truncate text-sm font-medium">
                {thread.title}
              </span>
              <span className="block truncate text-[11px] font-normal text-slate-500">
                {operationalContextTitle(thread.context)
                  .replace("đang xem", "đã gắn")
                  .replace("vừa tra cứu", "đã gắn")}
              </span>
            </Button>
            <Button
              variant="secondary"
              className="shrink-0 !p-2 text-slate-400 hover:text-red-700"
              aria-label={`Xóa hội thoại ${thread.title}`}
              onClick={() => {
                if (
                  window.confirm(
                    `Xóa hội thoại “${thread.title}” và lịch sử tin nhắn?`,
                  )
                )
                  void chat.manage(thread.id, null);
              }}
            >
              <X size={16} />
            </Button>
          </div>
        ))}
        {chat.state.next && (
          <Button
            variant="secondary"
            onClick={() => void chat.list(archived, true)}
          >
            Xem thêm hội thoại
          </Button>
        )}
      </div>
    </section>
  );
}
