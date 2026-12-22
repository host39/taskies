import type { Account } from "@taskies/wasm";
import { useSharing } from "@web/components/Sharing/useSharing";
import { useUi } from "@web/components/Shell/ui";
import { useSync, useSyncState } from "@web/sync/hooks";
import type { ListInvitation } from "@web/sync/shares";
import { useEffect, useState } from "react";

/** The lists others invite this device's Taskies accounts to, each to join or decline. */
export function Invitations() {
  const sync = useSync();
  const { accounts } = useSyncState();
  return accounts
    .filter((account) => account.kind === "taskies" && !sync?.encryption(account.id).enabled)
    .map((account) => <AccountInvitations key={account.id} account={account} />);
}

function AccountInvitations({ account }: { account: Account }) {
  const sync = useSync();
  const { status } = useSyncState();
  const { run } = useUi();
  const client = useSharing(account);
  const [open, setOpen] = useState<ListInvitation[]>([]);
  const syncedAt = status[account.id]?.syncedAt;

  // Asked again after every sync, which is when this device hears from the server anyway.
  useEffect(() => {
    if (!client || !syncedAt) return;
    let current = true;
    client.invitations().then(
      (items) => current && setOpen(items),
      () => undefined
    );
    return () => {
      current = false;
    };
  }, [client, syncedAt]);

  const answer = (invitation: ListInvitation, join: boolean) =>
    run(async () => {
      if (!client) return;
      await (join ? client.accept(invitation.id) : client.decline(invitation.id));
      setOpen((items) => items.filter((item) => item.id !== invitation.id));
      if (join) await sync?.runAccount(account.id);
    });

  if (!open.length) return null;
  return (
    <ul aria-label={`Invitations for ${account.name}`} className="space-y-2 py-1">
      {open.map((invitation) => (
        <li key={invitation.id} className="space-y-2 rounded-lg border border-line p-2.5 text-sm">
          <p>
            <strong className="font-semibold">{invitation.owner}</strong> shares{" "}
            <strong className="font-semibold">{invitation.list}</strong> with you to{" "}
            {invitation.role === "viewer" ? "view" : "edit"}.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              className="solid-button h-8 px-3 pointer-coarse:h-11"
              onClick={() => answer(invitation, true)}
            >
              Join
            </button>
            <button
              type="button"
              className="outline-button h-8 px-3 pointer-coarse:h-11"
              onClick={() => answer(invitation, false)}
            >
              Decline
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}
