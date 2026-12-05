// The rows a new and an open task share in the phone sheet. Each takes its value and reports a
// change; the sheet decides whether that edits a draft or writes the task.

import type { Due, Recurrence, Reminder, ReminderMode } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { LabelPicker } from "@web/components/Pickers/LabelPicker";
import { RemindersEditor, reminderText, toggled } from "@web/components/Reminders/RemindersEditor";
import { RepeatPicker } from "@web/components/Repeat/RepeatPicker";
import { useUi } from "@web/components/Shell/ui";
import { DateDialog } from "@web/components/TaskSheet/DateDialog";
import { ProjectDialog } from "@web/components/TaskSheet/ProjectDialog";
import { Row, RowButton } from "@web/components/TaskSheet/Row";
import { colorHex } from "@web/views/colors";
import { dueLabel } from "@web/views/dates";
import { describeMode } from "@web/views/defaults";
import { pickLabels } from "@web/views/labels";
import { type Priority, toPriority } from "@web/views/priority";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type CSSProperties, useId, useState } from "react";
import {
  LuBell,
  LuBellRing,
  LuCalendarClock,
  LuClock,
  LuFlag,
  LuInfo,
  LuList,
  LuPlus,
  LuRepeat,
  LuTag,
  LuX,
} from "react-icons/lu";

const ICON = 24;

