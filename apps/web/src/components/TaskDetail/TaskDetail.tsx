import type { Task, TaskPatch } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { LabelPicker } from "@web/components/Pickers/LabelPicker";
import { PriorityPicker } from "@web/components/Pickers/PriorityPicker";
import { useUi } from "@web/components/Shell/ui";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";
import { shortTime } from "@web/views/dates";
import { projectOptions } from "@web/views/projects";
import { progress } from "@web/views/tree";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useRef, useState } from "react";
import { LuCornerLeftUp, LuPlus, LuTrash2, LuX } from "react-icons/lu";

type TaskDetailProps = {
  /** The open task's id, or `null` when the panel is closed. */
  taskId: string | null;
  onClose: () => void;
};

/**
 * The task panel: title, priority, labels, notes, due date and time, project and section,
 * subtasks, complete, and delete.
 */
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
  const { projects, sections, tasks } = useWorkspaceState();
  const { run, openTask } = useUi();
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const ids = {
    notes: useId(),
    date: useId(),
    time: useId(),
    project: useId(),
    section: useId(),
    subtasks: useId(),
  };
  const done = task.completedAt !== null;
  const parent = task.parentId ? tasks.find((item) => item.id === task.parentId) : undefined;
  const ownSections = sections.filter((section) => section.projectId === task.projectId);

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
        {parent && (
          <button
            type="button"
            className="-mb-2 inline-flex max-w-full items-center gap-1.5 rounded-md text-xs text-muted hover:text-fg"
            onClick={() => openTask(parent.id)}
          >
            <LuCornerLeftUp aria-hidden size={13} className="shrink-0" />
            <span className="sr-only">Parent task: </span>
            <span className="truncate">{parent.title}</span>
          </button>
        )}
        <div className="flex items-start gap-3">
          <TaskCheck
            title={task.title}
            checked={done}
            priority={task.priority}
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

        <div className="flex flex-wrap items-center gap-2 pl-[30px]">
          <PriorityPicker value={task.priority} onChange={(priority) => save({ priority })} />
          <LabelPicker selected={task.labels} onChange={(labels) => save({ labels })} />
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

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={ids.project} className="field-label">
              Project
            </label>
            <select
              id={ids.project}
              className="text-field"
              value={task.projectId}
              onChange={(event) =>
                run(() => workspace.moveTask(task.id, { projectId: event.target.value }))
              }
            >
              {projectOptions(projects).map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </div>
          {ownSections.length > 0 && (
            <div>
              <label htmlFor={ids.section} className="field-label">
                Section
              </label>
              <select
                id={ids.section}
                className="text-field"
                value={task.sectionId ?? ""}
                onChange={(event) =>
                  run(() =>
                    workspace.moveTask(task.id, {
                      projectId: task.projectId,
                      sectionId: event.target.value || undefined,
                    })
                  )
                }
              >
                <option value="">No section</option>
                {ownSections.map((section) => (
                  <option key={section.id} value={section.id}>
                    {section.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <Subtasks task={task} />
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

/** The task's direct subtasks with their checkboxes, and a field to add one. */
function Subtasks({ task }: { task: Task }) {
  const workspace = useWorkspace();
  const { tasks } = useWorkspaceState();
  const { run, openTask } = useUi();
  const [title, setTitle] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const children = tasks.filter((item) => item.parentId === task.id);
  const listed = [
    ...children.filter((item) => item.completedAt === null),
    ...children.filter((item) => item.completedAt !== null),
  ];
  const { done, total } = progress(tasks, task.id);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    if (await run(() => workspace.addTask({ title: title.trim(), parentId: task.id }))) {
      setTitle("");
      field.current?.focus();
    }
  };

  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className="field-label flex items-center gap-2">
        Subtasks
        {total > 0 && (
          <span className="font-normal text-faint">
            {done}/{total}
          </span>
        )}
      </h3>
      {listed.length > 0 && (
        <ul aria-labelledby={headingId} className="mb-2">
          {listed.map((child) => {
            const closed = child.completedAt !== null;
            return (
              <li key={child.id} className="flex items-start gap-3 border-b border-line py-2">
                <TaskCheck
                  title={child.title}
                  checked={closed}
                  priority={child.priority}
                  onToggle={() => run(() => workspace.toggleTask(child.id))}
                  className="mt-[3px]"
                />
                <button
                  type="button"
                  className={`min-w-0 flex-1 rounded-sm text-left text-sm leading-6 break-words ${closed ? "text-muted line-through" : "text-fg"}`}
                  onClick={() => openTask(child.id)}
                >
                  {child.title}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <form onSubmit={add} className="flex items-center gap-2">
        <LuPlus aria-hidden size={16} className="shrink-0 text-accent" />
        <input
          ref={field}
          aria-label="Add subtask"
          placeholder="Add subtask"
          className="text-field border-transparent px-1 py-1.5 hover:border-line"
          value={title}
          maxLength={500}
          onChange={(event) => setTitle(event.target.value)}
        />
      </form>
    </section>
  );
}
