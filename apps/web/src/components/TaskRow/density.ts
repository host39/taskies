import { createContext, useContext, useSyncExternalStore } from "react";

export type Density = "comfortable" | "compact";

const KEY = "taskies.density";
const listeners = new Set<() => void>();

function read(): Density {
  try {
    return globalThis.localStorage?.getItem(KEY) === "compact" ? "compact" : "comfortable";
  } catch {
    return "comfortable";
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Stores the density of every list on this device and shows it at once. */
export function saveDensity(density: Density): void {
  try {
    if (density === "compact") globalThis.localStorage?.setItem(KEY, density);
    else globalThis.localStorage?.removeItem(KEY);
  } catch {
    // Storage is blocked: the rows stay as they are.
  }
  for (const listener of listeners) listener();
}

/** The density of every list (Settings, "General"). */
export function useDensity(): Density {
  return useSyncExternalStore(subscribe, read, () => "comfortable");
}

/** Compact rows (`true`) in one list; each list page provides its view's choice. */
export const DensityContext = createContext(false);

/** Whether rows are compact: in this list, or in every list. */
export function useCompact(): boolean {
  const own = useContext(DensityContext);
  return useDensity() === "compact" || own;
}
