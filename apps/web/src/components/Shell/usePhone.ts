import { useSyncExternalStore } from "react";

/** Below the `md` breakpoint: the phone layout. */
const PHONE = "(max-width: 767px)";

function query(): MediaQueryList | undefined {
  return globalThis.matchMedia?.(PHONE);
}

function subscribe(onChange: () => void): () => void {
  const list = query();
  list?.addEventListener("change", onChange);
  return () => list?.removeEventListener("change", onChange);
}

/** True on a phone-sized screen; follows a resize or a rotation. Renders on a server as wide. */
export function usePhone(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? false,
    () => false
  );
}
