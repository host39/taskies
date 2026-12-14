import type { MenuItem } from "@web/components/Menu/Menu";
import { runningEntry } from "@web/views/time";
import type { Workspace } from "@web/workspace/workspace";
import { LuPause, LuPlay, LuSquare } from "react-icons/lu";

/** Start, or pause, resume and stop, for a task's "..." menu. */
export function timerItems(
  workspace: Workspace,
  run: (action: () => Promise<unknown>) => Promise<boolean>,
  taskId: string
): MenuItem[] {
  const entry = runningEntry(workspace.getState().timeEntries, taskId);
  if (!entry) {
    return [
      {
        label: "Start Timer",
        icon: LuPlay,
        onSelect: () => run(() => workspace.startTimer(taskId)),
      },
    ];
  }
  const stop: MenuItem = {
    label: "Stop Timer",
    icon: LuSquare,
    onSelect: () => run(() => workspace.stopTimer(entry.id)),
  };
  if (entry.pausedAt === null) {
    return [
      {
        label: "Pause Timer",
        icon: LuPause,
        onSelect: () => run(() => workspace.pauseTimer(entry.id)),
      },
      stop,
    ];
  }
  return [
    {
      label: "Resume Timer",
      icon: LuPlay,
      onSelect: () => run(() => workspace.resumeTimer(entry.id)),
    },
    stop,
  ];
}
