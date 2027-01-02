import type { Account, ListData, Project } from "@taskies/wasm";
import { isShared } from "@taskies/wasm/crypto";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { KeyCheck } from "@web/components/Sharing/KeyCheck";
import { KeyNotices } from "@web/components/Sharing/KeyNotices";
import { useSharing } from "@web/components/Sharing/useSharing";
import { message, useUi } from "@web/components/Shell/ui";
import type { Snapshot } from "@web/store/types";
import type { Sync } from "@web/sync/engine";
import { GroupError, type Groups, type PersonKey } from "@web/sync/groups";
import { useSync, useSyncState } from "@web/sync/hooks";
import { projectAccounts } from "@web/sync/outbox";
import {
  isJoined,
  type ListInvitation,
  type ListRole,
  type OpenInvitations,
  personLabel,
  type Sharing,
} from "@web/sync/shares";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { listData } from "@web/workspace/workspace";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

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
  const workspace = useWorkspace();
  const [open, setOpen] = useState<OpenInvitations>({ items: [], more: false });
  const [joined, setJoined] = useState<Comparison[]>([]);
  const [confirmDeclineAll, setConfirmDeclineAll] = useState(false);
  const invitationRead = useRef(0);
  const wanted = useRef(1);
  const syncedAt = status[account.id]?.syncedAt;
  const encrypted = sync?.encryption(account.id).access !== undefined;

  const refresh = useCallback(async (from: Sharing) => {
    const read = ++invitationRead.current;
    const next = await from.invitations(wanted.current);
    if (read === invitationRead.current) setOpen(next);
  }, []);

  // Asked again after every sync, which is when this device hears from the server anyway.
  useEffect(() => {
    if (!client || !syncedAt) return;
    refresh(client).catch(() => undefined);
    return () => {
      invitationRead.current++;
    };
  }, [client, syncedAt, refresh]);

  const showMore = () => {
    if (!client) return;
    wanted.current = open.items.length + 1;
    return run(() => refresh(client));
  };

  const answer = (invitation: ListInvitation, join: boolean) => {
    if (!client) return;
    return run(async () => {
      await (join ? client.accept(invitation.id) : client.decline(invitation.id));
      setOpen(({ items, more }) => ({
        items: items.filter((item) => item.id !== invitation.id),
        more,
      }));
      // Also drops the answer of an earlier read, which still has this invitation.
      refresh(client).catch(() => undefined);
      if (!join || !sync) return;
      if (!(await refreshInvitationAccount(sync, account.id))) return;
      const comparison = await compareInvitation(
        client,
        account.id,
        invitation.list,
        workspace.getState()
      );
      if (comparison) setJoined((lists) => [...lists, comparison]);
    });
  };

  const notices = status[account.id]?.sharing?.notices;
  const declineAll = () => {
    if (!client) return;
    setConfirmDeclineAll(false);
    return run(async () => {
      await client.declineAll();
      invitationRead.current++;
      setOpen({ items: [], more: false });
    });
  };
  // Without encryption an account cannot join an encrypted list.
  const offers = open.items.filter((item) => encrypted || !item.project);
  return (
    <>
      {client && notices?.length && sync?.encryption(account.id).unlocked ? (
        <KeyNotices account={account} notices={notices} invitations={offers} client={client} />
      ) : null}
      {client &&
        joined.map((comparison) => (
          <JoinedInvitation
            key={comparison.list}
            account={account.id}
            comparison={comparison}
            client={client}
            finish={() =>
              setJoined((lists) => lists.filter(({ list }) => list !== comparison.list))
            }
          />
        ))}
      {(offers.length > 1 || open.more) && (
        <button
          type="button"
          className="outline-button h-8 px-3 pointer-coarse:h-11"
          onClick={() => setConfirmDeclineAll(true)}
        >
          Decline All Invitations
        </button>
      )}
      <ConfirmDialog
        open={confirmDeclineAll}
        title="Decline All Invitations?"
        confirm="Decline All"
        onCancel={() => setConfirmDeclineAll(false)}
        onConfirm={declineAll}
      >
        All pending invitations for {account.name} will be declined. Lists you joined will stay.
      </ConfirmDialog>
      {offers.length > 0 && (
        <ul aria-label={`Invitations for ${account.name}`} className="space-y-2 py-1">
          {offers.map((invitation) => {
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
      {open.more && (
        <button
          type="button"
          className="outline-button h-8 px-3 pointer-coarse:h-11"
          onClick={showMore}
        >
          Show More Invitations
        </button>
      )}
    </>
  );
}

type Comparison = { list: string; destinations: { id: string; role: ListRole }[] };

async function refreshInvitationAccount(sync: Sync, account: string): Promise<boolean> {
  await sync.idle(account);
  await sync.runAccount(account);
  await sync.idle(account);
  return sync.getState().status[account]?.status === "synced";
}

/** A source identity only proposes matches. The server confirms access to each candidate. */
function matchingLists(account: string, source: Project, projects: Project[]): Project[] {
  const owners = projectAccounts(projects);
  if (owners.get(source.id) !== account) return [];
  const original = source.sourceId ?? source.id;
  return projects.filter(
    (project) =>
      !project.inbox &&
      project.id !== source.id &&
      owners.get(project.id) === account &&
      (project.sourceId ?? project.id) === original
  );
}

async function compareInvitation(
  client: Sharing,
  account: string,
  list: string,
  state: Snapshot
): Promise<Comparison | undefined> {
  const source = listData(state, list);
  if (!source) return;
  const candidates = matchingLists(account, source.project, state.projects);
  if (!candidates.length) return;
  const [sourceRole, ...roles] = await Promise.all([
    client.role(list),
    ...candidates.map(({ id }) => client.role(id)),
  ]);
  if (!isJoined(sourceRole)) return;
  const destinations = candidates.flatMap(({ id }, index) => {
    const role = roles[index];
    return role ? [{ id, role }] : [];
  });
  return destinations.length ? { list, destinations } : undefined;
}

function canEdit(role: ListRole | undefined): boolean {
  return role === "owner" || role === "editor";
}

function JoinedInvitation({
  account,
  comparison: { list, destinations: reviewed },
  client,
  finish,
}: {
  account: string;
  comparison: Comparison;
  client: Sharing;
  finish: () => void;
}) {
  const sync = useSync();
  const workspace = useWorkspace();
  const state = useWorkspaceState();
  const { run } = useUi();
  const [busy, setBusy] = useState(false);
  const source = listData(state, list);
  if (!sync || !source) return null;
  const destinations = matchingLists(account, source.project, state.projects).flatMap((project) => {
    const access = reviewed.find(({ id }) => id === project.id);
    return access ? [{ project, editable: canEdit(access.role) }] : [];
  });
  if (!destinations.length) return null;

  const saveChoice = (destination?: ListData) => {
    const secret = sync.secret(account);
    if (busy || !secret) return;
    setBusy(true);
    void run(async () => {
      // Refresh server access and revisions before committing the exact lists shown here.
      if (!(await refreshInvitationAccount(sync, account))) {
        throw new Error("Sync this account before copying or merging lists.");
      }
      const [sourceRole, destinationRole] = await Promise.all([
        client.role(list),
        destination && client.role(destination.project.id),
      ]);
      if (sync.secret(account) !== secret || !isJoined(sourceRole)) {
        throw new Error("You need access to the incoming list.");
      }
      if (destination && !canEdit(destinationRole)) {
        throw new Error("You need permission to edit the destination list.");
      }
      await (destination
        ? workspace.mergeReviewedLists(source, destination, account)
        : workspace.copyReviewedList(source, account));
      finish();
    }).finally(() => setBusy(false));
  };

  return (
    <div className="space-y-2 rounded-lg border border-line p-2.5 text-sm">
      <p>
        <strong className="font-semibold">{source.project.name}</strong> matches a list you already
        have. You can keep both lists or bring its tasks into an editable list.
      </p>
      <ul className="space-y-2" aria-label="Matching lists">
        {destinations.map(({ project, editable }) => (
          <li key={project.id} className="flex flex-wrap items-center justify-between gap-2">
            <span>{project.name}</span>
            {editable ? (
              <button
                type="button"
                className="solid-button h-8 px-3 pointer-coarse:h-11"
                aria-label={`Merge into Existing List: ${project.name}`}
                disabled={busy}
                onClick={() => {
                  const destination = listData(state, project.id);
                  if (destination) saveChoice(destination);
                }}
              >
                Merge into Existing List
              </button>
            ) : (
              <span className="text-muted">View only</span>
            )}
          </li>
        ))}
      </ul>
      <p className="text-muted">
        A personal copy creates a new private list with its own sections and tasks. Attachments,
        labels, reminders, links, tracked time, and personal settings stay with the original.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="outline-button h-8 px-3 pointer-coarse:h-11"
          disabled={busy}
          onClick={() => saveChoice()}
        >
          Make a Personal Copy
        </button>
        <button
          type="button"
          className="outline-button h-8 px-3 pointer-coarse:h-11"
          disabled={busy}
          onClick={finish}
        >
          Keep Separate
        </button>
      </div>
    </div>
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
        <strong className="font-semibold">
          {personLabel(invitation.ownerName, invitation.ownerUsername)}
        </strong>{" "}
        shares <strong className="font-semibold">{name}</strong> with you to{" "}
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
      <strong className="font-semibold">
        {personLabel(invitation.ownerName, invitation.ownerUsername)}
      </strong>{" "}
      shares an encrypted list with you.
    </p>
  );
  return (
    <>
      {unlocked && person ? (
        <KeyCheck
          key={person.code}
          name={personLabel(invitation.ownerName, invitation.ownerUsername)}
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
            ? `${personLabel(invitation.ownerName, invitation.ownerUsername)} can give you its key now.`
            : `${personLabel(invitation.ownerName, invitation.ownerUsername)} has not given you its key yet. If you left the list before, choose Allow.`}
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
