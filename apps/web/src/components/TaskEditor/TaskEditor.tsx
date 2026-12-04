import { type Defaults, useUi } from "@web/components/Shell/ui";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useRef, useState } from "react";

type TaskEditorProps = {
  defaults: Defaults;
  onCancel: () => void;
  /** Called after a task is saved; the inline editor stays open and clears instead. */
  onSaved?: () => void;
  /** Shows a project picker (the quick-add dialog). */
  pickProject?: boolean;
};

/** Title and optional due date for a new task: type and press Enter. */
export function TaskEditor({ defaults, onCancel, onSaved, pickProject = false }: TaskEditorProps) {
  const workspace = useWorkspace();
  const { projects } = useWorkspaceState();
  const { run } = useUi();
  const [title, setTitle] = useState("");
  const [date, setDate] = useState(defaults.date ?? "");
  const [projectId, setProjectId] = useState(defaults.projectId ?? workspace.inbox().id);
  const titleField = useRef<HTMLInputElement>(null);
  const dateId = useId();
  const projectFieldId = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    const saved = await run(() =>
      workspace.addTask({
        title: title.trim(),
        projectId,
        due: date ? { date, time: null } : null,
      })
    );
    if (!saved) return;
    setTitle("");
    titleField.current?.focus();
    onSaved?.();
  };

  return (
    <form
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !pickProject) {
          event.preventDefault();
          onCancel();
        }
      }}
      className="rounded-lg border border-line bg-canvas focus-within:border-muted"
    >
      <div className="px-3 pt-2.5">
        <input
          ref={titleField}
          // biome-ignore lint/a11y/noAutofocus: the editor opens because the user asked to add a task
          autoFocus
          data-autofocus
          aria-label="Task name"
          placeholder="Task name"
          className="w-full bg-transparent text-sm font-semibold text-fg placeholder:font-normal placeholder:text-faint focus-visible:outline-none"
          value={title}
          maxLength={500}
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2 px-3 pt-2 pb-2.5">
        <label htmlFor={dateId} className="sr-only">
          Due date
        </label>
        <input
          id={dateId}
          type="date"
          className="rounded-md border border-line bg-canvas px-2 py-1 text-xs text-fg"
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
        {pickProject && (
          <>
            <label htmlFor={projectFieldId} className="sr-only">
              Project
            </label>
            <select
              id={projectFieldId}
              className="rounded-md border border-line bg-canvas px-2 py-1 text-xs text-fg"
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </>
        )}
      </div>
      <div className="flex justify-end gap-2 border-t border-line px-3 py-2">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={!title.trim()}>
          Add task
        </button>
      </div>
    </form>
  );
}
