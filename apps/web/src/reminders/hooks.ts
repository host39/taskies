import type { Notifier, Reminders } from "@web/reminders/reminders";
import { createContext, useContext } from "react";

export type RemindersValue = { reminders: Reminders; notifier: Notifier; native: boolean };

export const RemindersContext = createContext<RemindersValue | null>(null);

/** The reminder timer and its notifier; `null` where none runs (tests of other screens). */
export function useReminders(): RemindersValue | null {
  return useContext(RemindersContext);
}
