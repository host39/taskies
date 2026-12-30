// Ticking a task's checkbox, the same wherever a task shows one. A parent that open subtasks hold
// back (the domain's `blockers`) gets a stacked checkbox, and ticking it explains why and offers
// "Complete all", which finishes the subtasks and the parent in one undo step.

import { blockers, type Task } from "@taskies/wasm";
import type { MenuItem } from "@web/components/Menu/Menu";
import { message, useUi } from "@web/components/Shell/ui";
import { descendantTasks, subtasks } from "@web/views/tree";
import { useWorkspace, useWorkspaceValue } from "@web/workspace/hooks";
import { LuListChecks } from "react-icons/lu";

/** How many open subtasks hold the task back (0 when none do), and its completion actions. */
export function useCompletion(task: Task) {
  const workspace = useWorkspace();
  const { run, notify } = useUi();
  const open = task.completedAt === null;
  const childCount = useWorkspaceValue(({ tasks }) => subtasks(tasks, task.id).length);
  // The domain checks the project of each child against its parent, including this root.
  const blocked = useWorkspaceValue(({ tasks }) =>
    open && subtasks(tasks, task.id).length
      ? blockers([task, ...descendantTasks(tasks, task.id)], task.id).length
      : 0
  );

  const completeAll = () => run(() => workspace.completeAll(task.id));

  /** Completes or reopens the task; a held back parent gets the domain's reason and an action. */
  const toggle = async (): Promise<boolean> => {
    if (!blocked) return run(() => workspace.toggleTask(task.id));
    try {
      await workspace.toggleTask(task.id);
      return true;
    } catch (reason) {
      notify({
        text: message(reason),
        action: { label: "Complete All", onSelect: () => void completeAll() },
      });
      return false;
    }
  };

  return { blocked, hasSubtasks: childCount > 0, toggle, completeAll };
}

/** "Complete all" for a task menu, while open subtasks hold the task back. */
export function completeAllItems(blocked: number, completeAll: () => void): MenuItem[] {
  if (!blocked) return [];
  return [{ label: "Complete All", icon: LuListChecks, onSelect: completeAll }];
}

/** The checkbox's hint for a held back parent. */
export function blockedHint(blocked: number): string {
  const count = blocked === 1 ? "1 open subtask" : `${blocked} open subtasks`;
  return `${count}: finish ${blocked === 1 ? "it" : "them"} first, or use Complete All`;
}
