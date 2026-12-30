import type { Due, Task } from "@taskies/wasm";
import { LabelsDialog } from "@web/components/Pickers/LabelPicker";
import { useUi } from "@web/components/Shell/ui";
import { DateDialog } from "@web/components/TaskSheet/DateDialog";
import { ProjectDialog } from "@web/components/TaskSheet/ProjectDialog";
import { isTyping, taskKey } from "@web/shortcuts";
import { runningEntry } from "@web/views/time";
import { useWorkspace } from "@web/workspace/hooks";
import type { Workspace } from "@web/workspace/workspace";
import { type KeyboardEvent, type ReactNode, useState } from "react";

type Picker = "date" | "labels" | "move";

/** A new due date: keeping the time moves the start date along, as a calendar drop does. */
function moveDue(workspace: Workspace, task: Task, due: Due | null): Promise<unknown> {
  if (due && due.time === (task.due?.time ?? null))
    return workspace.rescheduleTask(task.id, due.date);
  return workspace.updateTask(task.id, { due });
}

/**
 * The keys of a focused task (complete, date, priority, labels, project, timer, delete) and the
 * dialogs some of them open. `complete` ticks the task the way its row does.
 */
export function useTaskKeys(task: Task, complete: () => void) {
  const workspace = useWorkspace();
  const { run, deleteRecords } = useUi();
  const [picker, setPicker] = useState<Picker | null>(null);
  const close = () => setPicker(null);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const inRow = event.currentTarget.contains(event.target as Node);
    const elsewhere = (event.target as HTMLElement).closest("dialog, [popover]") !== null;
    if (!inRow || elsewhere || event.isPropagationStopped()) return;
    if (event.defaultPrevented || isTyping(event.target)) return;
    const key = taskKey(event.nativeEvent);
    if (!key) return;
    event.preventDefault();
    if (typeof key === "object") {
      run(() => workspace.updateTask(task.id, { priority: key.priority }));
      return;
    }
    const actions = {
      complete,
      date: () => setPicker("date"),
      labels: () => setPicker("labels"),
      move: () => setPicker("move"),
      timer: () => {
        const entry = runningEntry(workspace.getState().timeEntries, task.id);
        run(() => (entry ? workspace.stopTimer(entry.id) : workspace.startTimer(task.id)));
      },
      delete: () => deleteRecords({ kind: "task", id: task.id }),
    };
    actions[key]();
  };

  const dialogs: ReactNode = picker && (
    <>
      <DateDialog
        open={picker === "date"}
        label="Due Date"
        value={task.due}
        onSave={(due) => {
          close();
          run(() => moveDue(workspace, task, due));
        }}
        onClose={close}
      />
      <LabelsDialog
        open={picker === "labels"}
        selected={task.labels}
        onChange={(labels) => run(() => workspace.updateTask(task.id, { labels }))}
        onClose={close}
      />
      <ProjectDialog
        open={picker === "move"}
        projectId={task.projectId}
        sectionId={task.sectionId ?? undefined}
        onPick={(projectId, sectionId) => {
          close();
          run(() => workspace.moveTask(task.id, { projectId, sectionId }));
        }}
        onClose={close}
      />
    </>
  );
  return { onKeyDown, dialogs, pick: setPicker };
}
