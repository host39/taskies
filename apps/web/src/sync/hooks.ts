import type { Account } from "@taskies/wasm";
import type { Sync, SyncState } from "@web/sync/engine";
import { type ListRole, projectShare } from "@web/sync/shares";
import type { Status } from "@web/sync/types";
import { useWorkspaceState, useWorkspaceValue } from "@web/workspace/hooks";
import { createContext, useContext, useSyncExternalStore } from "react";

export const SyncContext = createContext<Sync | null>(null);

/** The sync engine; `null` where none runs (tests of other screens). */
export function useSync(): Sync | null {
  return useContext(SyncContext);
}

const EMPTY: SyncState = { accounts: [], status: {} };
const none = () => () => undefined;
const empty = () => EMPTY;

/** Accounts and their status; re-renders on every change. */
export function useSyncState(): SyncState {
  const sync = useSync();
  return useSyncExternalStore(
    sync?.subscribe ?? none,
    sync?.getState ?? empty,
    sync?.getState ?? empty
  );
}

export function useSyncValue<T>(select: (state: SyncState) => T): T {
  const sync = useSync();
  const read = () => select(sync?.getState() ?? EMPTY);
  return useSyncExternalStore(sync?.subscribe ?? none, read, read);
}

/**
 * The accounts a project may be made in or moved to: Taskies accounts, and CalDAV accounts
 * unless end-to-end encryption is on for a Taskies account.
 */
export function useProjectAccounts(): Account[] {
  const sync = useSync();
  useSyncState();
  return sync?.projectAccounts() ?? [];
}

/** The project's shared list membership, if any. */
export function useProjectShare(projectId: string | undefined) {
  const { accounts } = useSyncState();
  const { projects } = useWorkspaceState();
  return projectShare(
    accounts,
    projects.find((project) => project.id === projectId)
  );
}

/** What the user may do in the project when it is shared. */
export function useRole(projectId: string | undefined): ListRole | undefined {
  const project = useWorkspaceValue(({ projects }) => projects.find(({ id }) => id === projectId));
  return useSyncValue(({ accounts }) => projectShare(accounts, project)?.role);
}

/** Words for a status, as the indicator and the settings page show them. */
export const STATUS_LABEL: Record<Status, string> = {
  synced: "Synced",
  syncing: "Syncing",
  offline: "Offline",
  error: "Sync error",
  signedOut: "Signed out",
  locked: "Locked",
};

/** The one status that sums up several accounts: trouble first, then work in progress. */
export function overall(statuses: Status[]): Status | null {
  if (!statuses.length) return null;
  for (const status of ["error", "signedOut", "locked", "offline", "syncing"] as const) {
    if (statuses.includes(status)) return status;
  }
  return "synced";
}
