import { createContext, useContext } from "react";

/** Compact rows (`true`) or comfortable ones; each list page provides its view's choice. */
export const DensityContext = createContext(false);

export function useCompact(): boolean {
  return useContext(DensityContext);
}
