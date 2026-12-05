import type { Account, AccountKind } from "@taskies/wasm";
import { AddAccount } from "@web/components/Accounts/AddAccount";
import { Calendars } from "@web/components/Accounts/Calendars";
import { Encryption } from "@web/components/Accounts/Encryption";
import { RenameDialog } from "@web/components/Accounts/RenameDialog";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { signOut } from "@web/sync/auth";
import { STATUS_LABEL, useProjectAccounts, useSync, useSyncState } from "@web/sync/hooks";
import type { AccountStatus } from "@web/sync/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import { LuPlus, LuRefreshCw } from "react-icons/lu";

const KIND_LABEL: Record<AccountKind, string> = { taskies: "Taskies", caldav: "CalDAV" };

/**
 * Settings, "Accounts" (`docs/sync.md`): the sync accounts with their status, "Sync now",
 * sign-in, sign-out and removal; adding Taskies and CalDAV accounts; and which account new
 * projects and the shared data (labels, filters, settings) go to.
 */
export function AccountsSettings() {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const [adding, setAdding] = useState<AccountKind | null>(null);
  const homeId = useId();
  const defaultId = useId();
  const row = settings.find((item) => item.id === "settings");
  const taskies = accounts.filter((account) => account.kind === "taskies");
  // New projects may go to CalDAV accounts too (a new task list); shared data only to Taskies.
  const targets = useProjectAccounts();

  return (
    <section aria-labelledby="accounts" className="mb-10">
      <div className="section-heading justify-between">
        <h2 id="accounts">Accounts</h2>
        {accounts.length > 0 && sync && (
          <button type="button" className="header-button" onClick={() => sync.runAll(true)}>
            <LuRefreshCw aria-hidden size={13} />
            Sync now
          </button>
        )}
      </div>
      <p className="mt-2 text-sm text-muted">
        Sync projects with a Taskies server or a CalDAV server (Nextcloud, Radicale, Fastmail). The
        Inbox and projects without an account stay on this device. This browser has no keychain:
        sign-in tokens and app passwords are kept in its storage for this site.
      </p>
      <ul className="mt-3 space-y-2">
        {accounts.map((account) => (
          <AccountRow key={account.id} account={account} status={status[account.id]} />
        ))}
      </ul>
      {accounts.length === 0 && !adding && (
        <p className="mt-3 text-sm text-faint">No accounts yet: everything stays on this device.</p>
      )}
      {adding ? (
        <div className="mt-3">
          <AddAccount kind={adding} onDone={() => setAdding(null)} />
        </div>
      ) : (
        sync && (
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              className="secondary-button gap-1.5"
              onClick={() => setAdding("taskies")}
            >
              <LuPlus aria-hidden size={14} />
              Add Taskies server
            </button>
            <button
              type="button"
              className="secondary-button gap-1.5"
              onClick={() => setAdding("caldav")}
            >
              <LuPlus aria-hidden size={14} />
              Add CalDAV account
            </button>
          </div>
        )
      )}
      {targets.length > 0 && (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={defaultId} className="field-label">
              New projects go to
            </label>
            <select
              id={defaultId}
              className="text-field"
              value={row?.defaultAccount ?? ""}
              onChange={(event) =>
                run(() => workspace.setDefaultAccount(event.target.value || undefined))
              }
            >
              <option value="">This device only</option>
              {targets.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>
          </div>
          {taskies.length > 0 && (
            <div>
              <label htmlFor={homeId} className="field-label">
                Labels, filters and settings sync with
              </label>
              <select
                id={homeId}
                className="text-field"
                value={row?.homeAccount ?? ""}
                onChange={(event) =>
                  run(() => workspace.setHomeAccount(event.target.value || undefined))
                }
              >
                <option value="">This device only</option>
                {taskies.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function AccountRow({ account, status }: { account: Account; status?: AccountStatus }) {
  const sync = useSync();
  const { run } = useUi();
  const [mode, setMode] = useState<"signIn" | "rename" | "remove" | null>(null);
  const current = status?.status ?? "syncing";
  // After a 401 the token is still stored but no longer works: offer to sign in again.
  const signedIn = (sync?.hasSecret(account.id) ?? false) && current !== "signedOut";

  const leave = async () => {
    if (!sync) return;
    if (account.kind === "taskies") {
      const token = sync.secret(account.id);
      if (token) await signOut(account.url, token);
    }
    await sync.setSecret(account.id, undefined);
  };

  return (
    <li className="settings-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="sync-dot" data-status={current} aria-hidden />
        <span className="font-semibold">{account.name}</span>
        <span className="text-xs text-muted">
          {KIND_LABEL[account.kind]} · {account.username ? `${account.username} at ` : ""}
          {account.url}
        </span>
        <StatusText status={status} />
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="header-button"
          onClick={() => run(async () => sync?.run(account.id, true))}
        >
          <LuRefreshCw aria-hidden size={13} />
          Sync now
        </button>
        {signedIn ? (
          <button type="button" className="header-button" onClick={() => run(leave)}>
            {account.kind === "taskies" ? "Sign out" : "Forget password"}
          </button>
        ) : (
          <button type="button" className="header-button" onClick={() => setMode("signIn")}>
            {account.kind === "taskies" ? "Sign in" : "Enter password"}
          </button>
        )}
        <button
          type="button"
          className="header-button"
          aria-label={`Rename ${account.name}`}
          onClick={() => setMode("rename")}
        >
          Rename
        </button>
        <button type="button" className="danger-button" onClick={() => setMode("remove")}>
          Remove
        </button>
      </div>
      {mode === "signIn" && (
        <div className="mt-3">
          {account.kind === "taskies" ? (
            <TaskiesSignIn
              again
              url={account.url}
              intent={{ kind: "again", account: account.id }}
              onCancel={() => setMode(null)}
              onToken={async (token) => {
                setMode(null);
                await sync?.setSecret(account.id, token);
              }}
            />
          ) : (
            <PasswordForm
              onCancel={() => setMode(null)}
              onSave={async (password) => {
                setMode(null);
                await sync?.setSecret(account.id, password);
              }}
            />
          )}
        </div>
      )}
      {account.kind === "taskies" && <Encryption account={account} />}
      {account.kind === "caldav" && <Calendars account={account} />}
      <RenameDialog open={mode === "rename"} account={account} onClose={() => setMode(null)} />
      <RemoveDialog
        open={mode === "remove"}
        account={account}
        onClose={() => setMode(null)}
        onRemove={(keep) => {
          setMode(null);
          run(async () => {
            if (account.kind === "taskies" && sync?.hasSecret(account.id)) await leave();
            await sync?.removeAccount(account.id, keep);
          });
        }}
      />
    </li>
  );
}

/** The status of an account, when it last synced, and why it failed. */
function StatusText({ status }: { status?: AccountStatus }) {
  const current = status?.status ?? "syncing";
  const time =
    current === "synced" && status?.syncedAt
      ? ` at ${new Date(status.syncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
      : "";
  return (
    <>
      <span className="ml-auto text-xs text-muted">
        {STATUS_LABEL[current]}
        {time}
      </span>
      {status?.message && (
        <p className={`basis-full text-sm ${current === "synced" ? "text-muted" : "text-overdue"}`}>
          {status.message}{" "}
          {status.help && (
            <a href={status.help} target="_blank" rel="noreferrer" className="underline">
              Setup help
            </a>
          )}
        </p>
      )}
    </>
  );
}

function PasswordForm({
  onSave,
  onCancel,
}: {
  onSave: (password: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { run } = useUi();
  const [password, setPassword] = useState("");
  const id = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (password) run(() => onSave(password));
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <div className="min-w-48 flex-1">
        <label htmlFor={id} className="field-label">
          App password
        </label>
        <input
          id={id}
          type="password"
          required
          autoComplete="current-password"
          className="text-field"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </div>
      <button type="button" className="secondary-button" onClick={onCancel}>
        Cancel
      </button>
      <button type="submit" className="primary-button">
        Save
      </button>
    </form>
  );
}

/** Removing an account: keep its projects as local ones, or delete them from this device. */
function RemoveDialog({
  open,
  account,
  onClose,
  onRemove,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
  onRemove: (keep: boolean) => void;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={`Remove ${account.name}`}
      className="md:w-[min(28rem,calc(100vw-2rem))]"
    >
      <div className="space-y-3 p-5">
        <h2 className="text-base font-bold">Remove {account.name}?</h2>
        <p className="text-sm text-muted">
          This device stops syncing with it. Nothing changes on the server or in other accounts.
          What should happen to its projects on this device?
        </p>
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <button type="button" className="secondary-button" onClick={onClose} data-autofocus>
            Cancel
          </button>
          <button type="button" className="danger-button" onClick={() => onRemove(false)}>
            Delete from this device
          </button>
          <button type="button" className="primary-button" onClick={() => onRemove(true)}>
            Keep as local projects
          </button>
        </div>
      </div>
    </Dialog>
  );
}
