import type { Recurrence } from "@taskies/wasm";
import { LabelPicker } from "@web/components/Pickers/LabelPicker";
import { PriorityPicker } from "@web/components/Pickers/PriorityPicker";
import { RepeatPicker } from "@web/components/Repeat/RepeatPicker";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import type { Priority } from "@web/views/priority";
import { projectOptions } from "@web/views/projects";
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

/** A new task's title, due date, priority, labels, and (in quick add) project. */
export function TaskEditor({ defaults, onCancel, onSaved, pickProject = false }: TaskEditorProps) {
  const workspace = useWorkspace();
  const { projects } = useWorkspaceState();
  const { run, today } = useUi();
  const [title, setTitle] = useState("");
  const [date, setDate] = useState(defaults.date ?? "");
  const [priority, setPriority] = useState<Priority>(4);
  const [recurrence, setRecurrence] = useState<Recurrence | null>(null);
  const [labels, setLabels] = useState<string[]>(defaults.labels ?? []);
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
        sectionId: projectId === defaults.projectId ? defaults.sectionId : undefined,
        due: date ? { date, time: null } : null,
        priority,
        labels,
        recurrence,
      })
    );
    if (!saved) return;
    setTitle("");
    setPriority(4);
    setRecurrence(null);
    setLabels(defaults.labels ?? []);
    titleField.current?.focus();
    onSaved?.();
  };

  return (
    <form
      onSubmit={submit}
      onKeyDown={(event) => {
        const inPopover = (event.target as HTMLElement).closest?.("[popover]");
        if (event.key === "Escape" && !pickProject && !inPopover) {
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
          className="chip"
          value={date}
          onChange={(event) => {
            setDate(event.target.value);
            // A recurring task always has a due date, as in Tasks.org.
            if (!event.target.value) setRecurrence(null);
          }}
        />
        <RepeatPicker
          value={recurrence}
          due={date ? { date, time: null } : null}
          today={today}
          onChange={(next) => {
            setRecurrence(next);
            if (next && !date) setDate(today);
          }}
        />
        <PriorityPicker value={priority} onChange={setPriority} />
        <LabelPicker selected={labels} onChange={setLabels} />
        {pickProject && (
          <>
            <label htmlFor={projectFieldId} className="sr-only">
              Project
            </label>
            <select
              id={projectFieldId}
              className="chip"
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              {projectOptions(projects).map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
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
