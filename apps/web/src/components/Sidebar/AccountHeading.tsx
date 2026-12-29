import type { Account } from "@taskies/wasm";
import { LinkStatus } from "@web/components/Accounts/LinkedApps";
import { RenameDialog } from "@web/components/Accounts/RenameDialog";
import { Menu } from "@web/components/Menu/Menu";
import { useUi } from "@web/components/Shell/ui";
import { settingsPath } from "@web/routes/path";
import { STATUS_LABEL, useSync } from "@web/sync/hooks";
import type { AccountStatus } from "@web/sync/types";
import { useState } from "react";
import { LuChevronDown, LuPencil, LuRefreshCw, LuSettings } from "react-icons/lu";
import { useNavigate } from "react-router-dom";

/**
 * The heading of an account's projects in the sidebar: its status dot and name, and a menu to
 * rename it, sync it now, or open its settings. A failing account shows why on hover and to
 * screen readers; the others keep syncing.
 */
export function AccountHeading({
  account,
  status,
  collapsed,
  controls,
  onToggle,
}: {
  account: Account;
  status?: AccountStatus;
  collapsed: boolean;
  controls: string;
  onToggle: () => void;
}) {
  const sync = useSync();
  const { run } = useUi();
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const current = status?.status ?? "syncing";
  const links = account.kind === "taskies" ? sync?.links : undefined;
  const habits = links?.view(account.id);
  const milestones =
    links && !links.milestonesUnavailable(account.id)
      ? links.milestonesStatus(account.id)
      : undefined;

  return (
    <div className="group mt-2 flex flex-wrap items-center gap-x-1">
      <button
        type="button"
        className="source-toggle min-w-0 flex-1"
        aria-expanded={!collapsed}
        aria-controls={controls}
        aria-description={status?.message ?? STATUS_LABEL[current]}
        title={status?.message}
        onClick={onToggle}
      >
        <LuChevronDown aria-hidden size={14} />
        <span className="flex-1 truncate">{account.name}</span>
        <span className="sync-dot" data-status={current} aria-hidden />
      </button>
      {sync && (
        <Menu
          label={`Options for ${account.name}`}
          className="size-7 shrink-0 pointer-coarse:size-11"
          items={[
            { label: "Rename", icon: LuPencil, onSelect: () => setRenaming(true) },
            {
              label: "Sync Now",
              icon: LuRefreshCw,
              onSelect: () => run(() => sync.runAccount(account.id, true)),
            },
            {
              label: "Settings",
              icon: LuSettings,
              onSelect: () => navigate(settingsPath("accounts")),
            },
          ]}
        />
      )}
      {(
        [
          ["habits", habits],
          ["milestones", milestones],
        ] as const
      ).map(
        ([app, link]) =>
          link && (
            <span
              key={app}
              className="min-w-0 basis-full px-2 pb-1 pl-8 text-xs text-muted"
              title={link.message}
            >
              <LinkStatus app={app} status={link.status} />
              {link.message && <span className="block truncate text-overdue">{link.message}</span>}
            </span>
          )
      )}
      <RenameDialog open={renaming} account={account} onClose={() => setRenaming(false)} />
    </div>
  );
}
