import type { Account, Project } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { KeyCheck, KeyCode } from "@web/components/Sharing/KeyCheck";
import { RoleSelect } from "@web/components/Sharing/RoleSelect";
import { useSharing } from "@web/components/Sharing/useSharing";
import { message } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import type { PersonKey } from "@web/sync/groups";
import { useRole, useSync } from "@web/sync/hooks";
import { groupOf, isJoined, type ListMember, type ListRole } from "@web/sync/shares";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { LuUserMinus } from "react-icons/lu";

type ShareDialogProps = {
  open: boolean;
  account: Account;
  project: Project;
  onClose: () => void;
  /** The user left the list, which is going from this device. */
  onLeft: () => void;
};

/** Who is in a list. Its owner invites, changes and removes people; the others can leave. */
export function ShareDialog({ open, ...props }: ShareDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={props.onClose}
      label={`People in ${props.project.name}`}
      className="md:w-[min(30rem,calc(100vw-2rem))]"
    >
      <People {...props} />
    </Dialog>
  );
}

const ROLE_NAME: Record<ListRole, string> = {
  owner: "Owner",
  editor: "Can edit",
  viewer: "Can view",
};

/** What the keys of an encrypted list say about its people. */
type Keys = { code?: string; lacking: string[] };

function People({ account, project, onClose, onLeft }: Omit<ShareDialogProps, "open">) {
  const sync = useSync();
  const client = useSharing(account);
  const joined = isJoined(useRole(project.id));
  const encryption = sync?.encryption(account.id);
  // Every account is encrypted once this device has read its vault.
  const encrypted = encryption?.access !== undefined;
  const locked = encrypted && !encryption?.unlocked;
  const [keys, setKeys] = useState<Keys>();
  const [asking, setAsking] = useState<{ member: ListMember; person: PersonKey }>();
  const [members, setMembers] = useState<ListMember[]>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);

  const attempt = useCallback(async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setProblem(undefined);
    try {
      await action();
      return true;
    } catch (error) {
      setProblem(message(error));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const load = useCallback(async () => {
    if (!client) return;
    if (!sync || !encrypted) {
      setMembers(await client.members(project.id));
      return;
    }
    const groups = await sync.groups(account.id, true);
    const current = sync.getState().accounts.find((other) => other.id === account.id);
    const group = current && groupOf(current, project.id);
    // Before it has a group, the server cannot tell the list from any other record.
    const people = group ? await client.members(project.id) : [];
    const others = people.filter((member) => !member.you).map((member) => member.id);
    const lacking = group && !joined ? await groups.lacking(group, others) : [];
    // Codes matter only while the server cannot open the account.
    setKeys({ code: groups.access === "server" ? undefined : groups.code, lacking });
    setMembers(people);
  }, [client, encrypted, joined, sync, account.id, project.id]);

  useEffect(() => {
    if (!client || locked) return;
    void attempt(async () => {
      // The server only knows a new list once it is synced.
      if (sync?.pending(account.id)) await sync.runAccount(account.id);
      await load();
    });
  }, [client, locked, sync, account.id, load, attempt]);

  const change = (action: () => Promise<void>) =>
    attempt(async () => {
      try {
        await action();
      } finally {
        await load();
      }
      void sync?.runAccount(account.id);
    });

  /** Gives a person the key of an encrypted list, once their own key is a known one. */
  const admit = async (member: ListMember, accepted?: { person: PersonKey; verified: boolean }) => {
    if (!sync) return;
    const groups = await sync.groups(account.id);
    if (accepted) await groups.accept(accepted.person, accepted.verified);
    const person = await groups.person(member.id);
    if (!person) throw new Error(`${member.name} has to open Taskies once to get a key.`);
    const unknown = person.familiarity === "new" || person.familiarity === "changed";
    if (unknown && groups.access !== "server") {
      setAsking({ member, person });
      return;
    }
    const current = sync.getState().accounts.find((other) => other.id === account.id);
    const group = current && groupOf(current, project.id);
    if (group) await groups.admit(group, member.id);
    setAsking(undefined);
  };

  const invite = (name: string, role: ListRole) =>
    change(async () => {
      if (!client) return;
      if (encrypted) await sync?.encryptList(account.id, project.id);
      const member = await client.invite(project.id, { account: name, role });
      if (encrypted) await admit(member);
    });

  const leave = async (you: ListMember) => {
    const left = await attempt(async () => client?.remove(project.id, you.id));
    if (!left) return;
    onLeft();
    void sync?.runAccount(account.id);
  };

  const you = members?.find((member) => member.you);
  return (
    <div className="space-y-4 p-5">
      <h2 className="text-base font-bold">
        {joined ? `People in ${project.name}` : `Share ${project.name}`}
      </h2>
      {locked ? (
        <p className="text-sm text-muted">
          Unlock encryption for this account in Settings to share its lists.
        </p>
      ) : !client ? (
        <p className="text-sm text-muted">Sign in to this account to share its lists.</p>
      ) : (
        <>
          {!joined && !asking && <Invite busy={busy} onInvite={invite} />}
          {asking && (
            <KeyCheck
              key={asking.person.code}
              name={asking.member.name}
              person={asking.person}
              confirm={`Share with ${asking.member.name}`}
              busy={busy}
              onAccept={(verified) =>
                change(() => admit(asking.member, { person: asking.person, verified }))
              }
              onCancel={() => setAsking(undefined)}
            />
          )}
          {members && members.length > 0 && (
            <ul aria-label="People" className="divide-y divide-line border-y border-line">
              {members.map((member) => (
                <li key={member.id} className="flex min-h-12 items-center gap-3 py-1.5 text-sm">
                  <span className="min-w-0 flex-1 truncate">
                    {member.name}
                    {member.you && <span className="text-muted"> (you)</span>}
                    {!member.joined && <span className="text-muted"> (invited)</span>}
                  </span>
                  {joined || member.role === "owner" ? (
                    <span className="text-muted">{ROLE_NAME[member.role]}</span>
                  ) : (
                    <>
                      {keys?.lacking.includes(member.id) && asking?.member.id !== member.id && (
                        <button
                          type="button"
                          className="outline-button h-8 px-3 pointer-coarse:h-11"
                          disabled={busy}
                          onClick={() => change(() => admit(member))}
                        >
                          Check Code
                        </button>
                      )}
                      <RoleSelect
                        label={`What ${member.name} can do`}
                        value={member.role}
                        disabled={busy}
                        onChange={(role) =>
                          change(() => client.setRole(project.id, member.id, { role }))
                        }
                      />
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Remove ${member.name}`}
                        title="Remove"
                        disabled={busy}
                        onClick={() => {
                          setAsking(undefined);
                          void change(() => client.remove(project.id, member.id));
                        }}
                      >
                        <LuUserMinus aria-hidden size={16} />
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!members && !problem && <StatusNotice tone="loading">Loading Members…</StatusNotice>}
          <p className="text-xs text-muted">
            Everyone sees the list with its sections, tasks and subtasks. Labels and reminders stay
            with the owner; files and tracked time stay with whoever added them.
            {encrypted &&
              " The list is encrypted for the people in it. Someone you remove keeps what they already have, but gets nothing new."}
          </p>
          {keys?.code && (
            <div className="space-y-1 text-xs text-muted">
              <p>Your code, for others to compare:</p>
              <KeyCode code={keys.code} />
            </div>
          )}
        </>
      )}
      {problem && (
        <p role="alert" className="text-sm text-overdue">
          {problem}
        </p>
      )}
      <div className="sheet-actions">
        {joined && you && (
          <button
            type="button"
            className="secondary-button"
            disabled={busy}
            onClick={() => leave(you)}
          >
            Leave List
          </button>
        )}
        <button type="button" className="primary-button" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}

function Invite({
  busy,
  onInvite,
}: {
  busy: boolean;
  /** Resolves to `false` when the invitation was refused. */
  onInvite: (name: string, role: ListRole) => Promise<boolean>;
}) {
  const id = useId();
  const [name, setName] = useState("");
  const [role, setRole] = useState<ListRole>("editor");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() && (await onInvite(name.trim(), role))) setName("");
  };

  return (
    <form onSubmit={submit}>
      <label htmlFor={id} className="field-label">
        Invite by Username or Email
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={id}
          data-autofocus
          className="text-field min-w-0 flex-1 basis-40"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          value={name}
          maxLength={254}
          onChange={(event) => setName(event.target.value)}
        />
        <RoleSelect label="What they can do" value={role} onChange={setRole} />
        <button type="submit" className="primary-button" disabled={busy || !name.trim()}>
          Invite
        </button>
      </div>
    </form>
  );
}
