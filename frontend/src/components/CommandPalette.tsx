import { navigation as NAV } from "./navigation";
import { useOverlay } from "./useOverlay";
import { Button, Input } from "./ui";
/**
 * Ctrl+K quick command: natural-language route search (reuses the existing
 * parser `interpretUserConversation` on top of the current filters), quick
 * navigation, and "ask the AI assistant". Searching is an explicit user action.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Compass, Search } from "lucide-react";
import { AiTile } from "./AiMark";
import type { ModuleId, PlannerSearchFilters } from "@shared/types";
import { interpretUserConversation } from "@shared/intelligence";
import { portDisplayName } from "@shared/ports";

interface Command {
  id: string;
  icon: React.ReactNode;
  label: string;
  hint?: string;
  disabled?: boolean;
  run: () => void;
}

const fold = (t: string) =>
  t.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").toLowerCase();

export const CommandPalette: React.FC<{
  open: boolean;
  onClose: () => void;
  filters: PlannerSearchFilters;
  onSearch: (filters: PlannerSearchFilters) => void;
  onNavigate: (module: ModuleId) => void;
  onAskAi: (question: string) => void;
}> = ({ open, onClose, filters, onSearch, onNavigate, onAskAi }) => {
  const [text, setText] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setText("");
      setActive(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const commands = useMemo<Command[]>(() => {
    const q = text.trim();
    const list: Command[] = [];
    if (q) {
      const intent = interpretUserConversation(q, false, filters);
      const portName = (code: string) => portDisplayName(code) || code;
      if (intent.type === "COMPLETE_SEARCH") {
        const f: PlannerSearchFilters = {
          ...filters,
          ...intent.filters,
          isUsingDemoSnapshotDefaults: false,
        };
        list.push({
          id: "search",
          icon: <Search className="h-4 w-4" />,
          label: `Tìm phương án ${portName(f.polCode)} → ${portName(f.podCode)}`,
          hint: `ETD ${f.etdFrom || "—"} → ${f.etdTo || "—"}${f.latestEta ? ` · hạn ETA ${f.latestEta}` : ""} · tối đa ${f.maxTransshipments} chuyển tải`,
          run: () => onSearch(f),
        });
      } else if (intent.type === "MISSING_ORIGIN") {
        list.push({
          id: "missing",
          icon: <Search className="h-4 w-4" />,
          label: `Thiếu cảng đi cho tuyến đến ${portName(intent.podCode)}`,
          hint: 'Ví dụ: "Hải Phòng đi Hamburg 2x40HC tuần sau"',
          disabled: true,
          run: () => undefined,
        });
      }
    }
    const fq = fold(q);
    for (const n of NAV) {
      if (!fq || fold(n.label).includes(fq) || n.keywords.includes(fq)) {
        list.push({
          id: `nav-${n.id}`,
          icon: <Compass className="h-4 w-4" />,
          label: `Mở ${n.label}`,
          run: () => onNavigate(n.id),
        });
      }
    }
    // "Ask AI" always comes after a parsed search and matching screens.
    if (q) {
      list.push({
        id: "ask",
        icon: <AiTile size={24} className="!rounded-lg" />,
        label: `Hỏi Trợ lý AI: “${q}”`,
        hint: "Trả lời từ dữ liệu nội bộ đã đối chiếu và tài liệu đã duyệt",
        run: () => onAskAi(q),
      });
    }
    return list;
  }, [text, filters, onSearch, onNavigate, onAskAi]);

  const dialogRef = useOverlay(open, onClose);
  if (!open) return null;

  const runAt = (i: number) => {
    const cmd = commands[i];
    if (!cmd || cmd.disabled) return;
    cmd.run();
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-ink-950/40 px-4 pt-[12vh] backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        aria-modal="true"
        role="dialog"
        aria-label="Tìm nhanh"
        className="w-full max-w-xl max-h-[80dvh] overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-slate-100 px-4">
          <Search className="h-4 w-4 text-slate-400" />
          <Input
            ref={inputRef}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => Math.min(a + 1, commands.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(a - 1, 0));
              } else if (e.key === "Enter") runAt(active);
            }}
            placeholder='Ví dụ: "Hải Phòng đi Hamburg trước 5/12" hoặc "theo dõi"'
            className="h-12 min-w-0 flex-1 bg-transparent text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />
          <kbd className="rounded border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-400">
            Esc
          </kbd>
        </div>
        <ul className="max-h-80 overflow-y-auto p-1.5">
          {commands.map((c, i) => (
            <li key={c.id}>
              <Button
                type="button"
                disabled={c.disabled}
                onMouseEnter={() => setActive(i)}
                onClick={() => runAt(i)}
                className={`flex w-full items-start gap-3 rounded-xl px-3 py-2 text-left text-xs cursor-pointer disabled:cursor-default disabled:opacity-60 ${
                  i === active
                    ? "bg-primary-50 text-primary-900"
                    : "text-slate-700"
                }`}
              >
                <span
                  className={`mt-0.5 ${c.id === "ask" ? "text-brand-500" : "text-primary-600"}`}
                >
                  {c.icon}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">{c.label}</span>
                  {c.hint && (
                    <span className="block text-[11px] text-slate-500">
                      {c.hint}
                    </span>
                  )}
                </span>
                {i === active && !c.disabled && (
                  <ArrowRight className="mt-0.5 h-3.5 w-3.5 text-primary-500" />
                )}
              </Button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
};
