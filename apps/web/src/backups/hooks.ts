import type { AppBackupState, AppBackups } from "@web/backups/app";
import { createContext, useContext, useSyncExternalStore } from "react";

export const AppBackupsContext = createContext<AppBackups | null>(null);

export function useAppBackups(): AppBackups | null {
  return useContext(AppBackupsContext);
}

const none = () => () => undefined;
const empty = () => undefined;

/** The settings and status of scheduled app backups, updated as they change. */
export function useAppBackupState(): AppBackupState | undefined {
  const backups = useAppBackups();
  return useSyncExternalStore(
    backups?.subscribe ?? none,
    backups?.getState ?? empty,
    backups?.getState ?? empty
  );
}
