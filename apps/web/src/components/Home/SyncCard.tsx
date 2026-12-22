import { waiting } from "@web/components/TaskRow/source";
import { useMinute } from "@web/components/Time/useNow";
import { STATUS_LABEL, useSync, useSyncState } from "@web/sync/hooks";
import { projectAccounts } from "@web/sync/outbox";
import { agoLabel } from "@web/views/dates";
import { useWorkspaceState } from "@web/workspace/hooks";
import { LuCloud, LuCloudAlert, LuCloudUpload } from "react-icons/lu";

/** Home's sync state: each account and when it last synced, and the tasks still waiting. */
export function SyncCard() {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const { tasks, projects } = useWorkspaceState();
  const now = useMinute();
  if (!sync || accounts.length === 0) return null;
  const owners = projectAccounts(projects);
  const left = tasks.filter((task) => waiting(sync, status, owners.get(task.projectId), task.id));
  return (
    <section aria-label="Sync" className="side-card">
      <header>
        <h2>Sync</h2>
        <button
          type="button"
          className="outline-button h-7 px-2.5 text-xs"
          onClick={() => void sync.runAll(true)}
        >
          Sync Now
        </button>
      </header>
      <ul className="side-list">
        {accounts.map((account) => {
          const state = status[account.id];
          const fine = !state || state.status === "synced" || state.status === "syncing";
          const Icon = fine ? LuCloud : LuCloudAlert;
          return (
            <li key={account.id}>
              <Icon
                aria-hidden
                size={15}
                className={`shrink-0 ${fine ? "text-today" : "text-overdue"}`}
              />
              <span className="min-w-0 flex-1 truncate">{account.name}</span>
              <span className={`text-xs ${fine ? "text-muted" : "text-overdue"}`}>
                {state?.status === "synced" && state.syncedAt
                  ? agoLabel(state.syncedAt, now)
                  : STATUS_LABEL[state?.status ?? "syncing"]}
              </span>
            </li>
          );
        })}
        {left.length > 0 && (
          <li>
            <LuCloudUpload aria-hidden size={15} className="shrink-0 text-warning" />
            <span className="flex-1">Not Yet Synced</span>
            <span className="text-xs text-warning">
              {left.length} {left.length === 1 ? "Task" : "Tasks"}
            </span>
          </li>
        )}
      </ul>
    </section>
  );
}
