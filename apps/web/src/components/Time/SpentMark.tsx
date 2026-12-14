import type { Task } from "@taskies/wasm";
import { useTotals } from "@web/components/Time/useTotals";
import { estimateLabel, runningEntry, spentLabel } from "@web/views/time";
import { useWorkspaceState } from "@web/workspace/hooks";
import { LuTimer } from "react-icons/lu";

/**
 * Time spent on a task (subtasks included) and its estimate, for task rows and board cards:
 * "1h 05m / 2h". Nothing when no time is logged, no estimate is set, and no timer runs.
 */
export function SpentMark({ task }: { task: Task }) {
  const totals = useTotals();
  const { timeEntries } = useWorkspaceState();
  const shown = useSpentShown(task);
  const spent = totals[task.id]?.total ?? 0;
  const estimate = task.estimateMinutes;
  const running = runningEntry(timeEntries, task.id);
  if (!shown) return null;
  const over = estimate !== undefined && spent > estimate * 60_000;
  const tone = running && running.pausedAt === null ? "text-accent-text" : "text-muted";
  return (
    <span className={`inline-flex items-center gap-1 ${over ? "text-overdue" : tone}`}>
      <LuTimer aria-hidden size={12} />
      <span className="sr-only">{running ? "Timer running, time spent: " : "Time spent: "}</span>
      {spentLabel(spent)}
      {estimate !== undefined && (
        <>
          <span className="sr-only"> of an estimate of </span>
          <span aria-hidden>/</span>
          {estimateLabel(estimate)}
        </>
      )}
    </span>
  );
}

/** Whether `SpentMark` shows anything for the task: time logged, an estimate, or a timer. */
export function useSpentShown(task: Task): boolean {
  const totals = useTotals();
  const { timeEntries } = useWorkspaceState();
  return (
    (totals[task.id]?.total ?? 0) > 0 ||
    task.estimateMinutes !== undefined ||
    runningEntry(timeEntries, task.id) !== undefined
  );
}
