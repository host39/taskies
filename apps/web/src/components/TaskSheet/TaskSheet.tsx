import type { Task } from "@taskies/wasm";
import { AttachmentItem, useAttach } from "@web/components/Attachments/AttachmentSection";
import { useFileDrop } from "@web/components/Attachments/files";
import { Dialog } from "@web/components/Dialog/Dialog";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { useEdits, useSubtasks } from "@web/components/TaskDetail/edits";
import { saveDraft, useDraft } from "@web/components/TaskEditor/draft";
import { TitleField } from "@web/components/TaskEditor/TitleField";
import { useCompletion } from "@web/components/TaskRow/completion";
import { TaskToggle } from "@web/components/TaskRow/TaskToggle";
import { Row, RowButton } from "@web/components/TaskSheet/Row";
import {
  DueRow,
  LabelsRow,
  PriorityRow,
  ProjectRow,
  RemindersRow,
  RepeatRow,
  StartRow,
} from "@web/components/TaskSheet/rows";
import { TimeSection } from "@web/components/Time/TimeSection";
import { toPriority } from "@web/views/priority";
import { startsLater } from "@web/views/start";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type ChangeEvent, type ComponentProps, type FormEvent, useRef, useState } from "react";
import {
  LuAlignLeft,
  LuCalendarCheck2,
  LuCircleCheck,
  LuCornerDownRight,
  LuCornerLeftUp,
  LuListChecks,
  LuPaperclip,
  LuRotateCcw,
  LuSave,
  LuSparkles,
  LuTimer,
  LuTrash2,
  LuX,
} from "react-icons/lu";

const ICON = 24;

type NewTaskSheetProps = {
  /** The new task's defaults while open; `null` when closed. */
  defaults: Defaults | null;
  onClose: () => void;
};

/**
 * A new task on a phone: the whole screen, one row per field. Save adds it
 * (with the subtasks typed in), Close discards it.
 */
export function NewTaskSheet({ defaults, onClose }: NewTaskSheetProps) {
  return (
    <Dialog open={defaults !== null} onClose={onClose} label="New task" className="task-sheet">
      {defaults && <NewTask defaults={defaults} onClose={onClose} />}
    </Dialog>
  );
}

type TaskSheetProps = {
  /** The open task's id, or `null` when closed. */
  taskId: string | null;
  onClose: () => void;
  /** Opens the AI helper about the task; no button without it. */
  onAsk?: (task: Task) => void;
};

/** An open task on a phone: the same rows, each change saved at once; Save closes. */
export function TaskSheet({ taskId, onClose, onAsk }: TaskSheetProps) {
  const { tasks } = useWorkspaceState();
  const task = taskId ? tasks.find((item) => item.id === taskId) : undefined;
  return (
    <Dialog open={task !== undefined} onClose={onClose} label="Task details" className="task-sheet">
      {task && <Editor key={task.id} task={task} onClose={onClose} onAsk={onAsk} />}
    </Dialog>
  );
}

/** The bar on top: Save at the left, Close at the right. */
function Frame({
  onSave,
  onClose,
  saveDisabled = false,
  focusClose = false,
  className,
  children,
  ...props
}: ComponentProps<"div"> & {
  onSave: () => void;
  onClose: () => void;
  saveDisabled?: boolean;
  /** Focus Close on open (an open task, so no keyboard pops up). */
  focusClose?: boolean;
}) {
  return (
    <div className={`flex h-full flex-col ${className ?? ""}`} {...props}>
      <div className="sheet-bar">
        <button
          type="button"
          className="sheet-bar-button"
          aria-label="Save"
          disabled={saveDisabled}
          onClick={onSave}
        >
          <LuSave aria-hidden size={ICON} />
        </button>
        <button
          type="button"
          className="sheet-bar-button"
          aria-label="Close"
          data-autofocus={focusClose || undefined}
          onClick={onClose}
        >
          <LuX aria-hidden size={ICON} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </div>
  );
}

