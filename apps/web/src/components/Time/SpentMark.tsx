import type { Task } from "@taskies/wasm";
import { useSpentTime } from "@web/components/Time/useSpentTime";
import { estimateLabel, runningEntry, spentLabel } from "@web/views/time";
import { useWorkspaceValue } from "@web/workspace/hooks";
import { LuTimer } from "react-icons/lu";

/**
 * Time spent on a task (subtasks included) and its estimate, for task rows and board cards:
 * "1h 05m / 2h". Nothing when no time is logged, no estimate is set, and no timer runs.
 */
export function SpentMark({ task }: { task: Task }) {
  const spent = useSpentTime(task.id);
  const estimate = task.estimateMinutes;
  const running = useWorkspaceValue(({ timeEntries }) => runningEntry(timeEntries, task.id));
  if (!spent && estimate === undefined && !running) return null;
  const over = estimate !== undefined && spent > estimate * 60_000;
  const tone = running && running.pausedAt === null ? "text-accent-text" : "text-muted";
  return (
    <span className={`meta-mark ${over ? "text-overdue" : tone}`}>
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
  const spent = useSpentTime(task.id);
  const running = useWorkspaceValue(
    ({ timeEntries }) => runningEntry(timeEntries, task.id) !== undefined
  );
  return spent > 0 || task.estimateMinutes !== undefined || running;
}
