import { type Task, type TimeEntry, type TimeTotal, timeTotals } from "@taskies/wasm";
import { useWorkspaceState } from "@web/workspace/hooks";

const NONE: Record<string, TimeTotal> = {};

let cache: { tasks: Task[]; entries: TimeEntry[]; totals: Record<string, TimeTotal> } | null = null;

/**
 * Time per task id, subtasks rolled into their parents (the domain's `timeTotals`). Every row
 * of a list asks for it, so one result is kept until the tasks or entries change. Running
 * timers count up to the moment it was worked out.
 */
export function useTotals(): Record<string, TimeTotal> {
  const { tasks, timeEntries } = useWorkspaceState();
  if (timeEntries.length === 0) return NONE;
  if (cache?.tasks !== tasks || cache.entries !== timeEntries) {
    cache = { tasks, entries: timeEntries, totals: timeTotals(tasks, timeEntries, Date.now()) };
  }
  return cache.totals;
}
