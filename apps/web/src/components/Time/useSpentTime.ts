import { type Task, type TimeEntry, type TimeTotal, timeTotals } from "@taskies/wasm";
import { useWorkspaceValue } from "@web/workspace/hooks";

const cache = new WeakMap<Task[], WeakMap<TimeEntry[], Record<string, TimeTotal>>>();

function spent(tasks: Task[], entries: TimeEntry[], id: string): number {
  if (entries.length === 0) return 0;
  let byEntries = cache.get(tasks);
  if (!byEntries) {
    byEntries = new WeakMap();
    cache.set(tasks, byEntries);
  }
  let totals = byEntries.get(entries);
  if (!totals) {
    totals = timeTotals(tasks, entries, Date.now());
    byEntries.set(entries, totals);
  }
  return totals[id]?.total ?? 0;
}

/** Time per task, including subtasks. All rows reuse the same calculation for a snapshot. */
export function useSpentTime(id: string): number {
  return useWorkspaceValue(({ tasks, timeEntries }) => spent(tasks, timeEntries, id));
}
