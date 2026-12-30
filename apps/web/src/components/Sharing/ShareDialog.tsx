import type { Account, Project } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { KeyCheck, KeyCode } from "@web/components/Sharing/KeyCheck";
import { RoleSelect } from "@web/components/Sharing/RoleSelect";
import { useSharing } from "@web/components/Sharing/useSharing";
import { message } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { canRemoveWithoutKeys, GroupError, type Groups, type PersonKey } from "@web/sync/groups";
import { useRole, useSync } from "@web/sync/hooks";
import {
  type FoundPerson,
  groupOf,
  isJoined,
  type ListMember,
  type ListRole,
} from "@web/sync/shares";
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
type Keys = { code?: string; lacking: string[]; people?: Map<string, PersonKey> };

type KeyQuestion =
  | { kind: "admit" | "compare"; target: ListMember; person: PersonKey }
  | { kind: "invite"; target: FoundPerson; person: PersonKey; role: ListRole };

function People({ account, project, onClose, onLeft }: Omit<ShareDialogProps, "open">) {
  const sync = useSync();
  const client = useSharing(account);
  const joined = isJoined(useRole(project.id));
  const encryption = sync?.encryption(account.id);
  // Every account is encrypted once this device has read its vault.
  const encrypted = encryption?.access !== undefined;
  const locked = encrypted && !encryption?.unlocked;
  const [keys, setKeys] = useState<Keys>();
  const [asking, setAsking] = useState<KeyQuestion>();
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

  const groupId = useCallback(() => {
    const current = sync?.getState().accounts.find((other) => other.id === account.id);
    return current && groupOf(current, project.id);
  }, [sync, account.id, project.id]);

  const load = useCallback(async () => {
    if (!client) return;
    const group = groupId();
    // Before it has a group, the server cannot tell an encrypted list from any other record.
    const people = !encrypted || group ? await client.members(project.id) : [];
    setMembers(people);
    setKeys(undefined);
    if (locked || !sync || !encrypted) return;
    const groups = await sync.groups(account.id, true).catch((error: unknown) => {
      if (!canRemoveWithoutKeys(error)) throw error;
      return undefined;
    });
    if (!groups) return;
    const others = people.filter((member) => !member.you).map((member) => member.id);
    const lacking =
      group && !joined && groups.available(group) ? await groups.lacking(group, others) : [];
    if (groups.access === "server") setKeys({ lacking });
    else setKeys({ code: groups.code, lacking, people: await groups.people(others) });
  }, [client, encrypted, joined, locked, sync, account.id, project.id, groupId]);

  useEffect(() => {
    if (!client) return;
    void attempt(async () => {
      // The server only knows a new list once it is synced.
      if (!locked && sync?.pending(account.id)) await sync.runAccount(account.id);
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

  const share = async (
    groups: Groups,
    target: ListMember | FoundPerson,
    action: () => Promise<void>,
    ask: (person: PersonKey) => KeyQuestion
  ) => {
    try {
      await action();
    } catch (error) {
      if (!(error instanceof GroupError) || error.person !== target.id) throw error;
      const person = await groups.person(target.id);
      if (!person) throw new Error(`${target.name} has to open Taskies once to get a key.`);
      setAsking(ask(person));
    }
  };

  const admit = async (target: ListMember) => {
    const group = groupId();
    if (!sync || !group) return;
    const groups = await sync.groups(account.id);
    await share(
      groups,
      target,
      () => groups.admit(group, target.id),
      (person) => ({ kind: "admit", target, person })
    );
  };

  const give = async (groups: Groups, target: FoundPerson, role: ListRole) => {
    const group = groupId();
    if (!group || !client) throw new Error("This account has no key for a shared list.");
    await groups.give(
      group,
      target.id,
      async (keys) =>
        (await client.invite(project.id, { id: target.id, account: target.name, role, keys })).keys
    );
  };

  const invite = (name: string, role: ListRole) =>
    change(async () => {
      if (!client) return;
      if (!encrypted || !sync) {
        const { id } = await client.find(project.id, name);
        await client.invite(project.id, { id, account: name, role });
        return;
      }
      await sync.encryptList(account.id, project.id);
      const target = await client.find(project.id, name);
      const groups = await sync.groups(account.id);
      await share(
        groups,
        target,
        () => give(groups, target, role),
        (person) => ({
          kind: "invite",
          target,
          role,
          person,
        })
      );
    });

  const confirm = (question: KeyQuestion) =>
    change(async () => {
      if (!sync) return;
      const groups = await sync.groups(account.id);
      await groups.accept(question.person, true);
      setAsking(undefined);
      if (question.kind === "invite") await give(groups, question.target, question.role);
      else if (question.kind === "admit" || keys?.lacking.includes(question.target.id)) {
        await admit(question.target);
      }
    });

  const remove = (member: ListMember) =>
    change(async () => {
      if (!client) return;
      const send = async (keys?: unknown) =>
        (await client.remove(project.id, member.id, keys)).keys;
      const group = groupId();
      if (!encrypted || locked || !group || !sync) {
        await send();
        return;
      }
      let groups: Groups;
      try {
        groups = await sync.groups(account.id);
      } catch (error) {
        if (!canRemoveWithoutKeys(error)) throw error;
        await send();
        return;
      }
      await groups.take(group, member.id, send);
    });

  const leave = async (you: ListMember) => {
    const left = await attempt(async () => {
      await client?.remove(project.id, you.id);
    });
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
      {locked && (
        <p className="text-sm text-muted">
          Unlock encryption for this account in Settings to share its lists.
        </p>
      )}
      {!client ? (
        <p className="text-sm text-muted">Sign in to this account to share its lists.</p>
      ) : (
        <>
          {!locked && !joined && !asking && <Invite busy={busy} onInvite={invite} />}
          {!locked && asking && (
            <KeyCheck
              key={asking.person.code}
              name={asking.target.name}
              person={asking.person}
              confirm={
                asking.kind === "compare" ? "Mark as Compared" : `Share with ${asking.target.name}`
              }
              busy={busy}
              onAccept={() => confirm(asking)}
              onCancel={() => setAsking(undefined)}
            />
          )}
          {members && members.length > 0 && (
            <ul aria-label="People" className="divide-y divide-line border-y border-line">
              {members.map((member) => (
                <li key={member.id} className="flex min-h-12 items-center gap-3 py-1.5 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="truncate">
                      {member.name}
                      {member.you && <span className="text-muted"> (you)</span>}
                      {!member.joined && <span className="text-muted"> (invited)</span>}
                    </p>
                    {!locked && keys?.people?.has(member.id) && (
                      <button
                        type="button"
                        className="text-xs font-medium text-accent hover:underline pointer-coarse:min-h-11"
                        aria-label={`Compare Code with ${member.name}`}
                        disabled={busy}
                        onClick={() => {
                          const person = keys.people?.get(member.id);
                          if (person) setAsking({ kind: "compare", person, target: member });
                        }}
                      >
                        {keys.people.get(member.id)?.familiarity === "verified"
                          ? "Compared"
                          : "Not Compared"}
                      </button>
                    )}
                  </div>
                  {joined || member.role === "owner" ? (
                    <span className="text-muted">{ROLE_NAME[member.role]}</span>
                  ) : (
                    <>
                      {keys?.lacking.includes(member.id) && asking?.target.id !== member.id && (
                        <button
                          type="button"
                          className="outline-button h-8 px-3 pointer-coarse:h-11"
                          disabled={busy}
                          onClick={() => change(() => admit(member))}
                        >
                          Send Key
                        </button>
                      )}
                      <RoleSelect
                        label={`What ${member.name} can do`}
                        value={member.role}
                        disabled={busy || locked}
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
                          void remove(member);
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
          {!locked && asking && keys?.code && (
            <div className="space-y-1 text-xs text-muted">
              <p>Your Sharing Code</p>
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
