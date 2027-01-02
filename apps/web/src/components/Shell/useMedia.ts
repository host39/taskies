import { useCallback, useMemo, useSyncExternalStore } from "react";

/** Whether a media query matches; follows changes. `server` is the answer without a browser. */
export function useMedia(query: string, server = false): boolean {
  const media = useMemo(() => globalThis.matchMedia?.(query), [query]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      media?.addEventListener("change", onChange);
      return () => media?.removeEventListener("change", onChange);
    },
    [media]
  );
  return useSyncExternalStore(
    subscribe,
    () => media?.matches ?? server,
    () => server
  );
}
