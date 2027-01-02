import type { SavedFilter } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { filterCounts } from "@web/views/filters";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

export function useFilterCounts(filters: SavedFilter[]) {
  const { projects, sections, labels, tasks, timeEntries } = useWorkspaceState();
  const { today } = useUi();
  return useMemo(
    () => filterCounts(filters, { projects, sections, labels, tasks, timeEntries }, today),
    [filters, projects, sections, labels, tasks, timeEntries, today]
  );
}
