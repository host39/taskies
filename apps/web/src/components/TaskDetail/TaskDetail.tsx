import type { Task } from "@taskies/wasm";
import { AttachmentSection, useAttach } from "@web/components/Attachments/AttachmentSection";
import { useFileDrop } from "@web/components/Attachments/files";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { useEdits } from "@web/components/TaskDetail/edits";
import { useCompletion } from "@web/components/TaskRow/completion";
import { TaskToggle } from "@web/components/TaskRow/TaskToggle";
import { Row } from "@web/components/TaskSheet/Row";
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
import { NotesRow, Subtasks } from "@web/components/TaskSheet/TaskSheet";
import { TimeSection } from "@web/components/Time/TimeSection";
import { isNative } from "@web/native";
import { useSync, useSyncState } from "@web/sync/hooks";
import { openExternal } from "@web/sync/return";
import { useWorkspaceState } from "@web/workspace/hooks";
import {
  LuCalendarCheck2,
  LuCornerLeftUp,
  LuExternalLink,
  LuListChecks,
  LuSparkles,
  LuTrash2,
} from "react-icons/lu";

type TaskDetailProps = {
  taskId: string | null;
  onClose: () => void;
  onAsk?: (task: Task) => void;
};

export function TaskDetail({ taskId, onClose, onAsk }: TaskDetailProps) {
  const { tasks } = useWorkspaceState();
  const task = tasks.find((item) => item.id === taskId);
  const close = () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    onClose();
  };
  return (
    <Dialog open={task !== undefined} onClose={close} label="Task Details" className="detail-sheet">
      {task && <Editor key={task.id} task={task} onClose={close} onAsk={onAsk} />}
    </Dialog>
  );
}

function Editor({ task, onClose, onAsk }: Omit<TaskDetailProps, "taskId"> & { task: Task }) {
  const { tasks, error } = useWorkspaceState();
  const { openTask } = useUi();
  const edits = useEdits(task);
  const { save } = edits;
  const completion = useCompletion(task);
  const attach = useAttach(task.id);
  const drop = useFileDrop(attach);
  const done = task.completedAt !== null;
  const parent = tasks.find((item) => item.id === task.parentId);

  return (
    <TaskPanel
      title="Task Details"
      onClose={onClose}
      className="file-drop"
      {...drop.props}
      actions={
        onAsk && (
          <button type="button" className="secondary-button gap-1.5" onClick={() => onAsk(task)}>
            <LuSparkles aria-hidden size={15} />
            Ask AI
          </button>
        )
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-muted">
            Created {new Date(task.createdAt).toLocaleDateString()}
          </span>
          <button
            type="button"
            className="danger-button"
            onClick={() => {
              onClose();
              void edits.remove();
            }}
          >
            <LuTrash2 aria-hidden size={15} />
            Delete Task
          </button>
        </div>
      }
    >
      {error && (
        <p role="alert" className="text-sm text-overdue">
          {error}
        </p>
      )}
      {parent && (
        <button
          type="button"
          className="inline-flex max-w-full items-center gap-2 rounded-md text-sm text-muted hover:text-fg"
          onClick={() => openTask(parent.id)}
        >
          <LuCornerLeftUp aria-hidden size={15} className="shrink-0" />
          <span className="sr-only">Parent task: </span>
          <span className="truncate">{parent.title}</span>
        </button>
      )}
      <div className="task-panel-summary">
        <Row icon={<TaskToggle task={task} />} className="task-panel-title">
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
        <NotesRow notes={edits.notes} onChange={edits.setNotes} onBlur={edits.saveNotes} />
      </div>
      <DetailGroup title="Schedule">
        <DueRow due={task.due} onChange={(due) => save({ due })} />
        <StartRow start={task.start ?? null} onChange={(start) => save({ start })} />
        <RepeatRow recurrence={task.recurrence ?? null} due={task.due} onChange={edits.repeat} />
        <RemindersRow
          reminders={task.reminders ?? []}
          mode={task.reminderMode ?? "once"}
          start={task.start ?? null}
          due={task.due}
          onChange={(reminders, reminderMode) => save({ reminders, reminderMode })}
        />
        {task.recurrence && !done && (
          <div className="task-panel-extra">
            <button
              type="button"
              className="secondary-button gap-1.5"
              onClick={edits.completeForever}
            >
              <LuCalendarCheck2 aria-hidden size={15} />
              Complete Forever
            </button>
          </div>
        )}
      </DetailGroup>
      <DetailGroup title="Organization">
        <ProjectRow
          projectId={task.projectId}
          sectionId={task.sectionId ?? undefined}
          onPick={edits.move}
        />
        <LabelsRow selected={task.labels} onChange={(labels) => save({ labels })} />
        <PriorityRow value={task.priority} onChange={(priority) => save({ priority })} />
      </DetailGroup>
      <DetailGroup title="Subtasks">
        <Subtasks task={task} />
        {completion.blocked > 0 && (
          <div className="task-panel-extra">
            <button
              type="button"
              className="secondary-button gap-1.5"
              onClick={completion.completeAll}
            >
              <LuListChecks aria-hidden size={15} />
              Complete All
            </button>
          </div>
        )}
      </DetailGroup>
      <TimeSection task={task} />
      <AttachmentSection task={task} attach={attach} />
      <TaskLinks task={task} />
    </TaskPanel>
  );
}

function TaskLinks({ task }: { task: Task }) {
  const sync = useSync();
  useSyncState();
  const habits = sync?.links.url(task);
  const milestones = sync?.links.milestonesUrl(task);
  return (
    <>
      {habits && <PeerLink url={habits} title="Open in Habits" />}
      {milestones && <PeerLink url={milestones} title="Open in Milestones" />}
    </>
  );
}

function PeerLink({ url, title }: { url: string; title: string }) {
  const { run } = useUi();

  return (
    <a
      className="chip"
      href={url}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        if (!isNative()) return;
        event.preventDefault();
        void run(() => openExternal(url));
      }}
    >
      <LuExternalLink aria-hidden size={13} />
      {title}
    </a>
  );
}
