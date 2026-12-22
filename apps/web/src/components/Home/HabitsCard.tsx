import { useUi } from "@web/components/Shell/ui";
import { SourceTag } from "@web/components/TaskRow/source";
import { TaskToggle } from "@web/components/TaskRow/TaskToggle";
import { dueLabel, shortTime } from "@web/views/dates";
import { todaySections } from "@web/views/select";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

/** Home's habits: the open tasks linked to Habits that are due; nothing without any. */
export function HabitsCard() {
  const { tasks } = useWorkspaceState();
  const { today, openTask } = useUi();
  const due = useMemo(() => {
    const sections = todaySections(tasks, today);
    return [...sections.overdue, ...sections.today].filter((task) =>
      task.links?.some((link) => link.app === "habits")
    );
  }, [tasks, today]);
  if (due.length === 0) return null;
  return (
    <section aria-label="Habits Due" className="side-card">
      <header>
        <h2>Habits Due</h2>
        <SourceTag app="habits" />
      </header>
      <ul className="side-list">
        {due.map((task) => (
          <li key={task.id}>
            <TaskToggle task={task} />
            <button
              type="button"
              className="min-w-0 flex-1 truncate rounded-sm text-left"
              onClick={() => openTask(task.id)}
            >
              {task.title}
            </button>
            {task.due && (
              <span className={`text-xs ${task.due.date < today ? "text-overdue" : "text-muted"}`}>
                {task.due.date === today
                  ? task.due.time && shortTime(task.due.time)
                  : dueLabel(task.due, today)}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
