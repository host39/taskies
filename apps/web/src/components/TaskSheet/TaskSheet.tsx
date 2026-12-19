import type { Task } from "@taskies/wasm";
import { AttachmentItem, useAttach } from "@web/components/Attachments/AttachmentSection";
import { useFileDrop } from "@web/components/Attachments/files";
import { Dialog } from "@web/components/Dialog/Dialog";
import { type Defaults, message, useUi } from "@web/components/Shell/ui";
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
import { DetailGroup, TaskPanel } from "@web/components/TaskSheet/TaskPanel";
import { TimeSection } from "@web/components/Time/TimeSection";
import { toPriority } from "@web/views/priority";
import { startsLater } from "@web/views/start";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type ChangeEvent, type ComponentProps, type FormEvent, useRef, useState } from "react";
import {
  LuAlignLeft,
  LuCalendarCheck2,
  LuCornerDownRight,
  LuCornerLeftUp,
  LuListChecks,
  LuPaperclip,
  LuSave,
  LuSparkles,
  LuTrash2,
  LuX,
} from "react-icons/lu";

const ICON = 24;

type NewTaskSheetProps = {
  /** The new task's defaults while open; `null` when closed. */
  defaults: Defaults | null;
  onClose: () => void;
};

/** The full draft editor opens alongside the list, or full screen on a phone. */
export function NewTaskSheet({ defaults, onClose }: NewTaskSheetProps) {
  return (
    <Dialog
      open={defaults !== null}
      onClose={onClose}
      label="New Task"
      className="detail-sheet max-md:w-full"
    >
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
    <Dialog open={task !== undefined} onClose={onClose} label="Task Details" className="task-sheet">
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
  const { openTask } = useUi();
  const draft = useDraft(defaults);
  const { fields, title, parsed, change } = draft;
  const [subtasks, setSubtasks] = useState<Subtask[]>([]);
  const [subtaskTitle, setSubtaskTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const due = fields.due ?? null;
  const start = fields.start ?? null;

  const save = async (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!title || saving) return;
    const button = event.currentTarget;
    setSaving(true);
    setError(undefined);
    try {
      const children = subtasks.map((item) => item.title);
      if (subtaskTitle.trim()) children.push(subtaskTitle.trim());
      const task = await saveDraft(workspace, draft, children);
      if (!button.isConnected) return;
      onClose();
      openTask(task.id);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <TaskPanel
      title="New Task"
      onClose={onClose}
      footer={
        <>
          {error && (
            <p role="alert" className="mb-2 text-sm text-overdue">
              {error}
            </p>
          )}
          <div className="flex justify-end">
            <button
              type="button"
              className="primary-button max-md:w-full"
              disabled={!title || saving}
              onClick={save}
            >
              {saving ? "Creating…" : "Create Task"}
            </button>
          </div>
        </>
      }
    >
      <div className="task-panel-summary">
        <Row
          className="task-panel-title"
          icon={
            <span
              aria-hidden
              className="task-check"
              data-priority={toPriority(fields.priority ?? 4)}
            >
              <span className="task-check-mark" />
            </span>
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
        <NotesRow notes={fields.notes} onChange={(notes) => change({ notes })} />
      </div>
      <DetailGroup title="Schedule">
        <DueRow
          due={due}
          onChange={(next) => change(next ? { due: next } : { due: null, recurrence: null })}
        />
        <StartRow start={start} onChange={(next) => change({ start: next })} />
        <RepeatRow
          recurrence={fields.recurrence ?? null}
          due={due}
          onChange={(recurrence) => change({ recurrence })}
        />
        <RemindersRow
          reminders={fields.reminders ?? []}
          mode={fields.reminderMode ?? "once"}
          start={start}
          due={due}
          onChange={(reminders, reminderMode) => change({ reminders, reminderMode })}
        />
      </DetailGroup>
      <DetailGroup title="Organization">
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
      </DetailGroup>
      <DetailGroup title="Subtasks">
        <DraftSubtasks subtasks={subtasks} onChange={setSubtasks} onDraft={setSubtaskTitle} />
      </DetailGroup>
    </TaskPanel>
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
  const { tasks, error } = useWorkspaceState();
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
      {error && (
        <p role="alert" className="px-4 py-2 text-sm text-overdue">
          {error}
        </p>
      )}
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
        start={task.start ?? null}
        due={task.due}
        onChange={(next, reminderMode) => save({ reminders: next, reminderMode })}
      />
      <StartRow
        start={task.start ?? null}
        hidden={startsLater(task, today)}
        onChange={(start) => save({ start })}
      />
      <TimeSection task={task} />
      {/* Complete and Reopen are the checkbox at the top; these rows cover the rest. */}
      {completion.blocked > 0 && (
        <RowButton icon={<LuListChecks aria-hidden size={ICON} />} onClick={completion.completeAll}>
          Complete All
        </RowButton>
      )}
      {task.recurrence && !done && (
        <RowButton
          icon={<LuCalendarCheck2 aria-hidden size={ICON} />}
          onClick={edits.completeForever}
        >
          Complete Forever
        </RowButton>
      )}
      {onAsk && (
        <RowButton icon={<LuSparkles aria-hidden size={ICON} />} onClick={() => onAsk(task)}>
          Ask AI
        </RowButton>
      )}
      <RowButton
        icon={<LuTrash2 aria-hidden size={ICON} />}
        className="text-overdue"
        onClick={remove}
      >
        Delete Task
      </RowButton>
      <p className="px-4 pt-4 pb-6 text-xs text-faint">
        Created {new Date(task.createdAt).toLocaleDateString()}
      </p>
    </Frame>
  );
}

/** The description (notes), growing with its text. */
export function NotesRow({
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
function SubtaskField({
  onAdd,
  onDraft,
}: {
  onAdd: (title: string) => Promise<boolean> | boolean;
  onDraft?: (title: string) => void;
}) {
  const [title, setTitle] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await onAdd(title)) {
      setTitle("");
      onDraft?.("");
      field.current?.focus();
    }
  };
  return (
    <form onSubmit={submit}>
      <input
        ref={field}
        aria-label="Add Subtask"
        placeholder="Add Subtask"
        enterKeyHint="done"
        className="sheet-input"
        value={title}
        maxLength={500}
        onChange={(event) => {
          setTitle(event.target.value);
          onDraft?.(event.target.value);
        }}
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
  onDraft,
}: {
  subtasks: Subtask[];
  onChange: (subtasks: Subtask[]) => void;
  onDraft: (title: string) => void;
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
        onDraft={onDraft}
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
export function Subtasks({ task }: { task: Task }) {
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

/** An open task's files and "Add Attachment" (a new task has none until it is saved). */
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
          <span className="text-muted">Add Attachment</span>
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
        Add Attachment
      </button>
      {picker}
    </Row>
  );
}
