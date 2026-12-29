import { Menu } from "@web/components/Menu/Menu";
import { useUi } from "@web/components/Shell/ui";
import { useMinute } from "@web/components/Time/useNow";
import path, { settingsPath } from "@web/routes/path";
import { overall, STATUS_LABEL, useSync, useSyncState } from "@web/sync/hooks";
import { agoLabel } from "@web/views/dates";
import {
  LuCircleCheckBig,
  LuCloud,
  LuCloudAlert,
  LuCloudOff,
  LuKeyboard,
  LuRefreshCw,
  LuSettings,
  LuTimer,
} from "react-icons/lu";
import { useNavigate } from "react-router-dom";

/** The letters in the round badge: "John Doe" is JD, "taskies" is T. */
export function initials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words.at(-1)] : words;
  return letters.map((word) => word?.[0]?.toUpperCase() ?? "").join("");
}

/** The foot of the sidebar: who syncs and since when, and a menu for the rest of the app. */
export function SidebarFooter({ onCloseDrawer }: { onCloseDrawer: () => void }) {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const { showHelp } = useUi();
  const navigate = useNavigate();
  const now = useMinute();
  const summary = overall(accounts.map((account) => status[account.id]?.status ?? "syncing"));
  const first = accounts[0];
  const name = first ? first.username || first.name : "This Device";
  const synced = accounts.map((account) => status[account.id]?.syncedAt ?? 0);
  // The account that synced longest ago: everything is at least this fresh.
  const oldest = synced.length ? Math.min(...synced) : 0;
  const trouble = summary !== null && summary !== "synced" && summary !== "syncing";
  const text =
    summary === null
      ? "Not Synced"
      : summary === "synced" && oldest
        ? `Synced ${agoLabel(oldest, now)}`
        : STATUS_LABEL[summary];
  const Icon = summary === null ? LuCloudOff : trouble ? LuCloudAlert : LuCloud;

  return (
    <div className="flex items-center gap-2.5 border-t border-line px-1.5 pt-2.5 max-md:border-0 max-md:px-4 max-md:py-3">
      <span aria-hidden className="avatar">
        {initials(name)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{name}</span>
        <span
          className={`flex items-center gap-1 text-xs ${trouble ? "text-overdue" : "text-muted"}`}
        >
          <Icon aria-hidden size={13} className="shrink-0" />
          <span className="truncate">{text}</span>
        </span>
      </span>
      <Menu
        label="More Options"
        className="size-8"
        items={[
          { label: "Settings", icon: LuSettings, onSelect: () => navigate(path.settings) },
          ...(sync && accounts.length > 0
            ? [
                { label: "Sync Now", icon: LuRefreshCw, onSelect: () => void sync.runAll(true) },
                {
                  label: "Accounts",
                  icon: LuCloud,
                  onSelect: () => {
                    navigate(settingsPath("accounts"));
                    onCloseDrawer();
                  },
                },
              ]
            : []),
          { label: "Keyboard Shortcuts", icon: LuKeyboard, onSelect: showHelp },
          { label: "Time", icon: LuTimer, onSelect: () => navigate(path.time) },
          {
            label: "Completed",
            icon: LuCircleCheckBig,
            onSelect: () => navigate(path.completed),
          },
        ]}
      />
    </div>
  );
}
