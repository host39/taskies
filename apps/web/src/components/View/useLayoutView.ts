import type { ViewSettings } from "@web/components/View/useViewOptions";
import { boardOptions, isBoard } from "@web/views/board";
import { useSearchParams } from "react-router-dom";

export const LAYOUTS = ["list", "board", "calendar"] as const;
export type LayoutView = (typeof LAYOUTS)[number];

/**
 * How a page shows its tasks. List or board is stored with the view's options and syncs; the
 * calendar is a passing look at the same tasks, so it lives in the address (`?view=calendar`).
 */
export function useLayoutView(
  view: string,
  settings: ViewSettings
): [LayoutView, (next: LayoutView) => void] {
  const [params, setParams] = useSearchParams();
  const { options, change } = settings;
  const current =
    params.get("view") === "calendar" ? "calendar" : isBoard(view, options) ? "board" : "list";
  const show = (next: LayoutView) => {
    if (next === current) return;
    setParams(next === "calendar" ? { view: "calendar" } : {}, { replace: true });
    if (next !== "calendar" && next !== options.layout) {
      change({ layout: next, board: boardOptions(view, options) });
    }
  };
  return [current, show];
}
