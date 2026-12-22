// What a task row says about the task outside this app: the linked app it comes from, and whether
// its last change still waits to reach the account.

import type { LinkApp, Task } from "@taskies/wasm";
import type { Sync, SyncState } from "@web/sync/engine";
import { useSync, useSyncState } from "@web/sync/hooks";
import { projectAccounts } from "@web/sync/outbox";
import { useWorkspace } from "@web/workspace/hooks";
import { LuFlame, LuGoal } from "react-icons/lu";

type Source = Exclude<LinkApp, "taskies">;

const APPS = {
  habits: { name: "Habits", icon: LuFlame },
  milestones: { name: "Milestones", icon: LuGoal },
} as const;

/** The app a task is linked to, if any. */
export function useSource(task: Task): Source | null {
  const link = task.links?.find((item) => item.app !== "taskies");
  return link ? (link.app as Source) : null;
}

/** A small tag naming the linked app. */
export function SourceTag({ app }: { app: Source }) {
  const { name, icon: Icon } = APPS[app];
  return (
    <span className="source-tag" data-app={app}>
      <Icon aria-hidden size={11} />
      {name}
    </span>
  );
}

/**
 * Whether the task's change waits for an account that cannot sync right now. While an account
 * syncs normally a change waits for seconds only, so nothing shows then.
 */
export function useWaiting(task: Task): boolean {
  const workspace = useWorkspace();
  const sync = useSync();
  const { status } = useSyncState();
  if (!sync) return false;
  const account = projectAccounts(workspace.getState().projects).get(task.projectId);
  return waiting(sync, status, account, task.id);
}

/** `useWaiting` for a task of a known account. */
export function waiting(
  sync: Sync,
  status: SyncState["status"],
  account: string | null | undefined,
  task: string
): boolean {
  if (!account) return false;
  const current = status[account]?.status;
  if (!current || current === "synced" || current === "syncing") return false;
  return sync.taskHasPendingChange(account, task);
}
