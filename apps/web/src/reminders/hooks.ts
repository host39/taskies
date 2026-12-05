import type { Notifier, Reminders } from "@web/reminders/reminders";
import { createContext, useContext } from "react";

/** Where Taskies runs: a browser tab, the desktop app, or the phone app. */
export type Platform = "browser" | "desktop" | "mobile";

export type RemindersValue = { reminders: Reminders; notifier: Notifier; platform: Platform };

export const RemindersContext = createContext<RemindersValue | null>(null);

/** The reminder timer and its notifier; `null` where none runs (tests of other screens). */
export function useReminders(): RemindersValue | null {
  return useContext(RemindersContext);
}
