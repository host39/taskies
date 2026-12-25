import type { Token } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { LabelPicker } from "@web/components/Pickers/LabelPicker";
import { PriorityPicker } from "@web/components/Pickers/PriorityPicker";
import { RemindersEditor, reminderText } from "@web/components/Reminders/RemindersEditor";
import { RepeatPicker } from "@web/components/Repeat/RepeatPicker";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { saveDraft, useDraft } from "@web/components/TaskEditor/draft";
import { TitleField } from "@web/components/TaskEditor/TitleField";
import { DateDialog } from "@web/components/TaskSheet/DateDialog";
import { ProjectDialog } from "@web/components/TaskSheet/ProjectDialog";
import { colorHex } from "@web/views/colors";
import { dueLabel } from "@web/views/dates";
import { pickLabels } from "@web/views/labels";
import { priorityColor, toPriority } from "@web/views/priority";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import {
  type ComponentPropsWithRef,
  type FormEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";
import {
  LuBell,
  LuCalendar,
  LuChevronDown,
  LuFlag,
  LuHourglass,
  LuInbox,
  LuPlus,
  LuRepeat,
  LuTag,
  LuX,
} from "react-icons/lu";

type TaskEditorProps = {
  /** The view the task is added from: its project, section, date and labels. */
  defaults: Defaults;
  onCancel: () => void;
  onSaved: () => void;
};

type Picker = "due" | "start" | "reminders" | "project";

/**
 * A new task: its title with quick-add syntax highlighted as it is typed (`tomorrow 5pm #Work
 * @calls p1 every week`), a description, and a chip for every field that has a value, pre-filled
 * from the task defaults and the view. "More" shows a chip for each field without one. A click on
 * a highlight keeps that text in the title instead.
 */
export function TaskEditor({ defaults, onCancel, onSaved }: TaskEditorProps) {
  const workspace = useWorkspace();
  const { projects, sections, labels } = useWorkspaceState();
  const { run, today } = useUi();
  const draft = useDraft(defaults);
  const { text, parsed, fields, title, change } = draft;
  const ambiguous = parsed.projectChoices.length > 0 && !draft.typed.projectId;
  const [more, setMore] = useState(false);
  const [picker, setPicker] = useState<Picker | null>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  const project = projects.find((item) => item.id === fields.projectId);
  const section = sections.find((item) => item.id === fields.sectionId);
  const due = fields.due ?? null;
  const start = fields.start ?? null;
  const reminders = fields.reminders ?? [];
  const mode = fields.reminderMode ?? "once";
  const priority = toPriority(fields.priority ?? 4);
  const chosen = pickLabels(labels, fields.labels ?? []);
  const close = () => setPicker(null);

  const ignore = (token: Token) => {
    draft.ignore(token);
    titleField.current?.focus();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title || saving.current) return;
    if (ambiguous) {
      setPicker("project");
      return;
    }
    saving.current = true;
    const saved = await run(() => saveDraft(workspace, draft));
    saving.current = false;
    if (saved) onSaved();
  };

  return (
    <form onSubmit={submit}>
      <div className="px-5 pt-4 pb-3.5">
        <TitleField
          ref={titleField}
          text={text}
          tokens={parsed.tokens}
          onChange={draft.edit}
          onIgnore={ignore}
        />
        {ambiguous && (
          <p role="status" className="mt-1 text-sm text-muted">
            More than one project matches. Choose a project before adding this task.
          </p>
        )}
        <textarea
          aria-label="Description"
          placeholder="Description"
          rows={1}
          className="mt-1 block field-sizing-content max-h-40 w-full resize-none bg-transparent text-sm leading-6 text-fg placeholder:text-muted focus-visible:outline-none"
          value={fields.notes}
          onChange={(event) => change({ notes: event.target.value })}
        />
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {(due || more) && (
            <Pill
              name="Due Date"
              onClear={due ? () => change({ due: null, recurrence: null }) : undefined}
            >
              <button type="button" onClick={() => setPicker("due")}>
                <LuCalendar aria-hidden size={13} />
                <span className="sr-only">Due Date: </span>
                <span className={due ? "text-today" : undefined}>
                  {due ? dueLabel(due, today) : "Due Date"}
                </span>
              </button>
            </Pill>
          )}
          {(fields.recurrence || more) && (
            <Pill
              name="Repeat"
              onClear={fields.recurrence ? () => change({ recurrence: null }) : undefined}
            >
              <RepeatPicker
                value={fields.recurrence ?? null}
                due={due}
                today={today}
                onChange={(recurrence) => change({ recurrence })}
                trigger={(props, rule) => (
                  <button type="button" aria-label={`Repeat: ${rule}`} {...props}>
                    <LuRepeat aria-hidden size={13} />
                    <span className="max-w-60 truncate">{fields.recurrence ? rule : "Repeat"}</span>
                  </button>
                )}
              />
            </Pill>
          )}
          {(priority !== 4 || more) && (
            <Pill
              name="Priority"
              onClear={priority !== 4 ? () => change({ priority: 4 }) : undefined}
            >
              <PriorityPicker
                value={priority}
                onChange={(next) => change({ priority: next })}
                trigger={(props) => (
                  <button type="button" {...props}>
                    <LuFlag aria-hidden size={13} style={{ color: priorityColor(priority) }} />
                    {priority === 4 ? "Priority" : `Priority ${priority}`}
                  </button>
                )}
              />
            </Pill>
          )}
          {chosen.map((label) => (
            <Pill
              key={label.id}
              name={`Label ${label.name}`}
              onClear={() =>
                change({ labels: (fields.labels ?? []).filter((id) => id !== label.id) })
              }
            >
              <span className="max-w-40 truncate">@{label.name}</span>
            </Pill>
          ))}
          <NewLabels
            text={text}
            names={parsed.newLabels}
            tokens={parsed.tokens}
            onIgnore={ignore}
          />
          {more && (
            <Pill name="Labels">
              <LabelPicker
                selected={fields.labels ?? []}
                onChange={(ids) => change({ labels: ids })}
                trigger={(props) => (
                  <button type="button" {...props}>
                    <LuTag aria-hidden size={13} />
                    Labels
                  </button>
                )}
              />
            </Pill>
          )}
          {(reminders.length > 0 || more) && (
            <Pill
              name="Reminders"
              onClear={reminders.length ? () => change({ reminders: [] }) : undefined}
            >
              <button type="button" onClick={() => setPicker("reminders")}>
                <LuBell aria-hidden size={13} />
                <span className="sr-only">Reminders: </span>
                {reminders.length === 0
                  ? "Reminders"
                  : reminders.length === 1 && reminders[0]
                    ? reminderText(reminders[0])
                    : reminders.length}
              </button>
            </Pill>
          )}
          {(start || more) && (
            <Pill name="Start Date" onClear={start ? () => change({ start: null }) : undefined}>
              <button type="button" onClick={() => setPicker("start")}>
                <LuHourglass aria-hidden size={13} />
                {start ? `Starts ${dueLabel(start, today)}` : "Start Date"}
              </button>
            </Pill>
          )}
          {!more && (
            <span className="pill" data-outline>
              <button type="button" onClick={() => setMore(true)}>
                <LuPlus aria-hidden size={13} />
                More
              </button>
            </span>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-line bg-sidebar px-3.5 py-2.5">
        <button
          type="button"
          className="outline-button min-w-0"
          aria-label={`Project: ${project?.name ?? ""}${section ? ` / ${section.name}` : ""}`}
          onClick={() => setPicker("project")}
        >
          {project?.inbox ? (
            <LuInbox aria-hidden size={13} className="shrink-0" />
          ) : (
            <span
              aria-hidden
              className="color-square"
              style={{ background: colorHex(project?.color ?? "") }}
            />
          )}
          <span className="truncate">
            {project?.name}
            {section && ` / ${section.name}`}
          </span>
          <LuChevronDown aria-hidden size={14} className="shrink-0" />
        </button>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" className="outline-button" onClick={onCancel}>
            Cancel
            <span aria-hidden className="kbd max-md:hidden">
              Esc
            </span>
          </button>
          <button type="submit" className="solid-button" disabled={!title}>
            Add Task
            <span aria-hidden className="kbd max-md:hidden">
              Enter
            </span>
          </button>
        </div>
      </div>
      <DateDialog
        open={picker === "due"}
        label="Due Date"
        value={due}
        onSave={(next) => {
          close();
          // A recurring task always has a due date.
          change(next ? { due: next } : { due: null, recurrence: null });
        }}
        onClose={close}
      />
      <DateDialog
        open={picker === "start"}
        label="Start Date"
        value={start}
        onSave={(next) => {
          close();
          change({ start: next });
        }}
        onClose={close}
      />
      <ProjectDialog
        open={picker === "project"}
        projectId={fields.projectId}
        sectionId={fields.sectionId}
        onPick={(projectId, sectionId) => {
          close();
          change({ projectId, sectionId });
        }}
        onClose={close}
      />
      <Dialog
        open={picker === "reminders"}
        onClose={close}
        label="Reminders"
        className="md:w-[min(28rem,calc(100vw-2rem))]"
      >
        <div className="flex flex-col gap-4 px-5 pt-4 pb-3">
          <h2 className="text-lg font-semibold text-fg">Reminders</h2>
          <RemindersEditor
            reminders={reminders}
            mode={mode}
            dates={{ start, due }}
            onChange={(next, reminderMode) => change({ reminders: next, reminderMode })}
          />
          <div className="sheet-actions">
            <button type="button" className="primary-button" data-autofocus onClick={close}>
              Done
            </button>
          </div>
        </div>
      </Dialog>
    </form>
  );
}

type PillProps = ComponentPropsWithRef<"span"> & {
  /** What the clear button removes ("Due Date"). */
  name: string;
  onClear?: () => void;
  children: ReactNode;
};

/** A field as a round chip, with a cross that clears it. */
function Pill({ name, onClear, children, ...props }: PillProps) {
  return (
    <span className="pill" data-outline={onClear ? undefined : true} {...props}>
      {children}
      {onClear && (
        <button type="button" aria-label={`Clear ${name}`} onClick={onClear}>
          <LuX aria-hidden size={12} />
        </button>
      )}
    </span>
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
      <Pill key={name} name={`Label ${name}`} onClear={token && (() => onIgnore(token))}>
        <span className="max-w-40 truncate">@{name} (new)</span>
      </Pill>
    );
  });
}
