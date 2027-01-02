import type { ViewOptions } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { defaultOptions, resolveOptions } from "@web/views/options";
import { useWorkspace, useWorkspaceValue } from "@web/workspace/hooks";
import { useCallback, useMemo } from "react";

export type ViewSettings = {
  options: ViewOptions;
  /** Saves a change to the options. */
  change: (patch: Partial<ViewOptions>) => void;
  /** Goes back to the view's defaults. */
  reset: () => void;
  /** What the view shows before the user changes anything. */
  defaults: ViewOptions;
};

/**
 * The display options of a list (`inbox`, `project:<id>`, `filter:<id>`), saved per view.
 * `fallback` is used before the user changes anything (a saved filter's own options).
 */
export function useViewOptions(view: string, fallback?: ViewOptions): ViewSettings {
  const workspace = useWorkspace();
  const stored = useWorkspaceValue(
    ({ views }) => views.find((setting) => setting.id === view)?.options
  );
  const { run } = useUi();
  const defaults = useMemo(() => fallback ?? defaultOptions(view), [view, fallback]);
  const options = useMemo(() => resolveOptions(view, stored ?? defaults), [view, stored, defaults]);
  const change = useCallback(
    (patch: Partial<ViewOptions>) =>
      run(() => workspace.setViewOptions(view, { ...options, ...patch })),
    [run, workspace, view, options]
  );
  const reset = useCallback(
    () => run(() => workspace.setViewOptions(view, defaults)),
    [run, workspace, view, defaults]
  );
  return useMemo(() => ({ options, change, reset, defaults }), [options, change, reset, defaults]);
}
