import { type Action, isTyping, match } from "@web/shortcuts";
import { useEffect, useRef } from "react";

/** How long `g` and `v` wait for their second key. */
const SEQUENCE_MS = 1500;

/**
 * Binds the global shortcuts. They pause while a dialog is open or a field has focus. They see a
 * key before the page does, so the second key of `g` or `v` never reaches a focused task row.
 */
export function useShortcuts(handle: (action: Action) => void): void {
  const handler = useRef(handle);
  handler.current = handle;

  useEffect(() => {
    let pending: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open], :popover-open")) return;
      const second = pending !== null;
      const result = match(event, pending, isTyping(event.target));
      clearTimeout(timer);
      pending = result.pending;
      if (pending) timer = setTimeout(() => (pending = null), SEQUENCE_MS);
      if (result.action || second) event.preventDefault();
      if (result.action) handler.current(result.action);
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKey, { capture: true });
    };
  }, []);
}
