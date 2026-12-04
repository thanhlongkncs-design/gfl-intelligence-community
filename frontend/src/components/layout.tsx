import React, { useId } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Button } from "./ui";
import { useOverlay } from "./useOverlay";

/**
 * Shared page primitives. They only name the existing `gfl-*` layout classes (index.css)
 * so every screen gets the same width rules, master-detail breakpoints and status colours.
 */
export const AppPage: React.FC<{
  children: React.ReactNode;
  className?: string;
  testId?: string;
}> = ({ children, className = "", testId }) => (
  <div className={`gfl-workspace ${className}`.trim()} data-testid={testId}>
    {children}
  </div>
);

/**
 * List | detail, plus an optional context rail that appears only when the container is
 * 1700px+ wide (so a docked Copilot or a laptop never loses space to it).
 */
export function ListDetail({
  list,
  detail,
  rail,
}: {
  list: React.ReactNode;
  detail: React.ReactNode;
  rail?: React.ReactNode;
}) {
  return (
    <div className="gfl-list-detail" data-rail={rail ? "1" : undefined}>
      {list}
      {detail}
      {rail ? <aside className="gfl-rail">{rail}</aside> : null}
    </div>
  );
}

export type Tone = "ok" | "warn" | "danger" | "info" | "neutral";

/** One status/tone chip for lists and headers (replaces ad-hoc coloured spans). */
export const StatusBadge: React.FC<{
  tone?: Tone;
  children: React.ReactNode;
  title?: string;
}> = ({ tone = "neutral", children, title }) => (
  <span className="gfl-badge" data-tone={tone} title={title}>
    {children}
  </span>
);


/** A viewport-level modal with stable header and a body that can own its scrolling or actions. */
export function ViewportDrawer({
  title, subtitle, open, onClose, closeLabel, returnFocusRef, children,
}: {
  title: string;
  subtitle?: string;
  open: boolean;
  onClose: () => void;
  closeLabel: string;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}) {
  const titleId = useId();
  const panel = useOverlay(open, onClose, true, undefined, returnFocusRef);
  if (!open) return null;
  return createPortal(
    <div className="gfl-drawer-backdrop" onClick={event => {
      event.stopPropagation();
      if (event.target === event.currentTarget) onClose();
    }}>
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} className="gfl-drawer">
        <header className="gfl-drawer-header">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-bold text-ink-900">{title}</h2>
            {subtitle && <p className="mt-0.5 break-words text-xs text-slate-600">{subtitle}</p>}
          </div>
          <Button type="button" variant="ghost" aria-label={closeLabel} onClick={onClose} className="size-10 shrink-0 justify-center !p-0">
            <X className="size-4" aria-hidden="true" />
          </Button>
        </header>
        <div className="gfl-drawer-content">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