function NewTask({ defaults, onClose }: { defaults: Defaults; onClose: () => void }) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const draft = useDraft(defaults);
  const { fields, title, parsed, change } = draft;
  const [subtasks, setSubtasks] = useState<Subtask[]>([]);
  const due = fields.due ?? null;
  const start = fields.start ?? null;

  const save = async () => {
    if (!title) return;
    if (
      await run(() =>
        saveDraft(
          workspace,
          draft,
          subtasks.map((subtask) => subtask.title)
        )
      )
    )
      onClose();
  };

  return (
    <Frame onSave={save} onClose={onClose} saveDisabled={!title}>
      <Row
        icon={
          <span
            aria-hidden
            className="task-check"
            data-priority={toPriority(fields.priority ?? 4)}
          />
        }
      >
        <TitleField
          size="large"
          placeholder="Task name"
          text={draft.text}
          tokens={parsed.tokens}
          onChange={draft.edit}
          onIgnore={draft.ignore}
        />
      </Row>
      <DueRow
        due={due}
        // A recurring task always has a due date.
        onChange={(next) => change(next ? { due: next } : { due: null, recurrence: null })}
      />
      <NotesRow notes={fields.notes} onChange={(notes) => change({ notes })} />
      <RepeatRow
        recurrence={fields.recurrence ?? null}
        due={due}
        onChange={(recurrence) => change({ recurrence })}
      />
      <DraftSubtasks subtasks={subtasks} onChange={setSubtasks} />
      <ProjectRow
        projectId={fields.projectId}
        sectionId={fields.sectionId}
        onPick={(projectId, sectionId) => change({ projectId, sectionId })}
      />
      <LabelsRow
        selected={fields.labels ?? []}
        created={parsed.newLabels}
        onChange={(labels) => change({ labels })}
      />
      <PriorityRow value={fields.priority ?? 4} onChange={(priority) => change({ priority })} />
      <RemindersRow
        reminders={fields.reminders ?? []}
        mode={fields.reminderMode ?? "once"}
        dated={due !== null || start !== null}
        onChange={(reminders, reminderMode) => change({ reminders, reminderMode })}
      />
      <StartRow start={start} hidden={false} onChange={(next) => change({ start: next })} />
    </Frame>
  );
}

function Editor({
  task,
  onClose,
  onAsk,
}: {
  task: Task;
  onClose: () => void;
  onAsk?: (task: Task) => void;
}) {
  const { tasks } = useWorkspaceState();
  const { today, openTask } = useUi();
  const edits = useEdits(task);
  const completion = useCompletion(task);
  const { save } = edits;
  const attach = useAttach(task.id);
  const drop = useFileDrop(attach);
  const done = task.completedAt !== null;
  const parent = task.parentId ? tasks.find((item) => item.id === task.parentId) : undefined;
  const reminders = task.reminders ?? [];

  // A field being typed in saves on blur: blur it before the sheet closes.
  const finish = () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    onClose();
  };

  const remove = async () => {
    onClose();
    await edits.remove();
  };

  return (
    <Frame onSave={finish} onClose={finish} focusClose className="file-drop" {...drop.props}>
      {parent && (
        <button
          type="button"
          className="flex w-full items-center gap-2 border-b border-line px-4 py-3 text-left text-sm text-muted"
          onClick={() => openTask(parent.id)}
        >
          <LuCornerLeftUp aria-hidden size={16} className="shrink-0" />
          <span className="sr-only">Parent task: </span>
          <span className="truncate">{parent.title}</span>
        </button>
      )}
      <Row icon={<TaskToggle task={task} />}>
        <textarea
          aria-label="Task name"
          placeholder="Task name"
          rows={1}
          className={`sheet-input field-sizing-content resize-none text-xl leading-8 font-semibold ${done ? "text-muted line-through" : ""}`}
          value={edits.title}
          maxLength={500}
          onChange={(event) => edits.setTitle(event.target.value.replace(/\n/g, " "))}
          onBlur={edits.saveTitle}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </Row>
      <DueRow due={task.due} onChange={(due) => save({ due })} />
      <NotesRow notes={edits.notes} onChange={edits.setNotes} onBlur={edits.saveNotes} />
      <RepeatRow recurrence={task.recurrence ?? null} due={task.due} onChange={edits.repeat} />
      <Subtasks task={task} />
      <ProjectRow
        projectId={task.projectId}
        sectionId={task.sectionId ?? undefined}
        onPick={edits.move}
      />
      <LabelsRow selected={task.labels} onChange={(labels) => save({ labels })} />
      <Attachments task={task} attach={attach} />
      <PriorityRow value={task.priority} onChange={(priority) => save({ priority })} />
      <RemindersRow
        reminders={reminders}
        mode={task.reminderMode ?? "once"}
        dated={task.due !== null || Boolean(task.start)}
        onChange={(next, reminderMode) => save({ reminders: next, reminderMode })}
      />
      <StartRow
        start={task.start ?? null}
        hidden={startsLater(task, today)}
        onChange={(start) => save({ start })}
      />
      <Row icon={<LuTimer aria-hidden size={ICON} />}>
        <TimeSection task={task} />
      </Row>
      <div className="flex flex-wrap items-center gap-2 px-4 py-4">
        {completion.blocked > 0 ? (
          <button
            type="button"
            className="secondary-button gap-1.5"
            onClick={completion.completeAll}
          >
            <LuListChecks aria-hidden size={15} />
            Complete all
          </button>
        ) : (
          <button type="button" className="secondary-button gap-1.5" onClick={completion.toggle}>
            {done ? <LuRotateCcw aria-hidden size={15} /> : <LuCircleCheck aria-hidden size={15} />}
            {done ? "Reopen" : "Complete"}
          </button>
        )}
        {task.recurrence && !done && (
          <button
            type="button"
            className="secondary-button gap-1.5"
            onClick={edits.completeForever}
          >
            <LuCalendarCheck2 aria-hidden size={15} />
            Complete forever
          </button>
        )}
        {onAsk && (
          <button type="button" className="secondary-button gap-1.5" onClick={() => onAsk(task)}>
            <LuSparkles aria-hidden size={15} />
            Ask AI
          </button>
        )}
        <button type="button" className="danger-button" onClick={remove}>
          <LuTrash2 aria-hidden size={15} />
          Delete task
        </button>
      </div>
      <p className="px-4 pb-6 text-xs text-faint">
        Created {new Date(task.createdAt).toLocaleDateString()}
      </p>
    </Frame>
  );
}

