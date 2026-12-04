import { useEffect, useRef, useState, type RefObject } from "react";
const stack: symbol[] = [];
/** Shared modal keyboard/focus lifecycle; docked panels remain non-modal. */
export function useOverlay(
  open: boolean,
  onClose: () => void,
  modal = true,
  returnFocusSelector?: string,
  returnFocusRef?: RefObject<HTMLElement | null>,
) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const node = ref.current;
    if (!node) return;
    const token = Symbol();
    if (modal) stack.push(token);
    const previous = document.activeElement as HTMLElement | null;
    const controls = () =>
      Array.from(
        node.querySelectorAll<HTMLElement>(
          'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]',
        ),
      ).filter((el) => el.getClientRects().length > 0);
    const frame = requestAnimationFrame(() => {
      if (modal && !node.contains(document.activeElement))
        (controls()[0] || node).focus();
    });
    const key = (event: KeyboardEvent) => {
      if (
        modal
          ? stack.at(-1) !== token
          : stack.length > 0 ||
            (!node.contains(document.activeElement) &&
              document.activeElement !== previous)
      )
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        close.current();
      }
      if (modal && event.key === "Tab") {
        const items = controls(),
          first = items[0],
          last = items.at(-1);
        if (!first) {
          event.preventDefault();
          node.focus();
          return;
        }
        if (
          event.shiftKey &&
          (document.activeElement === first ||
            !node.contains(document.activeElement))
        ) {
          event.preventDefault();
          last?.focus();
        } else if (
          !event.shiftKey &&
          (document.activeElement === last ||
            !node.contains(document.activeElement))
        ) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", key, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", key, true);
      const i = stack.indexOf(token);
      if (i >= 0) stack.splice(i, 1);
      const opener = returnFocusRef?.current;
      const target = opener?.isConnected ? opener :
        previous?.isConnected && previous !== document.body
          ? previous
          : returnFocusSelector
            ? document.querySelector<HTMLElement>(returnFocusSelector)
            : null;
      target?.focus();
    };
  }, [open, modal, returnFocusSelector, returnFocusRef]);
  return ref;
}
export function useMobileOverlay() {
  const [mobile, setMobile] = useState(
    () => !window.matchMedia("(min-width: 1024px)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(min-width: 1024px)"),
      update = () => setMobile(!media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return mobile;
}
