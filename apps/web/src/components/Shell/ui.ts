// What the pages share with the shell: the open task, quick add, today's date, and a way to
// report a failed action. The shell (`Shell.tsx`) provides it.

import { createContext, useContext } from "react";

/** What a new task starts with: its project, section, due date (`YYYY-MM-DD`), and labels. */
export type Defaults = {
  projectId?: string;
  sectionId?: string;
  date?: string;
  labels?: string[];
  /** 1 to 4 (a board's priority column). */
  priority?: number;
  /** No due date, whatever the defaults say (a board's "No date" column). */
  undated?: boolean;
};

/** What the filter editor opens with: an existing filter's id, or a new filter's fields. */
export type FilterDraft = { id?: string; name?: string; query?: string };

export type Ui = {
  /** The local date, `YYYY-MM-DD`; changes at midnight. */
  today: string;
  openTask: (id: string) => void;
  quickAdd: (defaults?: Defaults) => void;
  /** Opens the filter editor, empty, prefilled, or on a saved filter. */
  editFilter: (draft?: FilterDraft) => void;
  /** Opens the keyboard shortcuts. */
  showHelp: () => void;
  /** Runs an action; a failure shows in the error toast instead of rejecting. */
  run: (action: () => Promise<unknown>) => Promise<boolean>;
};

export const UiContext = createContext<Ui | null>(null);

export function useUi(): Ui {
  const ui = useContext(UiContext);
  if (!ui) {
    throw new Error("useUi needs the Shell");
  }
  return ui;
}

export function message(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Something went wrong";
}
