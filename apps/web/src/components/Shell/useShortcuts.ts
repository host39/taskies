import { type Action, isTyping, match } from "@web/shortcuts";
import { useEffect, useRef } from "react";

/** How long `g` waits for its second key. */
const SEQUENCE_MS = 1500;

/** Binds the global shortcuts. They pause while a dialog is open or a field has focus. */
export function useShortcuts(handle: (action: Action) => void): void {
  const handler = useRef(handle);
  handler.current = handle;

  useEffect(() => {
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (event: KeyboardEvent) => {
      const dialogOpen = document.querySelector("dialog[open]") !== null;
      const typing = dialogOpen || isTyping(event.target);
      const result = match(event, pending, typing);
      clearTimeout(timer);
      pending = result.pending;
      if (pending) timer = setTimeout(() => (pending = false), SEQUENCE_MS);
      if (result.action) {
        event.preventDefault();
        handler.current(result.action);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
}
