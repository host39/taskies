import type { Due, Token, Typed } from "@taskies/wasm";
import { LabelPicker } from "@web/components/Pickers/LabelPicker";
import { PriorityPicker } from "@web/components/Pickers/PriorityPicker";
import { RepeatPicker } from "@web/components/Repeat/RepeatPicker";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { saveDraft, useDraft } from "@web/components/TaskEditor/draft";
import { TitleField } from "@web/components/TaskEditor/TitleField";
import { colorHex } from "@web/views/colors";
import { shortDate } from "@web/views/dates";
import { projectOptions } from "@web/views/projects";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useRef } from "react";
import { LuClock, LuFolder, LuHourglass, LuTag, LuX } from "react-icons/lu";

type TaskEditorProps = {
  /** The view the task is added from: its project, section, date and labels. */
  defaults: Defaults;
  onCancel: () => void;
  /** Called after a task is saved; the inline editor stays open and clears instead. */
  onSaved?: () => void;
  /** Shows a project picker (the quick-add dialog). */
  pickProject?: boolean;
};

/**
 * A new task: its title with quick-add syntax highlighted as it is typed (`tomorrow 5pm #Work
 * @calls p1 every week`), and chips for every field, pre-filled from the task defaults and the
 * view. A click on a highlight keeps that text in the title instead.
 */
export function TaskEditor({ defaults, onCancel, onSaved, pickProject = false }: TaskEditorProps) {
  const workspace = useWorkspace();
  const { projects, sections } = useWorkspaceState();
  const { run, today } = useUi();
  const draft = useDraft(defaults);
  const { text, parsed, fields, title, change } = draft;
  const titleField = useRef<HTMLInputElement>(null);
  const projectFieldId = useId();
  const project = projects.find((item) => item.id === fields.projectId);
  const section = sections.find((item) => item.id === fields.sectionId);
  const due = fields.due ?? null;

  const ignore = (token: Token) => {
    draft.ignore(token);
    titleField.current?.focus();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title) return;
    const saved = await run(() => saveDraft(workspace, draft));
    if (!saved) return;
    draft.clear();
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
      <TitleField
        ref={titleField}
        text={text}
        tokens={parsed.tokens}
        onChange={draft.edit}
        onIgnore={ignore}
      />
      <div className="flex flex-wrap items-center gap-2 px-3 pt-2 pb-2.5">
        <DueChips due={due} onChange={change} />
        {fields.start && (
          <span className="chip pr-1">
            <LuHourglass aria-hidden size={14} className="text-muted" />
            Start {shortDate(fields.start.date, today)}
            {fields.start.time ? ` ${fields.start.time.slice(0, 5)}` : ""}
            <button
              type="button"
              className="icon-button size-5"
              aria-label="Remove start date"
              onClick={() => change({ start: null })}
            >
              <LuX aria-hidden size={12} />
            </button>
          </span>
        )}
        <RepeatPicker
          value={fields.recurrence ?? null}
          due={due}
          today={today}
          onChange={(next) => change({ recurrence: next })}
        />
        <PriorityPicker
          value={fields.priority ?? 4}
          onChange={(priority) => change({ priority })}
        />
        <LabelPicker selected={fields.labels ?? []} onChange={(ids) => change({ labels: ids })} />
        <NewLabels text={text} names={parsed.newLabels} tokens={parsed.tokens} onIgnore={ignore} />
        {pickProject ? (
          <>
            <label htmlFor={projectFieldId} className="sr-only">
              Project
            </label>
            <select
              id={projectFieldId}
              className="chip"
              value={fields.projectId}
              onChange={(event) => change({ projectId: event.target.value, sectionId: undefined })}
            >
              {projectOptions(projects).map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </>
        ) : (
          project &&
          project.id !== (defaults.projectId ?? project.id) && (
            <span className="chip">
              <LuFolder aria-hidden size={14} style={{ color: colorHex(project.color) }} />
              {project.name}
            </span>
          )
        )}
        {section && section.id !== defaults.sectionId && (
          <span className="chip text-muted">/ {section.name}</span>
        )}
      </div>
      <div className="flex justify-end gap-2 border-t border-line px-3 py-2">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={!title}>
          Add task
        </button>
      </div>
    </form>
  );
}

type NewLabelsProps = {
  text: string;
  names: string[];
  tokens: Token[];
  onIgnore: (token: Token) => void;
};

/** Labels named in the title that do not exist yet; they are created with the task. */
function NewLabels({ text, names, tokens, onIgnore }: NewLabelsProps) {
  return names.map((name) => {
    const token = tokens.find(
      (item) =>
        item.kind === "label" &&
        text.slice(item.start + 1, item.end).toLowerCase() === name.toLowerCase()
    );
    return (
      <span key={name} className="chip pr-1 text-accent-text">
        <LuTag aria-hidden size={14} />
        {name}
        <span className="text-faint">(new)</span>
        {token && (
          <button
            type="button"
            className="icon-button size-5"
            aria-label={`Do not create label ${name}`}
            onClick={() => onIgnore(token)}
          >
            <LuX aria-hidden size={12} />
          </button>
        )}
      </span>
    );
  });
}

/** The due date and, once there is one, its time. Clearing the date stops a repeat. */
function DueChips({ due, onChange }: { due: Due | null; onChange: (patch: Typed) => void }) {
  const change = onChange;
  return (
    <>
      <input
        type="date"
        aria-label="Due date"
        className={`chip ${due ? "text-accent-text" : ""}`}
        value={due?.date ?? ""}
        onChange={(event) => {
          const date = event.target.value;
          // A recurring task always has a due date, as in Tasks.org.
          change(
            date ? { due: { date, time: due?.time ?? null } } : { due: null, recurrence: null }
          );
        }}
      />
      {due && (
        <span className="chip gap-1 pr-1">
          <LuClock aria-hidden size={14} className="text-muted" />
          <input
            type="time"
            aria-label="Due time"
            className="bg-transparent text-xs"
            value={due.time?.slice(0, 5) ?? ""}
            onChange={(event) =>
              change({
                due: {
                  date: due.date,
                  time: event.target.value ? `${event.target.value}:00` : null,
                },
              })
            }
          />
        </span>
      )}
    </>
  );
}
