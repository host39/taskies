import type { Task } from "@taskies/wasm";
import { AttachmentSection, useAttach } from "@web/components/Attachments/AttachmentSection";
import { useFileDrop } from "@web/components/Attachments/files";
import { Dialog } from "@web/components/Dialog/Dialog";
import { Menu } from "@web/components/Menu/Menu";
import { useMedia } from "@web/components/Shell/useMedia";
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
import { TaskPanel } from "@web/components/TaskSheet/TaskPanel";
import { TimeSection } from "@web/components/Time/TimeSection";
import { useRole } from "@web/sync/hooks";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type ReactNode, useEffect } from "react";

type TaskDetailProps = {
  taskId: string | null;
  onClose: () => void;
  /** Opens the AI helper about the task; no action without it. */
  onAsk?: (task: Task) => void;
};

/** Room for the sidebar, a list and the panel side by side. */
const DOCKED = "(min-width: 1100px)";

/**
 * An open task on a wide screen: a panel docked beside the page, which stays usable, or a dialog
 * over it when there is no room for both.
 */
export function TaskDetail({ taskId, onClose, onAsk }: TaskDetailProps) {
  const { tasks } = useWorkspaceState();
  const docked = useMedia(DOCKED, true);
  const task = tasks.find((item) => item.id === taskId);
  const close = () => {
    // A field being typed in saves on blur.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    onClose();
  };
  const editor = task && <Editor key={task.id} task={task} onClose={close} onAsk={onAsk} />;
  if (docked) return editor ? <Docked onClose={close}>{editor}</Docked> : null;
  return (
    <Dialog open={task !== undefined} onClose={close} label="Task Details" className="detail-sheet">
      {editor}
    </Dialog>
  );
}

function Docked({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("dialog[open], [popover]:popover-open")) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  return (
    <aside aria-label="Task Details" className="w-[23.75rem] shrink-0 border-l border-line">
      {children}
    </aside>
  );
}

function Editor({ task, onClose, onAsk }: Omit<TaskDetailProps, "taskId"> & { task: Task }) {
  const { error } = useWorkspaceState();
  const edits = useEdits(task);
  const completion = useCompletion(task);
  const role = useRole(task.projectId);
  const attach = useAttach(task.id);
  const drop = useFileDrop(attach);

  return (
    <TaskPanel
      place={<Place task={task} />}
      onClose={onClose}
      className="file-drop"
      {...drop.props}
      actions={
        <Menu
          label="Task Options"
          className="square-button"
          items={taskActions({ task, edits, completion, role, onClose, onAsk })}
        />
      }
      footer={<TaskDates task={task} />}
    >
      {error && (
        <p role="alert" className="text-sm text-overdue">
          {error}
        </p>
      )}
      <div className="flex items-start gap-2.5">
        <TaskToggle task={task} className="mt-1" />
        <TitleRow task={task} edits={edits} />
      </div>
      <NotesField task={task} edits={edits} />
      <div className="task-fields">
        <Fields task={task} edits={edits} />
        <TimeSection task={task} />
        <AttachmentSection task={task} attach={attach} />
      </div>
      <Subtasks task={task} />
      <TaskLinks task={task} />
    </TaskPanel>
  );
}
