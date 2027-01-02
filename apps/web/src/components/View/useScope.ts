import type { ViewSettings } from "@web/components/View/useViewOptions";
import { useSyncValue } from "@web/sync/hooks";
import { NO_SCOPE, type Scope } from "@web/views/scope";
import { useMemo, useState } from "react";

/**
 * The filter bar's state of a page. What it narrows to lasts while the page is open; whether
 * completed tasks show is one of the view's stored options, as in the options menu.
 */
export function useScope(settings: ViewSettings): [Scope, (next: Scope) => void] {
  const [narrowed, setNarrowed] = useState(NO_SCOPE);
  const accounts = useSyncValue((state) => state.accounts);
  const { options, change } = settings;
  const completed = options.showCompleted;
  const selected = narrowed.accountId;
  const accountId =
    selected == null || accounts.some(({ id }) => id === selected) ? selected : undefined;
  const scope = useMemo(
    () => ({ ...narrowed, accountId, completed }),
    [narrowed, accountId, completed]
  );
  const set = (next: Scope) => {
    if (next.completed !== completed) change({ showCompleted: next.completed });
    setNarrowed(next);
  };
  return [scope, set];
}
