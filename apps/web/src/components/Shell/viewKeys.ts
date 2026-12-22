// What `v` then a letter does (list, board, calendar, week, month, year). Every view switch on
// the page registers itself and answers the letters it has; elsewhere the keys do nothing.

import type { ViewKey } from "@web/shortcuts";
import { useEffect, useRef } from "react";

type Handler = (key: ViewKey) => void;

const handlers = new Set<Handler>();

/** Switches the open page's view, when it has that view. */
export function switchView(key: ViewKey): void {
  for (const handler of [...handlers]) handler(key);
}

/** Registers a view switch while it is mounted. */
export function useViewKeys(handle: Handler): void {
  const latest = useRef(handle);
  latest.current = handle;
  useEffect(() => {
    const handler: Handler = (key) => latest.current(key);
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  }, []);
}
