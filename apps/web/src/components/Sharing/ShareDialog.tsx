import type { Account, Project } from "@taskies/wasm";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import { KeyCheck, KeyCode } from "@web/components/Sharing/KeyCheck";
import { RoleSelect } from "@web/components/Sharing/RoleSelect";
import { useSharing } from "@web/components/Sharing/useSharing";
import { message } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { canRemoveWithoutKeys, GroupError, type Groups, type PersonKey } from "@web/sync/groups";
import { useRole, useSync } from "@web/sync/hooks";
import type { ListCacheAction } from "@web/sync/list-cache";
import {
  type FoundPerson,
  isJoined,
  type ListMember,
  type ListRole,
  listGroupId,
  personLabel,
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
  const targetName = asking
    ? personLabel(
        asking.target.name,
        "username" in asking.target ? asking.target.username : undefined
      )
    : "";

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
    return current && listGroupId(current, project.id);
  }, [sync, account.id, project.id]);

  const load = useCallback(async () => {
    if (!client) return;
    const group = await groupId();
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
    const group = await groupId();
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
    const group = await groupId();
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
      if (sync.pending(account.id)) await sync.runAccount(account.id, true);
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
      const group = await groupId();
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
    if (!client) return;
    const left = await attempt(async () => {
      await client.remove(project.id, you.id);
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
              name={targetName}
              person={asking.person}
              confirm={asking.kind === "compare" ? "Mark as Compared" : `Share with ${targetName}`}
              busy={busy}
              onAccept={() => confirm(asking)}
              onCancel={() => setAsking(undefined)}
            />
          )}
          {members && members.length > 0 && (
            <ul aria-label="People" className="divide-y divide-line border-y border-line">
              {members.map((member) => {
                const name = personLabel(member.name, member.username);
                return (
                  <li key={member.id} className="flex min-h-12 items-center gap-3 py-1.5 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="truncate">
                        {name}
                        {member.you && <span className="text-muted"> (you)</span>}
                        {!member.joined && <span className="text-muted"> (invited)</span>}
                      </p>
                      {!locked && keys?.people?.has(member.id) && (
                        <button
                          type="button"
                          className="text-xs font-medium text-accent hover:underline pointer-coarse:min-h-11"
                          aria-label={`Compare Code with ${name}`}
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
                          label={`What ${name} can do`}
                          value={member.role}
                          disabled={busy || locked}
                          onChange={(role) =>
                            change(() => client.setRole(project.id, member.id, { role }))
                          }
                        />
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Remove ${name}`}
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
                );
              })}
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
      {you &&
        encrypted &&
        !locked &&
        sync &&
        (joined || (encryption?.access === "end_to_end" && (members?.length ?? 0) > 1)) && (
          <ListCacheControls
            key={`${account.id}|${project.id}`}
            joined={joined}
            endToEnd={encryption?.access === "end_to_end"}
            check={(action) => sync.checkListCache(account.id, project.id, action)}
          />
        )}
      {problem && (
        <p role="alert" className="text-sm text-overdue">
          {problem}
        </p>
      )}
      <div className="sheet-actions">
        {joined && you && (
          <LeaveList name={project.name} busy={busy} onLeave={() => void leave(you)} />
        )}
        <button type="button" className="primary-button" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}

function LeaveList({ name, busy, onLeave }: { name: string; busy: boolean; onLeave: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <button
        type="button"
        className="secondary-button"
        disabled={busy}
        onClick={() => setConfirm(true)}
      >
        Leave List
      </button>
      <ConfirmDialog
        open={confirm}
        title={`Leave ${name}?`}
        confirm="Leave List"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          onLeave();
        }}
      >
        You’ll lose access to this list and its sections and tasks. Any time entries and attachments
        you added to those tasks will no longer be visible here. Unsent changes to this list can be
        lost.
      </ConfirmDialog>
    </>
  );
}

function cacheMessage(action: ListCacheAction["kind"], count: number): string {
  if (action === "save") return "Verified copy saved on this device.";
  if (!count) return "This device already has every record in the verified copy.";
  return `Restored ${count} missing ${count === 1 ? "record" : "records"} on this device.`;
}

function ListCacheControls({
  check,
  joined,
  endToEnd,
}: {
  check: (action: ListCacheAction) => Promise<{ count: number; checkpoint?: string }>;
  joined: boolean;
  endToEnd: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState("");
  const [checkpoint, setCheckpoint] = useState("");
  const [result, setResult] = useState<{ text: string; error?: boolean }>();

  const run = async (action: ListCacheAction) => {
    setBusy(true);
    setResult(undefined);
    try {
      const { count, checkpoint: approved } = await check(action);
      if (approved) {
        setCheckpoint(approved);
        return;
      }
      if (action.kind === "apply") setInput("");
      setResult({ text: cacheMessage(action.kind, count) });
    } catch (error) {
      setResult({ text: message(error), error: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="space-y-2 border-t border-line pt-3">
      <summary className="cursor-pointer text-sm font-medium">List Cache</summary>
      {joined ? (
        <>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => run({ kind: "save" })}
            >
              Save Verified Copy
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => run({ kind: "repair" })}
            >
              Repair Local Cache
            </button>
          </div>
          {endToEnd && (
            <details className="space-y-2">
              <summary className="cursor-pointer text-sm">Use an Approved Checkpoint</summary>
              <p className="text-sm text-muted">
                Paste the current checkpoint you received directly from the list owner after
                comparing sharing codes.
              </p>
              <textarea
                aria-label="Approved Checkpoint"
                className="w-full resize-y rounded-md border border-line bg-canvas p-2 font-mono text-sm"
                maxLength={1024 * 1024}
                value={input}
                onChange={(event) => setInput(event.target.value)}
              />
              <button
                type="button"
                className="secondary-button"
                disabled={busy || !input.trim()}
                onClick={() => run({ kind: "apply", text: input })}
              >
                Verify and Restore
              </button>
            </details>
          )}
        </>
      ) : (
        <>
          <button
            type="button"
            className="secondary-button"
            disabled={busy}
            onClick={() => run({ kind: "approve" })}
          >
            Prepare Approved Checkpoint
          </button>
          {checkpoint && (
            <>
              <p className="text-sm text-muted">
                Send this checkpoint directly to the member after comparing sharing codes.
              </p>
              <textarea
                aria-label="Approved Checkpoint"
                className="w-full resize-y rounded-md border border-line bg-canvas p-2 font-mono text-sm"
                readOnly
                value={checkpoint}
                onFocus={(event) => event.target.select()}
              />
            </>
          )}
        </>
      )}
      {busy && <StatusNotice tone="loading">Checking List…</StatusNotice>}
      {result && (
        <p
          role={result.error ? "alert" : "status"}
          className={result.error ? "text-sm text-overdue" : "text-sm"}
        >
          {result.text}
        </p>
      )}
    </details>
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
