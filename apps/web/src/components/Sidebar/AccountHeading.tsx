import type { Account } from "@taskies/wasm";
import { RenameDialog } from "@web/components/Accounts/RenameDialog";
import { Menu } from "@web/components/Menu/Menu";
import { useUi } from "@web/components/Shell/ui";
import { settingsPath } from "@web/routes/path";
import { STATUS_LABEL, useSync } from "@web/sync/hooks";
import type { AccountStatus } from "@web/sync/types";
import { useState } from "react";
import { LuPencil, LuRefreshCw, LuSettings } from "react-icons/lu";
import { useNavigate } from "react-router-dom";

/**
 * The heading of an account's projects in the sidebar: its status dot and name, and a menu to
 * rename it, sync it now, or open its settings. A failing account shows why on hover and to
 * screen readers; the others keep syncing.
 */
export function AccountHeading({ account, status }: { account: Account; status?: AccountStatus }) {
  const sync = useSync();
  const { run } = useUi();
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const current = status?.status ?? "syncing";

  return (
    <li
      title={status?.message}
      className="group flex items-center gap-2 px-2 pt-3 pb-1 text-xs font-semibold text-muted"
    >
      <span className="sync-dot" data-status={current} aria-hidden />
      <span className="flex-1 truncate">{account.name}</span>
      <span className="sr-only">
        , {STATUS_LABEL[current]}
        {status?.message ? `: ${status.message}` : ""}
      </span>
      {sync && (
        <Menu
          label={`Options for ${account.name}`}
          className="-my-1.5 size-6 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
          items={[
            { label: "Rename", icon: LuPencil, onSelect: () => setRenaming(true) },
            {
              label: "Sync now",
              icon: LuRefreshCw,
              onSelect: () => run(() => sync.run(account.id, true)),
            },
            {
              label: "Account settings",
              icon: LuSettings,
              onSelect: () => navigate(settingsPath("accounts")),
            },
          ]}
        />
      )}
      <RenameDialog open={renaming} account={account} onClose={() => setRenaming(false)} />
    </li>
  );
}
