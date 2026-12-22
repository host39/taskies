import { useCallback, useSyncExternalStore } from "react";

/** Whether a media query matches; follows changes. `server` is the answer without a browser. */
export function useMedia(query: string, server = false): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = globalThis.matchMedia?.(query);
      list?.addEventListener("change", onChange);
      return () => list?.removeEventListener("change", onChange);
    },
    [query]
  );
  return useSyncExternalStore(
    subscribe,
    () => globalThis.matchMedia?.(query).matches ?? server,
    () => server
  );
}
