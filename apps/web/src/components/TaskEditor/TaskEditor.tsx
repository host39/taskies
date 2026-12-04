import {
  type Due,
  parseQuickAdd,
  resolveDefaults,
  type Span,
  type Token,
  type Typed,
} from "@taskies/wasm";
import { LabelPicker } from "@web/components/Pickers/LabelPicker";
import { PriorityPicker } from "@web/components/Pickers/PriorityPicker";
import { RepeatPicker } from "@web/components/Repeat/RepeatPicker";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { SETTINGS } from "@web/store/types";
import { colorHex } from "@web/views/colors";
import { localTime, shortDate } from "@web/views/dates";
import { projectOptions } from "@web/views/projects";
import { kindName, pieces, shiftIgnored, toContext } from "@web/views/quickadd";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import {
  type FormEvent,
  type Ref,
  type SyntheticEvent,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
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
  const state = useWorkspaceState();
  const { projects, sections, labels } = state;
  const { run, today } = useUi();
  const [text, setText] = useState("");
  const [ignored, setIgnored] = useState<Span[]>([]);
  const [typed, setTyped] = useState<Typed>({});
  const titleField = useRef<HTMLInputElement>(null);
  const projectFieldId = useId();
  const context = useMemo(() => toContext(defaults), [defaults]);
  const global = state.settings.find((row) => row.id === SETTINGS)?.defaults ?? {};

  const parsed = useMemo(
    () =>
      parseQuickAdd(text, {
        projects,
        sections,
        labels,
        today,
        now: localTime(new Date()),
        projectId: typed.projectId ?? context.projectId,
        ignore: ignored,
      }),
    [text, projects, sections, labels, today, typed.projectId, context.projectId, ignored]
  );
  const draft = useMemo(
    () =>
      resolveDefaults(
        { global, context, parsed: parsed.fields, typed },
        { projects, sections, labels },
        today
      ),
    [global, context, parsed, typed, projects, sections, labels, today]
  );
  const title = parsed.fields.title ?? "";
  const project = projects.find((item) => item.id === draft.projectId);
  const section = sections.find((item) => item.id === draft.sectionId);
  const due = draft.due ?? null;

  const change = (patch: Typed) => setTyped((current) => ({ ...current, ...patch }));
  const ignore = (token: Token) => {
    setIgnored((current) => [...current, { start: token.start, end: token.end }]);
    titleField.current?.focus();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title) return;
    const saved = await run(() =>
      workspace.addTask(
        { ...typed, title },
        { context, parsed: parsed.fields, newLabels: parsed.newLabels }
      )
    );
    if (!saved) return;
    setText("");
    setIgnored([]);
    setTyped({});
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
        onChange={(next) => {
          setIgnored((current) => shiftIgnored(text, next, current));
          setText(next);
        }}
        onIgnore={ignore}
      />
      <div className="flex flex-wrap items-center gap-2 px-3 pt-2 pb-2.5">
        <DueChips due={due} onChange={change} />
        {draft.start && (
          <span className="chip pr-1">
            <LuHourglass aria-hidden size={14} className="text-muted" />
            Start {shortDate(draft.start.date, today)}
            {draft.start.time ? ` ${draft.start.time.slice(0, 5)}` : ""}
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
          value={draft.recurrence ?? null}
          due={due}
          today={today}
          onChange={(next) => change({ recurrence: next })}
        />
        <PriorityPicker value={draft.priority ?? 4} onChange={(priority) => change({ priority })} />
        <LabelPicker selected={draft.labels ?? []} onChange={(ids) => change({ labels: ids })} />
        <NewLabels text={text} names={parsed.newLabels} tokens={parsed.tokens} onIgnore={ignore} />
        {pickProject ? (
          <>
            <label htmlFor={projectFieldId} className="sr-only">
              Project
            </label>
            <select
              id={projectFieldId}
              className="chip"
              value={draft.projectId}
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

type TitleFieldProps = {
  ref: Ref<HTMLInputElement>;
  text: string;
  tokens: Token[];
  onChange: (text: string) => void;
  onIgnore: (token: Token) => void;
};

/**
 * The title input with the recognised tokens highlighted: the input's own text is transparent
 * and a copy drawn over it marks the tokens; a click on a mark keeps it as text.
 */
function TitleField({ ref, text, tokens, onChange, onIgnore }: TitleFieldProps) {
  const [scroll, setScroll] = useState(0);
  const describedId = useId();
  const sync = (event: SyntheticEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    requestAnimationFrame(() => setScroll(input.scrollLeft));
  };
  return (
    <div className="relative px-3 pt-2.5">
      <input
        ref={ref}
        // biome-ignore lint/a11y/noAutofocus: the editor opens because the user asked to add a task
        autoFocus
        data-autofocus
        aria-label="Task name"
        aria-describedby={tokens.length ? describedId : undefined}
        placeholder="Task name, e.g. Call mom tomorrow 6pm #Home p1"
        className="w-full bg-transparent text-sm font-semibold text-transparent caret-[var(--fg)] placeholder:font-normal placeholder:text-faint focus-visible:outline-none"
        value={text}
        maxLength={500}
        spellCheck={false}
        onChange={(event) => {
          onChange(event.target.value);
          sync(event);
        }}
        onScroll={sync}
        onKeyUp={sync}
        onSelect={sync}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-3 top-2.5 overflow-hidden text-sm font-semibold whitespace-pre"
      >
        <div style={{ transform: `translateX(${-scroll}px)` }}>
          {pieces(text, tokens).map((piece) => {
            const token = piece.token;
            if (!token) {
              return (
                <span key={piece.start} className="text-fg">
                  {piece.text}
                </span>
              );
            }
            return (
              // biome-ignore lint/a11y/useKeyWithClickEvents: a pointer shortcut; keyboards use the chips
              <mark
                key={piece.start}
                data-token={token.kind}
                title={`${kindName(token.kind)}: click to keep as text`}
                className="quick-token"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onIgnore(token)}
              >
                {piece.text}
              </mark>
            );
          })}
        </div>
      </div>
      {tokens.length > 0 && (
        <p id={describedId} className="sr-only">
          Recognised: {tokens.map((token) => kindName(token.kind)).join(", ")}
        </p>
      )}
    </div>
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