/** The due date and time ("Today 09:00", "No date"); a tap opens the date picker. */
export function DueRow({
  due,
  onChange,
}: {
  due: Due | null;
  onChange: (due: Due | null) => void;
}) {
  const { today } = useUi();
  const [open, setOpen] = useState(false);
  const late = due !== null && due.date < today;
  return (
    <>
      <RowButton
        icon={<LuClock aria-hidden size={ICON} />}
        aria-label={`Due date: ${due ? dueLabel(due, today) : "No date"}`}
        onClick={() => setOpen(true)}
      >
        {due ? (
          <span className={late ? "text-overdue" : "text-fg"}>{dueLabel(due, today)}</span>
        ) : (
          <span className="text-muted">No date</span>
        )}
      </RowButton>
      <DateDialog
        open={open}
        label="Due date"
        value={due}
        onSave={(next) => {
          setOpen(false);
          onChange(next);
        }}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** How the task repeats ("Does not repeat"); a tap opens the repeat presets and the custom dialog. */
export function RepeatRow({
  recurrence,
  due,
  onChange,
}: {
  recurrence: Recurrence | null;
  due: Due | null;
  onChange: (recurrence: Recurrence | null) => void;
}) {
  const { today } = useUi();
  return (
    <RepeatPicker
      value={recurrence}
      due={due}
      today={today}
      onChange={onChange}
      trigger={(props, text) => (
        <RowButton
          icon={<LuRepeat aria-hidden size={ICON} />}
          aria-label={`Repeat: ${text}`}
          {...props}
        >
          <span className={recurrence ? "text-fg" : "text-muted"}>{text}</span>
        </RowButton>
      )}
    />
  );
}

/** The project (and section) as a chip in the project's colour; a tap picks another. */
export function ProjectRow({
  projectId,
  sectionId,
  onPick,
}: {
  projectId: string;
  sectionId?: string;
  onPick: (projectId: string, sectionId?: string) => void;
}) {
  const { projects, sections } = useWorkspaceState();
  const [open, setOpen] = useState(false);
  const project = projects.find((item) => item.id === projectId);
  const section = sections.find((item) => item.id === sectionId);
  const name = section ? `${project?.name ?? ""} / ${section.name}` : (project?.name ?? "");
  return (
    <>
      <RowButton
        icon={<LuList aria-hidden size={ICON} />}
        aria-label={`Project: ${name}`}
        onClick={() => setOpen(true)}
      >
        <span
          className="sheet-chip w-fit border"
          style={
            project && {
              backgroundColor: `color-mix(in srgb, ${colorHex(project.color)} 22%, transparent)`,
              borderColor: `color-mix(in srgb, ${colorHex(project.color)} 55%, transparent)`,
            }
          }
        >
          <span className="truncate">{name}</span>
        </span>
      </RowButton>
      <ProjectDialog
        open={open}
        projectId={projectId}
        sectionId={sectionId}
        onPick={(project, section) => {
          setOpen(false);
          onPick(project, section);
        }}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** The labels as chips ("Add tags" without any); a tap opens the label picker. */
export function LabelsRow({
  selected,
  created = [],
  onChange,
}: {
  selected: string[];
  /** Names typed in the title that become new labels on save. */
  created?: string[];
  onChange: (ids: string[]) => void;
}) {
  const { labels } = useWorkspaceState();
  const chosen = pickLabels(labels, selected);
  const names = [...chosen.map((label) => label.name), ...created];
  return (
    <LabelPicker
      selected={selected}
      onChange={onChange}
      trigger={(props) => (
        <RowButton
          icon={<LuTag aria-hidden size={ICON} />}
          aria-label={names.length ? `Tags: ${names.join(", ")}` : "Add tags"}
          {...props}
        >
          {names.length === 0 ? (
            <span className="text-muted">Add tags</span>
          ) : (
            <span className="flex flex-wrap gap-2">
              {chosen.map((label) => (
                <span key={label.id} className="sheet-chip bg-hover">
                  <LuTag aria-hidden size={14} style={{ color: colorHex(label.color) }} />
                  <span className="truncate">{label.name}</span>
                </span>
              ))}
              {created.map((name) => (
                <span key={name} className="sheet-chip bg-hover text-accent-text">
                  <LuTag aria-hidden size={14} />
                  <span className="truncate">{name}</span>
                  <span className="text-faint">(new)</span>
                </span>
              ))}
            </span>
          )}
        </RowButton>
      )}
    />
  );
}

/** The four priorities in the sheet's order, none first, with their names and colours. */
const RADIOS: readonly { value: Priority; name: string; color: string }[] = [
  { value: 4, name: "No priority", color: "var(--faint)" },
  { value: 3, name: "Low priority", color: "var(--p3)" },
  { value: 2, name: "Medium priority", color: "var(--p2)" },
  { value: 1, name: "High priority", color: "var(--p1)" },
];

/** "Priority" and four round radios: none, low, medium, high. */
export function PriorityRow({
  value,
  onChange,
}: {
  value: number;
  onChange: (priority: Priority) => void;
}) {
  const current = toPriority(value);
  const id = useId();
  return (
    <Row icon={<LuFlag aria-hidden size={ICON} />}>
      <div className="flex items-center justify-between gap-2">
        <span id={id}>Priority</span>
        <div role="radiogroup" aria-labelledby={id} className="-my-2 flex">
          {RADIOS.map((radio) => (
            <label
              key={radio.value}
              className="sheet-radio"
              style={{ "--radio": radio.color } as CSSProperties}
            >
              <input
                type="radio"
                name={id}
                aria-label={radio.name}
                checked={current === radio.value}
                onChange={() => onChange(radio.value)}
              />
              <span />
            </label>
          ))}
        </div>
      </div>
    </Row>
  );
}

/** The reminders as chips that each remove with an x, then "Add"; a tap opens the reminders sheet. */
export function RemindersRow({
  reminders,
  mode,
  dated,
  onChange,
}: {
  reminders: Reminder[];
  mode: ReminderMode;
  /** False while the task has no date to ring on: a hint says so. */
  dated: boolean;
  onChange: (reminders: Reminder[], mode: ReminderMode) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row icon={<LuBell aria-hidden size={ICON} />}>
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {reminders.map((reminder) => {
              const text = reminderText(reminder);
              return (
                <span key={text} className="sheet-chip bg-hover pr-1">
                  <button
                    type="button"
                    className="truncate"
                    aria-label={`Edit reminders: ${text}`}
                    onClick={() => setOpen(true)}
                  >
                    {text}
                  </button>
                  <button
                    type="button"
                    className="-my-2 inline-flex size-9 items-center justify-center rounded-full text-muted hover:bg-active hover:text-fg"
                    aria-label={`Remove reminder ${text}`}
                    onClick={() => onChange(toggled(reminders, reminder), mode)}
                  >
                    <LuX aria-hidden size={16} />
                  </button>
                </span>
              );
            })}
            <button
              type="button"
              className="sheet-chip border border-line text-accent-text hover:bg-hover"
              aria-label="Add reminder"
              onClick={() => setOpen(true)}
            >
              <LuPlus aria-hidden size={16} />
              {reminders.length ? "Add" : "Add reminder"}
            </button>
          </div>
          {reminders.length > 0 && mode !== "once" && (
            <span className="flex items-center gap-1.5 text-sm text-muted">
              <LuBellRing aria-hidden size={14} />
              {describeMode(mode)}
            </span>
          )}
          {reminders.length > 0 && !dated && (
            <span className="flex items-center gap-1.5 text-sm text-faint">
              <LuInfo aria-hidden size={14} />
              Add a date for these to ring
            </span>
          )}
        </div>
      </Row>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        label="Reminders"
        className="md:w-[min(28rem,calc(100vw-2rem))]"
      >
        <div className="flex flex-col gap-4 px-5 pt-4 pb-3">
          <h2 className="text-lg font-semibold text-fg">Reminders</h2>
          <RemindersEditor reminders={reminders} mode={mode} onChange={onChange} />
          <div className="sheet-actions">
            <button
              type="button"
              className="primary-button"
              data-autofocus
              onClick={() => setOpen(false)}
            >
              Done
            </button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

/** The start date (hide until), "No start date" without one; a tap opens the date picker. */
export function StartRow({
  start,
  hidden,
  onChange,
}: {
  start: Due | null;
  /** True while the start date hides the task from the Inbox, projects and labels. */
  hidden: boolean;
  onChange: (start: Due | null) => void;
}) {
  const { today } = useUi();
  const [open, setOpen] = useState(false);
  return (
    <>
      <RowButton
        icon={<LuCalendarClock aria-hidden size={ICON} />}
        aria-label={`Start date: ${start ? dueLabel(start, today) : "No start date"}`}
        onClick={() => setOpen(true)}
      >
        {start ? (
          <span>Starts {dueLabel(start, today)}</span>
        ) : (
          <span className="text-muted">No start date</span>
        )}
        {hidden && (
          <span className="text-sm text-faint">
            Hidden from the Inbox, projects and labels until then.
          </span>
        )}
      </RowButton>
      <DateDialog
        open={open}
        label="Start date"
        value={start}
        onSave={(next) => {
          setOpen(false);
          onChange(next);
        }}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
