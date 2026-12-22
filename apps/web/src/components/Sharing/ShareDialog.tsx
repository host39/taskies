import type { Account, Project } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { RoleSelect } from "@web/components/Sharing/RoleSelect";
import { useSharing } from "@web/components/Sharing/useSharing";
import { message } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { useRole, useSync } from "@web/sync/hooks";
import { isJoined, type ListMember, type ListRole } from "@web/sync/shares";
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

function People({ account, project, onClose, onLeft }: Omit<ShareDialogProps, "open">) {
  const sync = useSync();
  const client = useSharing(account);
  const joined = isJoined(useRole(project.id));
  const encrypted = sync?.encryption(account.id).enabled ?? false;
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

  useEffect(() => {
    if (!client || encrypted) return;
    void attempt(async () => {
      // The server only knows a new list once it is synced.
      if (sync?.pending(account.id)) await sync.runAccount(account.id);
      setMembers(await client.members(project.id));
    });
  }, [client, encrypted, sync, account.id, project.id, attempt]);

  const change = (action: () => Promise<void>) =>
    attempt(async () => {
      await action();
      if (client) setMembers(await client.members(project.id));
      void sync?.runAccount(account.id);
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
      {encrypted ? (
        <p className="text-sm text-muted">
          End-to-end encryption is on for this account, so its lists cannot be shared.
        </p>
      ) : !client ? (
        <p className="text-sm text-muted">Sign in to this account to share its lists.</p>
      ) : (
        <>
          {!joined && (
            <Invite
              busy={busy}
              onInvite={(name, role) =>
                change(() => client.invite(project.id, { account: name, role }))
              }
            />
          )}
          {members && (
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
                        onClick={() => change(() => client.remove(project.id, member.id))}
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
          </p>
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
