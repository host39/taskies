import { entryDuration } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { useNow } from "@web/components/Time/useNow";
import path from "@web/routes/path";
import { clockLabel } from "@web/views/time";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { LuPause, LuPlay, LuSquare } from "react-icons/lu";
import { Link } from "react-router-dom";

/**
 * The running timer in the sidebar or above the phone tabs, always in view: the task, its elapsed time (worked out from
 * the stored start once a second), pause or resume, and stop. With parallel timers it shows the
 * newest and links to the others on the time page.
 */
export function TimerPill() {
  const workspace = useWorkspace();
  const { tasks, timeEntries } = useWorkspaceState();
  const { run, openTask } = useUi();
  const timers = timeEntries.filter((entry) => entry.endedAt === null);
  const now = useNow(timers.length > 0);
  const entry = timers.at(-1);
  if (!entry) return null;
  const task = tasks.find((item) => item.id === entry.taskId);
  const title = task?.title ?? "Deleted task";
  const paused = entry.pausedAt !== null;
  const others = timers.length - 1;

  return (
    <section aria-label="Running timer" className="timer-pill">
      <span
        aria-hidden
        className={`size-2 shrink-0 rounded-full ${paused ? "bg-faint" : "animate-pulse bg-accent"}`}
      />
      <button
        type="button"
        className="min-w-0 flex-1 truncate rounded-sm text-left hover:underline"
        disabled={!task}
        onClick={() => task && openTask(task.id)}
        title={title}
      >
        <span className="sr-only">{paused ? "Paused timer on " : "Timer on "}</span>
        {title}
      </button>
      <span className="font-mono text-xs tabular-nums">
        <span className="sr-only">Elapsed </span>
        {clockLabel(entryDuration(entry, now))}
      </span>
      {paused ? (
        <button
          type="button"
          className="timer-button"
          aria-label="Resume timer"
          title="Resume timer"
          onClick={() => run(() => workspace.resumeTimer(entry.id))}
        >
          <LuPlay aria-hidden size={14} />
        </button>
      ) : (
        <button
          type="button"
          className="timer-button"
          aria-label="Pause timer"
          title="Pause timer"
          onClick={() => run(() => workspace.pauseTimer(entry.id))}
        >
          <LuPause aria-hidden size={14} />
        </button>
      )}
      <button
        type="button"
        className="timer-button"
        aria-label="Stop timer"
        title="Stop timer"
        onClick={() => run(() => workspace.stopTimer(entry.id))}
      >
        <LuSquare aria-hidden size={13} />
      </button>
      {others > 0 && (
        <Link to={path.time} className="text-xs text-muted hover:text-fg">
          +{others}
          <span className="sr-only"> more running</span>
        </Link>
      )}
    </section>
  );
}