/** The description (notes), growing with its text. */
function NotesRow({
  notes,
  onChange,
  onBlur,
}: {
  notes: string;
  onChange: (notes: string) => void;
  onBlur?: () => void;
}) {
  return (
    <Row icon={<LuAlignLeft aria-hidden size={ICON} />}>
      <textarea
        aria-label="Description"
        placeholder="Description"
        rows={1}
        className="sheet-input field-sizing-content min-h-6 resize-none leading-6"
        value={notes}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
    </Row>
  );
}

/** The field that adds a subtask: Enter (the keyboard's Go) adds it and keeps the field. */
function SubtaskField({ onAdd }: { onAdd: (title: string) => Promise<boolean> | boolean }) {
  const [title, setTitle] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await onAdd(title)) {
      setTitle("");
      field.current?.focus();
    }
  };
  return (
    <form onSubmit={submit}>
      <input
        ref={field}
        aria-label="Add subtask"
        placeholder="Add subtask"
        enterKeyHint="done"
        className="sheet-input"
        value={title}
        maxLength={500}
        onChange={(event) => setTitle(event.target.value)}
      />
    </form>
  );
}

/** A subtask typed into a new task; `key` tells equal titles apart. */
type Subtask = { key: number; title: string };

/** A new task's subtasks: titles only, added once the task is saved. */
function DraftSubtasks({
  subtasks,
  onChange,
}: {
  subtasks: Subtask[];
  onChange: (subtasks: Subtask[]) => void;
}) {
  const next = useRef(0);
  return (
    <Row icon={<LuCornerDownRight aria-hidden size={ICON} />}>
      {subtasks.length > 0 && (
        <ul aria-label="Subtasks" className="flex flex-col">
          {subtasks.map((subtask) => (
            <li key={subtask.key} className="flex min-h-8 items-center gap-2">
              <span className="min-w-0 flex-1 break-words">{subtask.title}</span>
              <button
                type="button"
                className="icon-button"
                aria-label={`Remove subtask ${subtask.title}`}
                onClick={() => onChange(subtasks.filter((item) => item.key !== subtask.key))}
              >
                <LuX aria-hidden size={18} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <SubtaskField
        onAdd={(title) => {
          if (!title.trim()) return false;
          next.current += 1;
          onChange([...subtasks, { key: next.current, title: title.trim() }]);
          return true;
        }}
      />
    </Row>
  );
}

/** An open task's subtasks with their checkboxes (a tap opens one), and the add field. */
function Subtasks({ task }: { task: Task }) {
  const { openTask } = useUi();
  const { listed, done, total, add } = useSubtasks(task);
  return (
    <Row icon={<LuCornerDownRight aria-hidden size={ICON} />}>
      {listed.length > 0 && (
        <ul aria-label={`Subtasks, ${done} of ${total} done`} className="flex flex-col">
          {listed.map((child) => {
            const closed = child.completedAt !== null;
            return (
              <li key={child.id} className="flex min-h-10 items-center gap-3">
                <TaskToggle task={child} />
                <button
                  type="button"
                  className={`min-w-0 flex-1 text-left break-words ${closed ? "text-muted line-through" : "text-fg"}`}
                  onClick={() => openTask(child.id)}
                >
                  {child.title}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <SubtaskField onAdd={add} />
    </Row>
  );
}

/** An open task's files and "Add attachment" (a new task has none until it is saved). */
function Attachments({ task, attach }: { task: Task; attach: (files: File[]) => void }) {
  const { attachments } = useWorkspaceState();
  const input = useRef<HTMLInputElement>(null);
  const files = attachments.filter((attachment) => attachment.taskId === task.id);
  const picked = (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = [...(event.target.files ?? [])];
    event.target.value = "";
    if (chosen.length) attach(chosen);
  };
  const add = () => input.current?.click();
  const picker = <input ref={input} type="file" multiple hidden onChange={picked} />;
  if (files.length === 0) {
    return (
      <>
        <RowButton icon={<LuPaperclip aria-hidden size={ICON} />} onClick={add}>
          <span className="text-muted">Add attachment</span>
        </RowButton>
        {picker}
      </>
    );
  }
  return (
    <Row icon={<LuPaperclip aria-hidden size={ICON} />}>
      <ul aria-label="Attachments" className="-my-2">
        {files.map((attachment) => (
          <AttachmentItem key={attachment.id} attachment={attachment} />
        ))}
      </ul>
      <button type="button" className="min-h-10 text-left text-muted" onClick={add}>
        Add attachment
      </button>
      {picker}
    </Row>
  );
}
