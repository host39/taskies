import type { Task, TaskPatch } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";
import { shortTime } from "@web/views/dates";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useId, useState } from "react";
import { LuTrash2, LuX } from "react-icons/lu";

type TaskDetailProps = {
  /** The open task's id, or `null` when the panel is closed. */
  taskId: string | null;
  onClose: () => void;
};

/** The task panel: title, notes, due date and time, project, complete, and delete. */
export function TaskDetail({ taskId, onClose }: TaskDetailProps) {
  const { tasks } = useWorkspaceState();
  const task = taskId ? tasks.find((item) => item.id === taskId) : undefined;

  return (
    <Dialog
      open={task !== undefined}
      onClose={onClose}
      label="Task details"
      className="detail-sheet"
    >
      {task && <Editor key={task.id} task={task} onClose={onClose} />}
    </Dialog>
  );
}

function Editor({ task, onClose }: { task: Task; onClose: () => void }) {
  const workspace = useWorkspace();
  const { projects } = useWorkspaceState();
  const { run } = useUi();
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const ids = { notes: useId(), date: useId(), time: useId(), project: useId() };
  const done = task.completedAt !== null;

  const save = (patch: TaskPatch) => run(() => workspace.updateTask(task.id, patch));

  const saveTitle = async () => {
    const trimmed = title.trim();
    if (!trimmed) {
      setTitle(task.title);
      return;
    }
    if (trimmed !== task.title) {
      if (!(await save({ title: trimmed }))) setTitle(task.title);
    }
  };

  const remove = async () => {
    onClose();
    await run(() => workspace.deleteTask(task.id));
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <h2 className="text-sm font-semibold text-muted">Task details</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close task details"
          onClick={onClose}
          data-autofocus
        >
          <LuX aria-hidden size={18} />
        </button>
      </div>
      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5">
        <div className="flex items-start gap-3">
          <TaskCheck
            title={task.title}
            checked={done}
            onToggle={() => run(() => workspace.toggleTask(task.id))}
            className="mt-2.5"
          />
          <textarea
            aria-label="Task name"
            rows={1}
            className={`field-sizing-content min-h-9 w-full resize-none rounded-md bg-transparent px-1 py-1 text-lg font-semibold text-fg focus:bg-hover focus-visible:outline-none ${done ? "text-muted line-through" : ""}`}
            value={title}
            maxLength={500}
            onChange={(event) => setTitle(event.target.value.replace(/\n/g, " "))}
            onBlur={saveTitle}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
          />
        </div>

        <div>
          <label htmlFor={ids.notes} className="field-label">
            Notes
          </label>
          <textarea
            id={ids.notes}
            rows={4}
            placeholder="Add notes"
            className="text-field field-sizing-content min-h-24 resize-y"
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            onBlur={() => {
              if (notes !== task.notes) save({ notes });
            }}
          />
        </div>

        <div>
          <span className="field-label" id={`${ids.date}-label`}>
            Due date
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={ids.date} className="sr-only">
              Date
            </label>
            <input
              id={ids.date}
              type="date"
              className="text-field w-auto"
              value={task.due?.date ?? ""}
              onChange={(event) => {
                const date = event.target.value;
                save({ due: date ? { date, time: task.due?.time ?? null } : null });
              }}
            />
            <label htmlFor={ids.time} className="sr-only">
              Time
            </label>
            <input
              id={ids.time}
              type="time"
              className="text-field w-auto"
              disabled={!task.due}
              value={task.due?.time ? shortTime(task.due.time) : ""}
              onChange={(event) => {
                if (!task.due) return;
                const time = event.target.value;
                save({ due: { date: task.due.date, time: time ? `${time}:00` : null } });
              }}
            />
            {task.due && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => save({ due: null })}
              >
                Clear
              </button>
            )}
          </div>
        </div>

        <div>
          <label htmlFor={ids.project} className="field-label">
            Project
          </label>
          <select
            id={ids.project}
            className="text-field"
            value={task.projectId}
            onChange={(event) => save({ projectId: event.target.value })}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex items-center justify-between border-t border-line px-4 py-3">
        <span className="text-xs text-faint">
          Created {new Date(task.createdAt).toLocaleDateString()}
        </span>
        <button type="button" className="danger-button" onClick={remove}>
          <LuTrash2 aria-hidden size={15} />
          Delete task
        </button>
      </div>
    </div>
  );
}
