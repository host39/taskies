import type { Account } from "@taskies/wasm";
import { isShared } from "@taskies/wasm/crypto";
import { KeyCheck } from "@web/components/Sharing/KeyCheck";
import { KeyNotices } from "@web/components/Sharing/KeyNotices";
import { useSharing } from "@web/components/Sharing/useSharing";
import { message, useUi } from "@web/components/Shell/ui";
import { GroupError, type Groups, type PersonKey } from "@web/sync/groups";
import { useSync, useSyncState } from "@web/sync/hooks";
import type { ListInvitation } from "@web/sync/shares";
import { type ReactNode, useEffect, useState } from "react";

/** The lists others invite this device's Taskies accounts to, each to join or decline. */
export function Invitations() {
  const { accounts } = useSyncState();
  return accounts
    .filter((account) => account.kind === "taskies")
    .map((account) => <AccountInvitations key={account.id} account={account} />);
}

function AccountInvitations({ account }: { account: Account }) {
  const sync = useSync();
  const { status } = useSyncState();
  const { run } = useUi();
  const client = useSharing(account);
  const [open, setOpen] = useState<ListInvitation[]>([]);
  const syncedAt = status[account.id]?.syncedAt;
  const encrypted = sync?.encryption(account.id).access !== undefined;

  // Asked again after every sync, which is when this device hears from the server anyway.
  useEffect(() => {
    if (!client || !syncedAt) return;
    let current = true;
    client.invitations().then(
      // Without encryption an account cannot join an encrypted list.
      (items) => current && setOpen(items.filter((item) => encrypted || !item.project)),
      () => undefined
    );
    return () => {
      current = false;
    };
  }, [client, syncedAt, encrypted]);

  const answer = (invitation: ListInvitation, join: boolean) =>
    run(async () => {
      if (!client) return;
      await (join ? client.accept(invitation.id) : client.decline(invitation.id));
      setOpen((items) => items.filter((item) => item.id !== invitation.id));
      if (join) await sync?.runAccount(account.id);
    });

  const notices = status[account.id]?.sharing?.notices;
  return (
    <>
      {client && notices?.length && sync?.encryption(account.id).unlocked ? (
        <KeyNotices account={account} notices={notices} invitations={open} client={client} />
      ) : null}
      {open.length > 0 && (
        <ul aria-label={`Invitations for ${account.name}`} className="space-y-2 py-1">
          {open.map((invitation) => {
            const actions = (
              <div className="flex gap-2">
                <button
                  type="button"
                  className="solid-button h-8 px-3 pointer-coarse:h-11"
                  onClick={() => answer(invitation, true)}
                >
                  Join
                </button>
                <Decline onClick={() => answer(invitation, false)} />
              </div>
            );
            return (
              <li
                key={invitation.id}
                className="space-y-2 rounded-lg border border-line p-2.5 text-sm"
              >
                {invitation.project === undefined ? (
                  <Offer invitation={invitation} name={invitation.name ?? ""}>
                    {actions}
                  </Offer>
                ) : (
                  <Sealed
                    account={account}
                    invitation={invitation}
                    onDecline={() => answer(invitation, false)}
                  >
                    {actions}
                  </Sealed>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

function Decline({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="outline-button h-8 px-3 pointer-coarse:h-11" onClick={onClick}>
      Decline
    </button>
  );
}

function Offer({
  invitation,
  name,
  children,
}: {
  invitation: ListInvitation;
  name: string;
  children: ReactNode;
}) {
  return (
    <>
      <p>
        <strong className="font-semibold">{invitation.ownerName}</strong> shares{" "}
        <strong className="font-semibold">{name}</strong> with you to{" "}
        {invitation.role === "viewer" ? "view" : "edit"}.
      </p>
      {children}
    </>
  );
}

/** An invitation to an encrypted list: only the key its owner gave this account shows its name. */
function Sealed({
  account,
  invitation,
  children,
  onDecline,
}: {
  account: Account;
  invitation: ListInvitation;
  children: ReactNode;
  onDecline: () => void;
}) {
  const sync = useSync();
  const unlocked = sync?.encryption(account.id).unlocked ?? false;
  const [name, setName] = useState<string>();
  const [person, setPerson] = useState<PersonKey>();
  const [problem, setProblem] = useState<string>();
  /** The group of the list while its owner gave this account no key, and if it may get one again. */
  const [missing, setMissing] = useState<{ group: string; allowed: boolean }>();
  const [busy, setBusy] = useState(false);

  const open = async (groups: Groups) => {
    try {
      setName(await groups.openInvitation(invitation));
      setPerson(undefined);
      void sync?.runAccount(account.id);
    } catch (error) {
      if (!(error instanceof GroupError) || error.person !== invitation.owner) throw error;
      const owner = await groups.person(invitation.owner);
      if (owner?.familiarity !== "changed") throw error;
      setPerson(owner);
    }
  };

  const read = async () => {
    if (!sync) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const groups = await sync.groups(account.id, !person);
      if (person) await groups.accept(person, true);
      const { project } = invitation;
      if (isShared(project) && !(await groups.has(project.group))) {
        setMissing((last) => last ?? { group: project.group, allowed: false });
        return;
      }
      setMissing(undefined);
      await open(groups);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  const allow = async (group: string) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await (await sync?.groups(account.id))?.rejoin(group);
      setMissing({ group, allowed: true });
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  if (unlocked && name !== undefined) {
    return (
      <Offer invitation={invitation} name={name}>
        {children}
      </Offer>
    );
  }
  const intro = (
    <p>
      <strong className="font-semibold">{invitation.ownerName}</strong> shares an encrypted list
      with you.
    </p>
  );
  return (
    <>
      {unlocked && person ? (
        <KeyCheck
          key={person.code}
          name={invitation.ownerName}
          person={person}
          confirm="Open Invitation"
          busy={busy}
          onAccept={read}
        >
          {intro}
        </KeyCheck>
      ) : (
        intro
      )}
      {missing && (
        <p className="text-muted">
          {missing.allowed
            ? `${invitation.ownerName} can give you its key now.`
            : `${invitation.ownerName} has not given you its key yet. If you left the list before, choose Allow.`}
        </p>
      )}
      {!unlocked && <p className="text-muted">Unlock encryption in Settings to read it.</p>}
      {problem && (
        <p role="alert" className="text-overdue">
          {problem}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {unlocked && !person && (!missing || missing.allowed) && (
          <button
            type="button"
            className="solid-button h-8 px-3 pointer-coarse:h-11"
            disabled={busy}
            onClick={read}
          >
            {busy ? "Opening…" : "Open Invitation"}
          </button>
        )}
        {unlocked && missing && !missing.allowed && (
          <button
            type="button"
            className="solid-button h-8 px-3 pointer-coarse:h-11"
            disabled={busy}
            onClick={() => void allow(missing.group)}
          >
            Allow
          </button>
        )}
        <Decline onClick={onDecline} />
      </div>
    </>
  );
}
