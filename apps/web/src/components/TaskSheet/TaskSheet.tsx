import type { Task } from "@taskies/wasm";
import { AttachmentSection, useAttach } from "@web/components/Attachments/AttachmentSection";
import { useFileDrop } from "@web/components/Attachments/files";
import { Dialog } from "@web/components/Dialog/Dialog";
import { Menu } from "@web/components/Menu/Menu";
import { useUi } from "@web/components/Shell/ui";
import { useEdits } from "@web/components/TaskDetail/edits";
import { useCompletion } from "@web/components/TaskRow/completion";
import { TaskToggle } from "@web/components/TaskRow/TaskToggle";
import {
  Fields,
  NotesField,
  Place,
  Subtasks,
  TaskDates,
  TaskLinks,
  TitleRow,
  taskActions,
} from "@web/components/TaskSheet/fields";
import { TimeSection } from "@web/components/Time/TimeSection";
import { useRole } from "@web/sync/hooks";
import { runningEntry } from "@web/views/time";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { LuCheck, LuPlay, LuRotateCcw, LuSquare } from "react-icons/lu";

type TaskSheetProps = {
  /** The open task's id, or `null` when closed. */
  taskId: string | null;
  onClose: () => void;
  /** Opens the AI helper about the task; no action without it. */
  onAsk?: (task: Task) => void;
};

/** An open task on a phone: a sheet from the bottom edge, each change saved at once. */
export function TaskSheet({ taskId, onClose, onAsk }: TaskSheetProps) {
  const { tasks } = useWorkspaceState();
  const task = taskId ? tasks.find((item) => item.id === taskId) : undefined;
  const close = () => {
    // A field being typed in saves on blur.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    onClose();
  };
  return (
    <Dialog open={task !== undefined} onClose={close} label="Task Details" className="task-sheet">
      {task && <Editor key={task.id} task={task} onClose={close} onAsk={onAsk} />}
    </Dialog>
  );
}

function Editor({ task, onClose, onAsk }: Omit<TaskSheetProps, "taskId"> & { task: Task }) {
  const workspace = useWorkspace();
  const { error, timeEntries } = useWorkspaceState();
  const { run } = useUi();
  const edits = useEdits(task);
  const completion = useCompletion(task);
  const role = useRole(task.projectId);
  const attach = useAttach(task.id);
  const drop = useFileDrop(attach);
  const done = task.completedAt !== null;
  const running = runningEntry(timeEntries, task.id);

  const complete = async () => {
    if ((await completion.toggle()) && !done) onClose();
  };

  return (
    <div className="file-drop flex max-h-[inherit] flex-col" {...drop.props}>
      {/* Focused on open, so no keyboard pops up; a tap closes the sheet, as the backdrop does. */}
      <button
        type="button"
        data-autofocus
        className="sheet-grip"
        aria-label="Close Task Details"
        onClick={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {error && (
          <p role="alert" className="pb-2 text-sm text-overdue">
            {error}
          </p>
        )}
        <div className="pb-1 text-sm text-muted">
          <Place task={task} />
        </div>
        <div className="flex items-start gap-3">
          <TaskToggle task={task} className="mt-1" />
          <TitleRow task={task} edits={edits} />
          <Menu
            label="Task Options"
            items={taskActions({ task, edits, completion, role, onClose, onAsk })}
          />
        </div>
        <div className="py-2">
          <NotesField task={task} edits={edits} />
        </div>
        <div className="task-fields">
          <Fields task={task} edits={edits} />
          <TimeSection task={task} />
          <AttachmentSection task={task} attach={attach} />
        </div>
        <div className="flex flex-col gap-4 pt-3">
          <Subtasks task={task} />
          <TaskLinks task={task} />
          <TaskDates task={task} />
        </div>
      </div>
      <div className="grid flex-none grid-cols-2 gap-2.5 px-4 pt-2 pb-3">
        <button
          type="button"
          className="outline-button h-12 justify-center text-base"
          onClick={() =>
            run(() => (running ? workspace.stopTimer(running.id) : workspace.startTimer(task.id)))
          }
        >
          {running ? <LuSquare aria-hidden size={16} /> : <LuPlay aria-hidden size={16} />}
          {running ? "Stop Timer" : "Start Timer"}
        </button>
        <button
          type="button"
          className="solid-button h-12 justify-center text-base"
          disabled={role === "viewer"}
          onClick={complete}
        >
          {done ? <LuRotateCcw aria-hidden size={16} /> : <LuCheck aria-hidden size={16} />}
          {done ? "Reopen" : "Complete"}
        </button>
      </div>
    </div>
  );
}
