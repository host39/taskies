// Which undoable actions get an undo toast. Quieter ones (adding or editing a task) can still be
// undone with Ctrl/Cmd+Z, without a toast after every keystroke of editing.

import type { Undo } from "@web/workspace/workspace";

const TOASTED = new Set([
  "Task completed",
  "Task reopened",
  "Task deleted",
  "Project deleted",
  "Section deleted",
  "Label deleted",
  "Backup imported",
]);

/** How long the undo toast stays. */
export const TOAST_MS = 5000;

/** The undo toast's text, or `null` when the action gets none. */
export function toastLabel(undo: Undo | null): string | null {
  if (!undo) return null;
  // A recurring task that moved to its next date: "Rescheduled to Mon 7 Dec".
  return TOASTED.has(undo.label) || undo.label.startsWith("Rescheduled to ") ? undo.label : null;
}
