import type { Task } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";
import { dueLabel } from "@web/views/dates";
import { dueTone, type Tone } from "@web/views/select";
import { useWorkspace } from "@web/workspace/hooks";
import { useEffect, useRef, useState } from "react";
import { LuCalendar, LuHash, LuInbox } from "react-icons/lu";

const TONE_CLASS: Record<Tone, string> = {
  overdue: "text-overdue",
  today: "text-today",
  later: "text-muted",
};

/** How long the tick shows before a completed task leaves the list. */
const TICK_MS = 280;

type TaskRowProps = {
  task: Task;
  /** The project's name, when the list mixes projects. */
  project?: { name: string; inbox: boolean };
};

function reducedMotion(): boolean {
  return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** One task: a round checkbox, the title, and its due date and project. */
export function TaskRow({ task, project }: TaskRowProps) {
  const workspace = useWorkspace();
  const { today, openTask, run } = useUi();
  const [ticking, setTicking] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const done = task.completedAt !== null;

  useEffect(() => () => clearTimeout(timer.current), []);

  const toggle = () => {
    if (ticking) return;
    if (done || reducedMotion()) {
      run(() => workspace.toggleTask(task.id));
      return;
    }
    setTicking(true);
    timer.current = setTimeout(() => {
      setTicking(false);
      run(() => workspace.toggleTask(task.id));
    }, TICK_MS);
  };

  return (
    <li className="group flex items-start gap-3 border-b border-line py-2.5">
      <TaskCheck
        title={task.title}
        checked={done}
        ticking={ticking}
        onToggle={toggle}
        className="mt-[3px]"
      />
      <button
        type="button"
        className="min-w-0 flex-1 rounded-sm text-left"
        onClick={() => openTask(task.id)}
      >
        <span
          className={`block text-sm leading-6 break-words ${done ? "text-muted line-through" : "text-fg"}`}
        >
          {task.title}
        </span>
        {task.notes && (
          <span className="block truncate text-xs leading-5 text-muted">{task.notes}</span>
        )}
        {(task.due || project) && (
          <span className="mt-0.5 flex items-center gap-3 text-xs leading-5">
            {task.due && (
              <span
                className={`inline-flex items-center gap-1 ${done ? "text-muted" : TONE_CLASS[dueTone(task, today)]}`}
              >
                <LuCalendar aria-hidden size={12} />
                {dueLabel(task.due, today)}
              </span>
            )}
            {project && (
              <span className="ml-auto inline-flex items-center gap-1 text-muted">
                {project.name}
                {project.inbox ? (
                  <LuInbox aria-hidden size={12} />
                ) : (
                  <LuHash aria-hidden size={12} />
                )}
              </span>
            )}
          </span>
        )}
      </button>
    </li>
  );
}
