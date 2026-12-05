import { overall, STATUS_LABEL, useSync, useSyncState } from "@web/sync/hooks";
import { LuRefreshCw } from "react-icons/lu";

/** The sync status of every account in one dot; a click syncs now. Hidden without accounts. */
export function SyncIndicator() {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const summary = overall(accounts.map((account) => status[account.id]?.status ?? "syncing"));
  if (!sync || !summary) return null;
  const details = accounts
    .map((account) => `${account.name}: ${STATUS_LABEL[status[account.id]?.status ?? "syncing"]}`)
    .join(", ");
  return (
    <button
      type="button"
      className="icon-button relative"
      aria-label={`${STATUS_LABEL[summary]}. Sync now`}
      title={`${details}. Click to sync now.`}
      onClick={() => void sync.runAll(true)}
    >
      <LuRefreshCw
        aria-hidden
        size={17}
        className={summary === "syncing" ? "animate-spin [animation-duration:2s]" : undefined}
      />
      <span className="sync-dot absolute right-1 bottom-1" data-status={summary} aria-hidden />
    </button>
  );
}
